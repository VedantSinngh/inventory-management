/**
 * Node <-> ML service integration, using a stub HTTP server in place of the Python
 * service (the real service is exercised in ml/tests and the end-to-end check).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import supertest from 'supertest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import Product from '../models/Product.js';
import Order from '../models/Order.js';
import User from '../models/User.js';
import Alert from '../models/Alert.js';
import DriftReport from '../models/DriftReport.js';
import forecastingService from '../services/forecastingService.js';
import { getWeeklySeries, lastCompleteWeekStart, weekStartUTC } from '../services/salesSeriesService.js';
import { runDriftCheck } from '../services/driftMonitorService.js';
import mlRoutes from '../routes/mlRoutes.js';

process.env.JWT_SECRET = process.env.JWT_SECRET && process.env.JWT_SECRET.length >= 32
  ? process.env.JWT_SECRET
  : 'ml-test-secret-at-least-32-characters-long!!';

const API_KEY = 'stub-key';
const DAY = 24 * 60 * 60 * 1000;

// ------------------------------------------------------------ stub ML service
const stub = { requests: [], driftStatus: 'DRIFT' };
const stubServer = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    const parsed = body ? JSON.parse(body) : null;
    stub.requests.push({ path: req.url, key: req.headers['x-api-key'], body: parsed });
    const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (req.url === '/health') return send(200, { status: 'ok', model_loaded: true, model_version: 'gbm-test' });
    if (req.headers['x-api-key'] !== API_KEY) return send(401, { detail: 'invalid or missing X-API-Key' });
    if (req.url === '/v1/model-info') return send(200, { version: 'gbm-test', trained_at: 'now', data_source: 'stub', n_skus: 1, n_weeks: 10, horizon: 4, reference_wape_h1: 0.4 });
    if (req.url === '/v1/metrics') return send(200, { requests: 1, errors: 0, latency_ms: { p50: 5, p95: 9, p99: 9 } });
    if (req.url === '/v1/forecast') {
      const h = parsed.horizon;
      return send(200, {
        model_version: 'gbm-test',
        forecasts: parsed.series.map((s) => ({
          sku: s.sku, method: 'gbm', weeks: Array.from({ length: h }, (_, i) => `w${i}`),
          mean: Array(h).fill(12.4), lower: Array(h).fill(7), upper: Array(h).fill(19)
        }))
      });
    }
    if (req.url === '/v1/drift') {
      return send(200, {
        status: stub.driftStatus, model_version: 'gbm-test', n_skus: parsed.series.length,
        features: { lag_1: { psi: 0.31, status: 'significant' } },
        level_shift: { status: 'stable', skus_shifted: 0, skus_compared: 1 },
        performance: { status: 'degraded', live_wape: 0.9, reference_wape: 0.4, ratio: 2.25 }
      });
    }
    send(404, { detail: 'not found' });
  });
});

test('ML integration', async (t) => {
  const mongod = await MongoMemoryServer.create({ instance: { launchTimeout: 30000 } });
  await mongoose.connect(mongod.getUri());
  await new Promise((r) => stubServer.listen(0, r));
  const stubUrl = `http://127.0.0.1:${stubServer.address().port}`;
  process.env.ML_SERVICE_URL = stubUrl;
  process.env.ML_API_KEY = API_KEY;

  try {
    const admin = await User.create({ name: 'a', email: 'a@ml.test', password: 'x'.repeat(10), role: 'ADMIN' });
    const staff = await User.create({ name: 's', email: 's@ml.test', password: 'x'.repeat(10), role: 'STAFF' });
    const product = await Product.create({ name: 'Widget', sku: 'W-ML', category: 'Test', price: 10, stock: 5 });

    // Sales on 6 of the last 10 complete weeks + one order in the current (incomplete) week
    const lastWeek = lastCompleteWeekStart();
    for (const k of [9, 8, 6, 4, 2, 0]) {
      const createdAt = new Date(lastWeek.getTime() - k * 7 * DAY + 2 * DAY + 3600e3);
      await Order.create({ type: 'SALES', status: 'COMPLETED', items: [{ product: product._id, quantity: 10 + k, priceAtTime: 1 }], totalAmount: 1, createdAt });
    }
    await Order.create({ type: 'SALES', status: 'COMPLETED', items: [{ product: product._id, quantity: 999, priceAtTime: 1 }], totalAmount: 1, createdAt: new Date() });

    await t.test('weekly series: Monday-aligned, zero-filled, current week excluded', async () => {
      const [s] = await getWeeklySeries([product._id], 20);
      assert.equal(s.sku, 'W-ML');
      assert.equal(s.history.length, 10); // first sale (9 weeks back) .. last complete week
      assert.ok(s.history.every((p) => new Date(`${p.week}T00:00:00Z`).getUTCDay() === 1));
      assert.deepEqual(s.history.map((p) => p.quantity), [19, 18, 0, 16, 0, 14, 0, 12, 0, 10]);
      assert.ok(!s.history.some((p) => p.quantity === 999), 'in-progress week must be excluded');
      assert.equal(weekStartUTC(new Date('2026-12-06T12:00:00Z')).toISOString().slice(0, 10), '2026-11-30');
    });

    await t.test('ML forecast: uses the service, sends API key, sends only sku/week/quantity', async () => {
      stub.requests.length = 0;
      const doc = await forecastingService.generateForecast(String(product._id), { method: 'ML_GRADIENT_BOOSTING', horizonWeeks: 3 });
      assert.equal(doc.method, 'ML_GRADIENT_BOOSTING');
      assert.equal(doc.period, 'WEEKLY');
      assert.equal(doc.forecast.predictedDemand, 12);
      assert.equal(doc.forecast.confidenceInterval.lower, 7);
      assert.equal(doc.forecast.model.version, 'gbm-test');
      assert.equal(doc.forecast.model.horizon.length, 3);
      assert.equal(doc.forecast.fallbackReason, undefined);
      const call = stub.requests.find((r) => r.path === '/v1/forecast');
      assert.equal(call.key, API_KEY);
      assert.deepEqual(Object.keys(call.body.series[0]).sort(), ['history', 'sku']); // no productId / internal ids
      assert.deepEqual(Object.keys(call.body.series[0].history[0]).sort(), ['quantity', 'week']);
    });

    await t.test('ML forecast falls back to exponential smoothing when the service is down', async () => {
      process.env.ML_SERVICE_URL = 'http://127.0.0.1:9'; // nothing listens on the discard port
      try {
        const doc = await forecastingService.generateForecast(String(product._id), { method: 'ML_GRADIENT_BOOSTING' });
        assert.equal(doc.method, 'EXPONENTIAL_SMOOTHING');
        assert.match(doc.forecast.fallbackReason, /ML service unavailable/);
        assert.ok(doc.forecast.predictedDemand >= 0);
      } finally {
        process.env.ML_SERVICE_URL = stubUrl;
      }
    });

    await t.test('drift check stores a report and raises ONE MODEL_DRIFT alert per day', async () => {
      const first = await runDriftCheck({ trigger: 'manual', userId: admin._id });
      assert.equal(first.status, 'DRIFT');
      assert.ok(first.alert, 'alert id stored on report');
      const alert = await Alert.findById(first.alert);
      assert.equal(alert.type, 'MODEL_DRIFT');
      assert.equal(alert.severity, 'HIGH'); // performance degraded
      assert.match(alert.message, /lag_1 \(PSI 0.31\)/);

      const second = await runDriftCheck({ trigger: 'manual' });
      assert.equal(String(second.alert), String(first.alert), 'reuses the active alert instead of creating another');
      assert.equal(await Alert.countDocuments({ type: 'MODEL_DRIFT' }), 1);
      assert.equal(await DriftReport.countDocuments(), 2);
    });

    await t.test('OK drift status creates no alert; unreachable service records ERROR', async () => {
      stub.driftStatus = 'OK';
      const ok = await runDriftCheck();
      assert.equal(ok.status, 'OK');
      assert.equal(ok.alert, undefined);

      process.env.ML_SERVICE_URL = 'http://127.0.0.1:9';
      try {
        const err = await runDriftCheck();
        assert.equal(err.status, 'ERROR');
      } finally {
        process.env.ML_SERVICE_URL = stubUrl;
      }
    });

    await t.test('drift check is skipped when ML is not configured', async () => {
      delete process.env.ML_SERVICE_URL;
      try {
        assert.deepEqual(await runDriftCheck(), { skipped: true, reason: 'ML_SERVICE_URL is not set' });
      } finally {
        process.env.ML_SERVICE_URL = stubUrl;
      }
    });

    await t.test('GET /api/ml/health: admin sees model + latest drift; staff is denied', async () => {
      const app = express();
      app.use(express.json());
      app.use('/api/ml', mlRoutes);
      const req = supertest(app);
      const adminTok = jwt.sign({ id: admin._id }, process.env.JWT_SECRET);
      const staffTok = jwt.sign({ id: staff._id }, process.env.JWT_SECRET);

      const res = await req.get('/api/ml/health').set('Authorization', `Bearer ${adminTok}`);
      assert.equal(res.status, 200);
      assert.equal(res.body.reachable, true);
      assert.equal(res.body.model.version, 'gbm-test');
      assert.ok(res.body.latestDrift);

      const denied = await req.get('/api/ml/health').set('Authorization', `Bearer ${staffTok}`);
      assert.equal(denied.status, 403);
      const run = await req.post('/api/ml/drift/run').set('Authorization', `Bearer ${staffTok}`);
      assert.equal(run.status, 403);
    });
  } finally {
    delete process.env.ML_SERVICE_URL;
    delete process.env.ML_API_KEY;
    stubServer.close();
    await mongoose.disconnect();
    await mongod.stop();
  }
});
