/**
 * Regression tests for role-based authorization.
 *
 * Bug: routes called authorize(['ADMIN', 'MANAGER']) (an array) while authorize
 * used rest parameters, so allowedRoles became [['ADMIN','MANAGER']] and every
 * role, including ADMIN, got 403 on /api/inventory/dead-stock and /api/llm-alerts/*.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import supertest from 'supertest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { authorize } from '../middleware/auth.js';
import User from '../models/User.js';
import inventoryRoutes from '../routes/inventoryRoutes.js';

process.env.JWT_SECRET = process.env.JWT_SECRET && process.env.JWT_SECRET.length >= 32
  ? process.env.JWT_SECRET
  : 'rbac-test-secret-at-least-32-characters-long';

// Minimal res double for unit-testing middleware
const mockRes = () => {
  const res = { statusCode: 200, body: null };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  return res;
};

const run = (mw, role) => {
  const res = mockRes();
  let nextCalled = false;
  mw({ user: role ? { role } : undefined }, res, () => { nextCalled = true; });
  return { nextCalled, status: res.statusCode };
};

test('authorize(): unit behaviour', async (t) => {
  await t.test('variadic form allows listed roles and denies others', () => {
    const mw = authorize('ADMIN', 'MANAGER');
    assert.equal(run(mw, 'ADMIN').nextCalled, true);
    assert.equal(run(mw, 'MANAGER').nextCalled, true);
    assert.equal(run(mw, 'STAFF').status, 403);
  });

  await t.test('array form behaves identically (regression)', () => {
    const mw = authorize(['ADMIN', 'MANAGER']);
    assert.equal(run(mw, 'ADMIN').nextCalled, true);
    assert.equal(run(mw, 'MANAGER').nextCalled, true);
    assert.equal(run(mw, 'STAFF').status, 403);
  });

  await t.test('missing user is denied', () => {
    assert.equal(run(authorize('ADMIN'), null).status, 403);
  });
});

test('GET /api/inventory/dead-stock role matrix (integration)', async (t) => {
  const mongod = await MongoMemoryServer.create({ instance: { launchTimeout: 30000 } });
  await mongoose.connect(mongod.getUri());

  const app = express();
  app.use(express.json());
  app.use('/api/inventory', inventoryRoutes);
  const request = supertest(app);

  const mk = async (role) => {
    const u = await User.create({ name: role, email: `${role.toLowerCase()}@rbac.test`, password: 'Passw0rd!123', role });
    return jwt.sign({ id: u._id }, process.env.JWT_SECRET);
  };
  const tokens = { ADMIN: await mk('ADMIN'), MANAGER: await mk('MANAGER'), STAFF: await mk('STAFF') };

  try {
    for (const [role, expected] of [['ADMIN', 200], ['MANAGER', 200], ['STAFF', 403]]) {
      await t.test(`${role} -> ${expected}`, async () => {
        const res = await request.get('/api/inventory/dead-stock').set('Authorization', `Bearer ${tokens[role]}`);
        assert.equal(res.status, expected, JSON.stringify(res.body));
      });
    }
    await t.test('no token -> 401', async () => {
      const res = await request.get('/api/inventory/dead-stock');
      assert.equal(res.status, 401);
    });
  } finally {
    await mongoose.disconnect();
    await mongod.stop();
  }
});
