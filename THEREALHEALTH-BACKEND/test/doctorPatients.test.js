const test = require('node:test');
const assert = require('node:assert/strict');
const controller = require('../controllers/doctorController');
const User = require('../models/User');
const Appointment = require('../models/Appointment');
const Plan = require('../models/AssignedWellnessPlan');

test('patients are scoped by doctor and include only the latest active personal program', async t => {
  t.mock.method(User, 'findOne', q => q._id === 'doctor' && q.role === 'doctor' ? {_id:'doctor'} : null);
  t.mock.method(Appointment, 'find', query => {
    assert.deepEqual(query, {doctorId:'doctor'});
    return {select: () => [{userId:'one'}, {userId:'one'}, {userId:'two'}]};
  });
  t.mock.method(User, 'find', query => ({select: fields => {
    assert.match(fields, /profileImage/);
    assert.deepEqual(query._id.$in, ['one','two']);
    return query._id.$in.map(_id => ({_id, toObject: () => ({_id})}));
  }}));
  t.mock.method(Plan, 'find', query => {
    assert.equal(query.assignedBy,'doctor');
    assert.equal(query.status,'active');
    assert.deepEqual(query.familyMemberId.$in,['self',null]);
    assert.ok(query.$or[1].endDate.$gte instanceof Date);
    return {select: () => ({sort: order => {
      assert.equal(order.assignedAt,-1);
      return ['Current','Older'].map(programName => ({userId:'one',status:'active',programName}));
    }})};
  });
  const res = {status(code){this.code=code;return this;},json(obj){return obj;}};
  const result = await controller.getPatients({user:{phone:'doctor'},query:{doctorId:'other'}},res);
  assert.equal(res.code,200);
  assert.equal(result.patients.length,2);
  assert.deepEqual(result.patients[0].activePlan,{programName:'Current',status:'active'});
  assert.equal(result.patients[1].activePlan,null);
  await controller.getPatients({user:{}},res);
  assert.equal(res.code,403);
});
