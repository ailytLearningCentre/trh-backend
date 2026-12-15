const User = require('../models/User');
const FamilyMember = require('../models/FamilyMember');
const Purchase = require('../models/WellnessPurchase');
const Plan = require('../models/AssignedWellnessPlan');
const recipes = require('../config/wellnessRecipes.json');
const family = require('../services/familyMemberService');

const dayMs = 86400000;
const slots = ['Breakfast', 'Mid-Morning', 'Lunch', 'Evening Snack', 'Dinner'];
const guidanceFields = ['activity', 'walking', 'yoga', 'hydration', 'sleep', 'stressManagement', 'routine'];
const objectId = /^[a-f0-9]{24}$/i;
const fail = family.fail;

const forDoctor = fn => async (req, res) => {
  try {
    const doctor = await family.account(req);
    if (doctor.role !== 'doctor' || doctor.isActive === false) fail(403, 'Doctor access required.');
    await fn(req, res, String(doctor._id));
  } catch (error) {
    const status = error.code === 11000 ? 409 : error.status || 500;
    res.status(status).json({
      success: false,
      message: status === 409 ? 'The plan changed. Reload it and try again.' :
        status === 500 ? 'Unable to process this wellness plan.' : error.message,
    });
  }
};

async function eligiblePurchases(filter = {}) {
  const purchases = await Purchase.find({ ...filter, status: 'active' })
    .sort({ activatedAt: -1 });
  if (!purchases.length) return [];

  const userIds = [...new Set(purchases.map(p => p.userId))];
  const memberIds = [...new Set(purchases.map(p => p.familyMemberId)
    .filter(id => typeof id === 'string' && objectId.test(id)))];
  const [users, members] = await Promise.all([
    User.find({ _id: { $in: userIds }, role: 'user' }).select('name'),
    memberIds.length ? FamilyMember.find({
      _id: { $in: memberIds }, accountUserId: { $in: userIds }, isActive: true,
    }).select('accountUserId fullName') : [],
  ]);
  const byUser = new Map(users.map(user => [String(user._id), user]));
  const byMember = new Map(members.map(member => [String(member._id), member]));
  const eligible = [];
  for (const purchase of purchases) {
    const user = byUser.get(purchase.userId);
    if (!user) continue;
    const memberId = purchase.familyMemberId || 'self';
    const member = byMember.get(memberId);
    if (memberId !== 'self' && member?.accountUserId !== purchase.userId) continue;
    const beneficiaryName = purchase.beneficiaryName?.trim() ||
      (memberId === 'self' ? user.name?.trim() : member.fullName?.trim()) ||
      'Patient';
    eligible.push({ purchase, beneficiaryName });
  }
  return eligible;
}

function patientPurchases(userId, purchaseId) {
  return eligiblePurchases({
    userId,
    ...(purchaseId ? { _id: purchaseId } : {}),
  });
}

function planKey(purchase) {
  return {
    userId: purchase.userId,
    familyMemberId: purchase.familyMemberId || 'self',
    purchaseId: purchase._id,
  };
}

function matchesBeneficiary(plan, purchase) {
  return plan.userId === purchase.userId &&
    (plan.familyMemberId || 'self') === (purchase.familyMemberId || 'self');
}

async function summaries(eligible, doctorId) {
  if (!eligible.length) return [];
  const existing = await Plan.find({
    purchaseId: { $in: eligible.map(({ purchase }) => purchase._id) },
  }).select('purchaseId userId familyMemberId assignedBy status startDate endDate currentWeek duration assignedAt healthConcern draft.healthConcern');
  const byPurchase = new Map(existing.map(plan => [String(plan.purchaseId), plan]));
  const now = Date.now();
  const results = [];
  for (const { purchase, beneficiaryName } of eligible) {
    const plan = byPurchase.get(String(purchase._id));
    if (plan && (!matchesBeneficiary(plan, purchase) ||
        (plan.assignedBy && plan.assignedBy !== doctorId))) continue;
    const status = plan?.status === 'active' && plan.endDate && +plan.endDate < now
      ? 'completed' : plan?.status || 'awaiting_assignment';
    results.push({
      id: String(purchase._id),
      programName: purchase.programName,
      beneficiaryName,
      durationLabel: purchase.durationLabel,
      maxWeeks: purchase.months * 4,
      userId: purchase.userId,
      status,
      healthConcern: plan?.healthConcern || plan?.draft?.healthConcern,
      assignedAt: plan?.assignedAt,
      planDuration: plan?.duration,
      currentWeek: plan?.startDate ? Math.max(1, Math.floor((now - +plan.startDate) / (7 * dayMs)) + 1) : plan?.currentWeek,
    });
  }
  return results;
}

const queue = forDoctor(async (req, res, doctorId) => {
  const eligible = await eligiblePurchases();
  res.json({ success: true, recipes, purchases: await summaries(eligible, doctorId) });
});

const list = forDoctor(async (req, res, doctorId) => {
  const eligible = await patientPurchases(req.params.patientId);
  res.json({ success: true, recipes, purchases: await summaries(eligible, doctorId) });
});

async function selectedPurchase(req) {
  const { purchaseId, patientId } = req.params;
  if (typeof purchaseId !== 'string' || !objectId.test(purchaseId)) {
    fail(400, 'Invalid wellness purchase ID.');
  }
  const [entry] = await patientPurchases(patientId, purchaseId);
  if (!entry) fail(404, 'No eligible paid purchase for this beneficiary.');
  return entry.purchase;
}

const get = forDoctor(async (req, res, doctorId) => {
  const purchase = await selectedPurchase(req);
  const plan = await Plan.findOne({ purchaseId: purchase._id }).lean();
  if (plan && (!matchesBeneficiary(plan, purchase) ||
      (plan.assignedBy && plan.assignedBy !== doctorId))) {
    fail(403, 'This wellness plan is unavailable to your account.');
  }
  const published = req.query?.version === 'published';
  if (published && (!plan || !['active', 'completed'].includes(plan.status))) {
    fail(404, 'No published plan for this beneficiary.');
  }
  if (plan) {
    const { draft, ...saved } = plan;
    return res.json({ success: true, plan: published ? saved : draft || saved });
  }
  res.json({ success: true, plan: null });
});

function inputText(value) {
  if (value == null) return '';
  if (typeof value !== 'string' || value.length > 2000) fail(400, 'Use text of up to 2000 characters.');
  return value.trim();
}

const dateAt = timestamp => new Date(timestamp).toISOString().slice(0, 10);

function validate(body, purchase) {
  const { startDate, durationWeeks, meals, publish } = body;
  const start = typeof startDate === 'string' ? Date.parse(startDate) : NaN;
  if (!Number.isFinite(start) || dateAt(start) !== startDate ||
      !Number.isInteger(durationWeeks) || durationWeeks < 1 ||
      durationWeeks > purchase.months * 4 || typeof publish !== 'boolean' ||
      !Array.isArray(meals) || meals.length > durationWeeks * 35) {
    fail(400, 'Choose a valid start date and duration within the paid program.');
  }
  const healthConcern = inputText(body.healthConcern);
  const personalisedGoal = inputText(body.personalisedGoal);
  if (publish && (!healthConcern || !personalisedGoal || !meals.length)) {
    fail(400, 'Add a health concern, personalised goal and at least one meal before publishing.');
  }

  const weeks = Array.from({ length: durationWeeks }, (_, index) => {
    const firstDay = start + index * 7 * dayMs;
    return {
      number: index + 1,
      startDate: dateAt(firstDay),
      endDate: dateAt(firstDay + 6 * dayMs),
      days: Array.from({ length: 7 }, (_, day) => ({
        day: day + 1, date: dateAt(firstDay + day * dayMs), meals: [],
      })),
    };
  });
  const usedRecipes = new Map();
  for (const meal of meals) {
    const day = weeks[meal?.week - 1]?.days[meal?.day - 1];
    const recipe = recipes.find(r => r.id === meal?.recipeId);
    if (!day || !slots.includes(meal.slot) || !recipe ||
        day.meals.some(m => m.slot === meal.slot)) fail(400, 'Choose one valid recipe per meal slot.');
    const time = inputText(meal.time);
    const quantity = inputText(meal.quantity);
    if ((time && !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) || (publish && !quantity)) {
      fail(400, 'Add a portion for every meal and use HH:MM for meal times.');
    }
    usedRecipes.set(recipe.id, recipe);
    const calories = meal.calories;
    if (calories != null && (!Number.isInteger(calories) || calories < 0 || calories > 10000)) {
      fail(400, 'Enter calories as a number from 0 to 10000.');
    }
    day.meals.push({
      slot: meal.slot, recipeId: recipe.id, time, quantity,
      ...(calories != null ? { calories } : {}),
      dietNote: inputText(meal.dietNote),
      doctorInstruction: inputText(meal.doctorInstruction),
    });
  }
  for (const week of weeks) {
    for (const day of week.days) day.meals.sort((a, b) => slots.indexOf(a.slot) - slots.indexOf(b.slot));
  }
  return {
    startDate, endDate: new Date(start + durationWeeks * 7 * dayMs - 1).toISOString(),
    duration: `${durationWeeks} ${durationWeeks === 1 ? 'week' : 'weeks'}`,
    weeks, recipes: [...usedRecipes.values()], healthConcern, personalisedGoal,
    doctorNotes: inputText(body.doctorNotes),
    planInstructions: inputText(body.planInstructions),
    precautions: inputText(body.precautions),
    followUpNotes: inputText(body.followUpNotes),
    lifestyleGuidance: Object.fromEntries(guidanceFields.map(key => [key, inputText(body.lifestyleGuidance?.[key])])),
  };
}

const save = forDoctor(async (req, res, doctorId) => {
  const purchase = await selectedPurchase(req);
  const data = validate(req.body || {}, purchase);
  const key = {
    ...planKey(purchase),
    ...family.scope(purchase.familyMemberId || 'self'),
    assignedBy: { $in: [doctorId, '', null] },
  };
  // A competing claim cannot match this filter. The unique purchase index
  // rejects its upsert, including when two doctors save a new plan at once.
  const owner = { assignedBy: doctorId, familyMemberId: purchase.familyMemberId || 'self' };
  const program = { programId: purchase.programId, programName: purchase.programName };
  if (req.body.publish) {
    await Plan.updateOne(key, {
      $set: { ...program, ...data, status: 'active', ...owner, assignedAt: new Date() },
      $unset: { draft: 1 },
    }, { upsert: true, runValidators: true });
  } else {
    await Plan.updateOne(key, {
      $setOnInsert: { ...program, status: 'draft' },
      $set: { ...owner, draft: data },
    }, { upsert: true, runValidators: true });
  }
  res.json({ success: true });
});

module.exports = { queue, list, get, save };
