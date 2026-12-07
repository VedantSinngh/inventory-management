/**
 * List endpoints used by the Analytics page.
 *  - GET /api/forecasts did not exist (404), which made Promise.all reject and left
 *    every Analytics KPI "undefined". It now returns the latest forecast per product.
 *  - GET /api/orders had no upper bound on ?limit and no date filter.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import supertest from 'supertest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import User from '../models/User.js';
import Product from '../models/Product.js';
import Order from '../models/Order.js';
import Forecast from '../models/Forecast.js';
import forecastRoutes from '../routes/forecastRoutes.js';
import orderRoutes from '../routes/orderRoutes.js';

process.env.JWT_SECRET = process.env.JWT_SECRET && process.env.JWT_SECRET.length >= 32
  ? process.env.JWT_SECRET
  : 'list-routes-test-secret-at-least-32-chars!';

test('Analytics list endpoints', async (t) => {
  const mongod = await MongoMemoryServer.create({ instance: { launchTimeout: 30000 } });
  await mongoose.connect(mongod.getUri());
  const app = express();
  app.use(express.json());
  app.use('/api/forecasts', forecastRoutes);
  app.use('/api/orders', orderRoutes);
  const req = supertest(app);

  try {
    const admin = await User.create({ name: 'a', email: 'a@list.test', password: 'x'.repeat(10), role: 'ADMIN' });
    const staff = await User.create({ name: 's', email: 's@list.test', password: 'x'.repeat(10), role: 'STAFF' });
    const adminTok = jwt.sign({ id: admin._id }, process.env.JWT_SECRET);
    const staffTok = jwt.sign({ id: staff._id }, process.env.JWT_SECRET);
    const [p1, p2] = await Product.create([
      { name: 'One', sku: 'L-1', category: 'T', price: 1, stock: 1 },
      { name: 'Two', sku: 'L-2', category: 'T', price: 1, stock: 1 }
    ]);

    const mk = (product, predictedDemand, createdAt) => Forecast.create({
      product, forecastDate: createdAt, forecast: { predictedDemand }, createdAt
    });
    await mk(p1._id, 10, new Date('2026-01-01'));
    await mk(p1._id, 11, new Date('2026-02-01')); // latest for p1
    await mk(p2._id, 20, new Date('2026-01-15'));

    await t.test('GET /api/forecasts returns the latest forecast per product, populated', async () => {
      const res = await req.get('/api/forecasts?limit=10').set('Authorization', `Bearer ${adminTok}`);
      assert.equal(res.status, 200);
      assert.equal(res.body.data.length, 2);
      const bySku = Object.fromEntries(res.body.data.map((f) => [f.product.sku, f.forecast.predictedDemand]));
      assert.deepEqual(bySku, { 'L-1': 11, 'L-2': 20 });
    });

    await t.test('GET /api/forecasts is ADMIN/MANAGER only', async () => {
      const res = await req.get('/api/forecasts').set('Authorization', `Bearer ${staffTok}`);
      assert.equal(res.status, 403);
    });

    const now = Date.now();
    await Order.collection.insertMany([
      { type: 'SALES', status: 'COMPLETED', items: [{ product: p1._id, quantity: 1, priceAtTime: 1 }], totalAmount: 1, createdAt: new Date(now - 200 * 864e5) },
      { type: 'SALES', status: 'COMPLETED', items: [{ product: p1._id, quantity: 2, priceAtTime: 1 }], totalAmount: 2, createdAt: new Date(now - 10 * 864e5) }
    ]);

    await t.test('GET /api/orders?since= filters by creation date', async () => {
      const since = new Date(now - 90 * 864e5).toISOString();
      const res = await req.get(`/api/orders?since=${encodeURIComponent(since)}`).set('Authorization', `Bearer ${adminTok}`);
      assert.equal(res.status, 200);
      assert.equal(res.body.data.length, 1);
      assert.equal(res.body.data[0].totalAmount, 2);
    });

    await t.test('GET /api/orders rejects an invalid since and caps limit at 1000', async () => {
      const bad = await req.get('/api/orders?since=not-a-date').set('Authorization', `Bearer ${adminTok}`);
      assert.equal(bad.status, 400);
      const big = await req.get('/api/orders?limit=999999').set('Authorization', `Bearer ${adminTok}`);
      assert.equal(big.status, 200);
      assert.equal(big.body.pagination.limit, 1000);
    });
  } finally {
    await mongoose.disconnect();
    await mongod.stop();
  }
});
