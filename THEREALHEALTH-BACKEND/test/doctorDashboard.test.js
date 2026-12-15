const test = require('node:test');
const assert = require('node:assert/strict');
const bookings = require('../controllers/appointmentController');
const doctors = require('../controllers/doctorController');
const User = require('../models/User');
const Appointment = require('../models/Appointment');
const Availability = require('../models/DoctorAvailability');
const Notification = require('../models/DoctorNotification');

test('selected booking is pending for A only, unassigned bookings stay private', async t => {
  process.env.JWT_SECRET = 'test-only';
  const roster = [{_id:'A', name:'First'}, {_id:'B', name:'Second'}];
  const rows = [];
  t.mock.method(User, 'findById', async () => ({_id:'patient'}));
  t.mock.method(User, 'findOne', q => roster.find(d => d._id === q._id));
  t.mock.method(User, 'find', () => ({select: () => roster}));
  t.mock.method(Availability, 'find', async () => []);
  t.mock.method(Appointment, 'countDocuments', async () => 0);
  t.mock.method(Appointment, 'findOne', async () => null);
  t.mock.method(Appointment, 'create', async data => {
    const row = new Appointment(data);
    rows.push(row);
    return row;
  });
  t.mock.method(Appointment, 'find', q => ({
    select: () => rows.filter(r => r.timeSlot === q.timeSlot),
    sort: () => rows.filter(r => r.doctorId === q.doctorId),
  }));
  t.mock.method(Notification, 'find', q => ({sort: () => [{doctorId:'A'}].filter(n => n.doctorId === q.doctorId)}));
  const res = {status(code) {this.code = code; return this;}, json(body) {return body;}};
  const user = {phone:'patient'};
  const {doctors: directory} = await bookings.listDoctors({user},res);
  const body = {doctorId:directory[0].id,date:'2026-12-15',timeSlot:'9:00 AM - 9:30 AM'};
  assert.notEqual(body.doctorId,'A');
  const result = await bookings.bookAppointment({user,body},res);
  assert.equal(result.appointment.doctorId,body.doctorId);
  assert.equal(rows[0].status,'pending');
  await bookings.bookAppointment({user,body},res);
  assert.equal(res.code,400);
  await bookings.bookAppointment({user,body:{...body,doctorId:undefined}},res);
  assert.equal(rows[1].doctorId,'');
  for (const phone of ['A','B']) {
    const req = {user:{phone},query:{doctorId:'A'}};
    const expected = phone === 'A' ? 1 : 0;
    assert.equal((await doctors.getAppointments(req,res)).appointments.length,expected);
    assert.equal((await doctors.getNotifications(req,res)).notifications.length,expected);
  }
  await doctors.getAppointments({user:{}},res);
  assert.equal(res.code,403);
});
