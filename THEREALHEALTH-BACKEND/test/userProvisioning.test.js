const assert = require("node:assert/strict");
const { after, before, test } = require("node:test");
const { once } = require("node:events");
const express = require("express");
const jwt = require("jsonwebtoken");
const { OAuth2Client } = require("google-auth-library");
const User = require("../models/User");

process.env.JWT_SECRET = "user-provisioning-test";
process.env.GOOGLE_SERVER_CLIENT_ID = "test-google-audience";

const users = [];
const googlePayloads = new Map();
const adminToken = jwt.sign({ role: "admin" }, process.env.JWT_SECRET);
const app = express();
app.use(express.json());
app.use("/admin", require("../routes/adminRoutes"));
app.use("/auth", require("../routes/authRoutes"));
app.use("/user", require("../routes/userRoutes"));

let server;
before(async () => {
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
});
after(() => server.close());

User.exists = async ({ email }) => users.some((user) => user.email === email);
User.findOne = async (query) =>
  users.find((user) => Object.entries(query).every(([key, value]) => user[key] === value));
User.prototype.save = async function () {
  await this.validate();
  if (users.some((user) => user !== this && user.email === this.email)) {
    throw Object.assign(new Error("Duplicate email"), { code: 11000, keyPattern: { email: 1 } });
  }
  if (!users.includes(this)) users.push(this);
  return this;
};
User.create = (fields) => new User(fields).save();
User.findOneAndUpdate = async ({ _id, email, googleId }, { $set }) => {
  const user = users.find((record) => record._id === _id && record.email === email);
  if (!user || !googleId.$in.includes(user.googleId ?? null)) return null;
  Object.assign(user, $set);
  return user;
};
OAuth2Client.prototype.verifyIdToken = async ({ idToken, audience }) => {
  assert.equal(audience, process.env.GOOGLE_SERVER_CLIENT_ID);
  return { getPayload: () => googlePayloads.get(idToken) };
};

async function post(path, body, token) {
  const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token && { Authorization: `Bearer ${token}` }),
    },
    body: JSON.stringify(body),
  });
  return { status: response.status, data: await response.json() };
}

for (const role of ["user", "doctor", "admin"]) {
  test(`provisioned ${role} links on first Google login and retains its role`, async () => {
    const email = `${role}@gmail.com`;
    const created = await post("/admin/users", {
      name: "  Provisioned Name  ",
      email: `  ${email.toUpperCase()}  `,
      role,
      ...(role === "doctor" && { phone: " 1234567890 " }),
    }, adminToken);
    assert.equal(created.status, 201);
    assert.equal(created.data.user.name, "Provisioned Name");
    assert.equal(created.data.user.email, email);
    assert.equal(created.data.user.isActive, true);
    assert.equal(created.data.user.googleId, undefined);
    assert.equal(created.data.user.contactPhoneNumber, role === "doctor" ? "1234567890" : undefined);

    const idToken = `token-for-${role}`;
    const sub = `subject-for-${role}`;
    googlePayloads.set(idToken, { sub, email, email_verified: true });

    for (let attempt = 0; attempt < 2; attempt++) {
      const login = await post("/auth/google", { idToken });
      assert.equal(login.status, 200);
      assert.equal(login.data.role, role);
      assert.equal(login.data.isNewUser, false);
      const claims = jwt.verify(login.data.token, process.env.JWT_SECRET);
      assert.equal(claims.phone, created.data.user._id);
      assert.equal(claims.role, role);
      assert.equal(claims.googleId, sub);
    }
    assert.equal(users.filter((user) => user.email === email).length, 1);
    assert.equal(users.find((user) => user._id === created.data.user._id).googleId, sub);
  });
}

test("validates admin access, fields and duplicate email protection", async () => {
  const fields = { name: "Duplicate Test", role: "user", email: "duplicate@gmail.com" };
  const userToken = jwt.sign({ role: "user" }, process.env.JWT_SECRET);
  assert.equal((await post("/admin/users", fields)).status, 401);
  assert.equal((await post("/admin/users", fields, userToken)).status, 403);
  assert.equal((await post("/admin/users", { ...fields, role: "owner" }, adminToken)).status, 400);
  assert.equal((await post("/admin/users", { ...fields, email: "invalid" }, adminToken)).status, 400);
  assert.equal((await post("/admin/users", { ...fields, name: " " }, adminToken)).status, 400);

  const results = await Promise.all([
    post("/admin/users", fields, adminToken),
    post("/admin/users", { ...fields, email: " DUPLICATE@GMAIL.COM " }, adminToken),
  ]);
  assert.deepEqual(results.map(({ status }) => status).sort(), [201, 409]);
  assert.equal(results.find(({ status }) => status === 409).data.message,
    "A user with this email already exists.");
});

test("existing Google users keep the user role and new logins still require registration", async () => {
  const email = "existing@gmail.com";
  await User.create({ _id: "google:existing", googleId: "existing", email, role: "user" });
  googlePayloads.set("existing-token", { sub: "existing", email, email_verified: true });
  const existing = await post("/auth/google", { idToken: "existing-token" });
  assert.equal(existing.status, 200);
  assert.equal(existing.data.role, "user");
  assert.equal(existing.data.isNewUser, false);

  googlePayloads.set("new-token", { sub: "new", email: "new@gmail.com", email_verified: true });
  const newLogin = await post("/auth/google", { idToken: "new-token" });
  assert.equal(newLogin.status, 200);
  assert.equal(newLogin.data.role, "user");
  assert.equal(newLogin.data.isNewUser, true);
});

test("requires a verified email and rejects a second Google subject for a linked email", async () => {
  const email = "linked-admin@gmail.com";
  await User.create({ _id: "linked-admin", googleId: "original", email, role: "admin" });
  googlePayloads.set("unverified", { sub: "other", email, email_verified: false });
  googlePayloads.set("other-subject", { sub: "other", email, email_verified: true });
  assert.equal((await post("/auth/google", { idToken: "unverified" })).status, 401);
  assert.equal((await post("/auth/google", { idToken: "other-subject" })).status, 409);
});

test("public creation cannot assign an admin role or link a Google subject", async () => {
  const response = await post("/user", {
    _id: "public-user",
    name: "Public User",
    email: "public@gmail.com",
    role: "admin",
    googleId: "client-supplied",
  });
  assert.equal(response.status, 201);
  assert.equal(response.data.user.role, "user");
  assert.equal(response.data.user.googleId, undefined);
});
