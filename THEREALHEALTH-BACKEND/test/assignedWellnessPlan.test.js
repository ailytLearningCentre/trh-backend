const { test } = require('node:test');
const assert = require('node:assert/strict');
const family = require('../services/familyMemberService');
const User = require('../models/User');
const Appointment = require('../models/Appointment');
const FamilyMember = require('../models/FamilyMember');
const { authenticateUser } = require('../middlewares/authMiddleware');
const Purchase = require('../models/WellnessPurchase');
const Plan = require('../models/AssignedWellnessPlan');
const doctor = require('../controllers/doctorWellnessController');
const wellness = require('../controllers/wellnessController');

async function call(handler, req) {
  const response = {
    statusCode: 200,
    status(value) { this.statusCode = value; return this; },
    json(value) { this.body = value; return this; },
  };
  await handler(req, response);
  return response;
}

test('daily catalog rotates three general recipes and rejects invalid dates', async () => {
  const get = date => call(wellness.dailyRecipes, { query: { date } });
  const first = await get('2026-12-11');
  const next = await get('2026-12-12');
  assert.equal(first.body.recipes.length, 3);
  const preview = await call(wellness.dailyRecipes, { query: { date: '2026-12-11', preview: 'true' } });
  assert.equal(preview.body.recipes.length, 4);
  for (const recipe of preview.body.recipes) {
    assert.ok(recipe.ingredients.length && recipe.steps.length);
    assert.deepEqual(Object.keys(recipe).sort(),
      ['calories', 'description', 'id', 'image', 'ingredients', 'name', 'prepTime', 'serving', 'steps']);
  }
  assert.notDeepEqual(first.body.recipes, next.body.recipes);
  assert.deepEqual(first.body, (await get('2026-12-11')).body);
  assert.equal((await get('2026-02-30')).statusCode, 400);
});

test('verified member purchase awaits assignment, then sees only the published plan', async t => {
  const memberId = '000000000000000000000001';
  const selfPurchase = { _id: '000000000000000000000002', userId: 'patient', status: 'active', familyMemberId: 'self' };
  const purchase = {
    _id: '000000000000000000000003', userId: 'patient', status: 'active', familyMemberId: memberId,
    programId: 'weight', programName: 'Weight Management', months: 1,
  };
  const unpaid = { ...purchase, _id: '000000000000000000000004', status: 'pending' };
  const wrongMember = { ...purchase, _id: '000000000000000000000005', familyMemberId: '000000000000000000000006' };
  const missingUser = { ...selfPurchase, _id: '000000000000000000000007', userId: 'missing' };
  const invalidMember = { ...purchase, _id: '000000000000000000000008', familyMemberId: 'invalid' };
  let stored;
  t.mock.method(family, 'account', async req => {
    if (!req.actor) family.fail(401, 'Please sign in.');
    return { _id: req.actor, role: req.role, isActive: req.isActive };
  });
  t.mock.method(family, 'resolve', async (_, id) => ({ id }));
  t.mock.method(User, 'find', query => ({
    select: async () => query._id.$in.includes('patient') && query.role === 'user'
      ? [{ _id: 'patient', name: 'Account Patient' }] : [],
  }));
  t.mock.method(FamilyMember, 'find', query => ({
    select: async () => [
      { _id: memberId, accountUserId: 'patient', fullName: 'Member' },
      { _id: wrongMember.familyMemberId, accountUserId: 'other-user', fullName: 'Other Member' },
    ].filter(member => query._id.$in.includes(member._id)),
  }));
  t.mock.method(User, 'findById', () => ({ select: async () => ({ name: 'Assigned Doctor', role: 'doctor' }) }));
  const appointment = { purchaseId: selfPurchase._id, doctorName: 'Assigned Doctor' };
  const appointmentFind = t.mock.method(Appointment, 'find', query => ({
    select: () => ({ sort: async () => query.purchaseId === selfPurchase._id ? [appointment] : [] }),
  }));
  t.mock.method(Purchase, 'find', query => ({
    sort: async () => [purchase, selfPurchase, unpaid, wrongMember, missingUser, invalidMember]
      .filter(p => p.status === query.status &&
        (!query.userId || query.userId === p.userId) &&
        (!query._id || query._id === p._id) &&
        (!query.familyMemberId || (query.familyMemberId.$in || [query.familyMemberId]).includes(p.familyMemberId))),
  }));
  t.mock.method(Plan, 'findOne', query => ({
    sort: async () => stored && stored.status === query.status && query.purchaseId.$in.includes(stored.purchaseId)
      ? stored : null,
    lean: async () => stored?.purchaseId === query.purchaseId ? stored : null,
  }));
  t.mock.method(Plan, 'find', query => ({
    select: async () => stored && query.purchaseId.$in.includes(stored.purchaseId) ? [stored] : [],
  }));
  t.mock.method(Plan, 'updateOne', async (key, update) => {
    assert.ok(key.assignedBy.$in.includes(update.$set.assignedBy));
    if (stored && !key.assignedBy.$in.includes(stored.assignedBy ?? null)) {
      throw Object.assign(new Error('Duplicate purchase'), { code: 11000 });
    }
    stored = {
      ...(stored || { purchaseId: key.purchaseId, userId: key.userId, appointments: [], ...update.$setOnInsert }),
      ...update.$set,
    };
    if (stored.startDate) stored.startDate = new Date(stored.startDate);
    if (update.$unset) delete stored.draft;
  });

  const myPlan = (userId, familyMemberId) => call(wellness.myPlan, {
    wellnessUserId: userId, accountUser: { _id: userId }, query: { familyMemberId },
  });
  const request = { actor: 'doctor', role: 'doctor', params: { patientId: 'patient', purchaseId: purchase._id } };
  const plan = {
    startDate: new Date().toISOString().slice(0, 10),
    durationWeeks: 2,
    healthConcern: 'Assigned concern',
    personalisedGoal: 'Assigned goal',
    precautions: 'Assigned precaution',
    lifestyleGuidance: { walking: 'Assigned walking routine' },
    meals: [{ week: 1, day: 1, slot: 'Breakfast', recipeId: 'oats-berries', quantity: '1 bowl', calories: 225, dietNote: 'Assigned diet note' }],
  };
  const save = (values, options = {}) => call(doctor.save, { ...request, body: values, ...options });
  const queue = (options = {}) => call(doctor.queue, { ...request, ...options });
  assert.equal((await call(authenticateUser, { headers: {} })).statusCode, 401);
  assert.equal((await queue({ actor: null })).statusCode, 401);
  assert.equal((await queue({ role: 'user' })).statusCode, 403);
  assert.equal((await queue({ isActive: false })).statusCode, 403);
  const pending = (await queue()).body.purchases;
  assert.deepEqual(pending.map(row => [row.id, row.status, row.beneficiaryName]), [
    [purchase._id, 'awaiting_assignment', 'Member'],
    [selfPurchase._id, 'awaiting_assignment', 'Account Patient'],
  ]);
  assert.equal(appointmentFind.mock.callCount(), 0);
  t.mock.method(Purchase, 'findOne', query => ({
    sort: async () => query.userId === 'pending-user' && query.status === 'pending' &&
      query.familyMemberId === memberId ? { ...unpaid, orderId: 'existing' } : null,
  }));
  assert.equal((await myPlan('other-user', 'self')).body.planStatus, 'locked');
  const pendingPlan = (await myPlan('pending-user', memberId)).body;
  assert.equal(pendingPlan.planStatus, 'payment_pending');
  assert.equal(pendingPlan.pendingPurchase.id, unpaid._id);
  assert.equal(pendingPlan.hasAccess, false);
  assert.equal(pendingPlan.plan, null);
  assert.equal((await myPlan('patient', memberId)).body.planStatus, 'awaiting_assignment');
  assert.equal((await save({ ...plan, publish: true }, { role: 'user' })).statusCode, 403);
  assert.equal((await save({ ...plan, publish: true }, { params: { ...request.params, patientId: 'other-user' } })).statusCode, 404);
  assert.equal((await save({ ...plan, publish: true }, { params: { ...request.params, purchaseId: 'invalid' } })).statusCode, 400);
  for (const unavailable of [unpaid, wrongMember, missingUser, invalidMember]) {
    assert.equal((await save({ ...plan, publish: true }, { params: { patientId: unavailable.userId, purchaseId: unavailable._id } })).statusCode, 404);
  }
  assert.equal((await save({ ...plan, durationWeeks: 5, publish: true })).statusCode, 400);
  assert.equal((await save({ ...plan, meals: [], publish: true })).statusCode, 400);
  assert.equal((await save({ ...plan, publish: false })).statusCode, 200);
  assert.equal(stored.assignedBy, 'doctor');
  assert.equal((await queue()).body.purchases[0].status, 'draft');
  assert.deepEqual((await queue({ actor: 'other-doctor' })).body.purchases.map(row => row.id), [selfPurchase._id]);
  assert.equal((await call(doctor.get, { ...request, actor: 'other-doctor' })).statusCode, 403);
  assert.equal((await save({ ...plan, publish: true }, { actor: 'other-doctor' })).statusCode, 409);
  assert.equal(stored.status, 'draft');
  assert.equal((await call(doctor.get, request)).body.plan.healthConcern, 'Assigned concern');
  assert.equal((await myPlan('patient', memberId)).body.planStatus, 'awaiting_assignment');
  assert.equal((await save({ ...plan, publish: true })).statusCode, 200);
  assert.equal((await save({ ...plan, healthConcern: 'Unpublished edit', publish: false })).statusCode, 200);
  assert.equal((await queue()).body.purchases[0].status, 'active');
  assert.equal((await call(doctor.get, request)).body.plan.healthConcern, 'Unpublished edit');
  const published = await call(doctor.get, { ...request, query: { version: 'published' } });
  assert.equal(published.body.plan.healthConcern, 'Assigned concern');
  assert.equal(published.body.plan.draft, undefined);
  const active = await myPlan('patient', memberId);
  assert.equal(active.body.planStatus, 'active');
  assert.equal(active.body.plan.healthConcern, 'Assigned concern');
  assert.equal(active.body.plan.weeks[0].days[0].meals[0].recipeId, 'oats-berries');
  assert.equal(active.body.plan.weeks[0].days[0].meals[0].calories, 225);
  assert.equal(active.body.plan.precautions, 'Assigned precaution');
  assert.equal(active.body.plan.lifestyleGuidance.walking, 'Assigned walking routine');
  assert.equal(active.body.plan.recipes.length, 1);
  assert.equal(active.body.plan.doctorName, 'Assigned Doctor');
  assert.deepEqual(active.body.plan.appointments, []);
  assert.equal((await save({ ...plan, publish: false }, { actor: 'other-doctor' })).statusCode, 409);
  assert.equal((await myPlan('patient', 'self')).body.planStatus, 'awaiting_assignment');

  // A legacy published plan with a linked appointment still loads for its owner.
  stored = { ...stored, purchaseId: selfPurchase._id, familyMemberId: 'self' };
  const linked = await myPlan('patient', 'self');
  assert.equal(linked.body.planStatus, 'active');
  assert.deepEqual(linked.body.plan.appointments, [appointment]);
  const owned = (await queue()).body.purchases.find(row => row.id === selfPurchase._id);
  assert.equal(owned.status, 'active');
});
