/**
 * Known-answer tests for the statistical forecasting service, plus regression
 * tests for bugs fixed on this branch:
 *  1. accuracy was MAPE on ONE held-out point and always computed with SMA;
 *  2. the "confidence interval" got NARROWER as confidence went up;
 *  3. POST /api/forecasts/generate passed productId as a string into an
 *     aggregation pipeline (no casting), so history was always empty, and a text
 *     note was saved into the numeric suggestedPrice field (CastError);
 *  4. WMA gave the OLDEST period the largest weight.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import svc from '../services/forecastingService.js';
import Product from '../models/Product.js';
import Order from '../models/Order.js';
import User from '../models/User.js';

const series = (qs) => qs.map((q, i) => ({ date: new Date(2026, i, 1), quantity: q }));

test('statistical methods: known answers', async (t) => {
  await t.test('SMA uses the last 3 periods', () => {
    assert.equal(svc.simpleMovingAverage(series([10, 20, 30, 40]), 1).predictedDemand, 30);
  });

  await t.test('WMA gives the most recent period the largest weight (regression)', () => {
    // window [20,30,40], weights oldest->newest [0.2,0.3,0.5]: 4 + 9 + 20 = 33
    assert.equal(svc.weightedMovingAverage(series([10, 20, 30, 40]), 1).predictedDemand, 33);
    // two-point window uses the last two weights [0.3,0.5]: (30*0.3 + 40*0.5) / 0.8 = 36.25
    assert.equal(svc.weightedMovingAverage(series([30, 40]), 1).predictedDemand, 36);
  });

  await t.test('ES (alpha 0.3) on a constant series returns the constant', () => {
    assert.equal(svc.exponentialSmoothing(series([50, 50, 50, 50]), 1).predictedDemand, 50);
  });

  await t.test('ES (alpha 0.3) known value', () => {
    // s0=10, s1=0.3*20+0.7*10=13, s2=0.3*30+0.7*13=18.1 → 18
    assert.equal(svc.exponentialSmoothing(series([10, 20, 30]), 1).predictedDemand, 18);
  });
});

test('calculateAccuracy: rolling one-step backtest', async (t) => {
  const data = series([10, 20, 30, 40, 50, 60]);

  await t.test('scores every origin from minTrain onward', () => {
    const acc = svc.calculateAccuracy(data, 'SIMPLE_MOVING_AVERAGE');
    // origins 3,4,5: SMA preds 20,30,40 vs actual 40,50,60 → errors 20 each
    assert.equal(acc.n, 3);
    assert.equal(acc.mae, 20);
    assert.ok(Math.abs(acc.wape - 60 / 150) < 1e-9);
    assert.equal(acc.residualStd, 20);
  });

  await t.test('scores the method that was asked for (was always SMA)', () => {
    const sma = svc.calculateAccuracy(data, 'SIMPLE_MOVING_AVERAGE');
    const es = svc.calculateAccuracy(data, 'EXPONENTIAL_SMOOTHING');
    assert.notEqual(sma.mae, es.mae);
  });

  await t.test('zero-demand periods do not produce Infinity/0 MAPE', () => {
    const acc = svc.calculateAccuracy(series([5, 0, 5, 0, 5, 0]), 'SIMPLE_MOVING_AVERAGE');
    assert.ok(Number.isFinite(acc.mape));
    assert.ok(Number.isFinite(acc.wape));
    const allZero = svc.calculateAccuracy(series([0, 0, 0, 0, 0]), 'SIMPLE_MOVING_AVERAGE');
    assert.equal(allZero.mape, null);
    assert.equal(allZero.wape, null);
  });

  await t.test('too little history → n=0 and null metrics', () => {
    const acc = svc.calculateAccuracy(series([1, 2, 3]), 'SIMPLE_MOVING_AVERAGE');
    assert.equal(acc.n, 0);
    assert.equal(acc.residualStd, null);
  });
});

test('calculateConfidenceInterval', async (t) => {
  const acc = { residualStd: 10 };

  await t.test('higher confidence gives a WIDER band (regression)', () => {
    const ci80 = svc.calculateConfidenceInterval(100, acc, 0.8);
    const ci95 = svc.calculateConfidenceInterval(100, acc, 0.95);
    assert.ok(ci95.upper - ci95.lower > ci80.upper - ci80.lower);
    assert.equal(ci95.lower, 80); // 100 - 1.96*10 = 80.4 → 80
    assert.equal(ci95.upper, 120);
  });

  await t.test('lower bound is clamped at zero', () => {
    assert.equal(svc.calculateConfidenceInterval(5, acc, 0.95).lower, 0);
  });

  await t.test('no residuals → explicit nulls, not a fake band', () => {
    const ci = svc.calculateConfidenceInterval(100, { residualStd: null }, 0.8);
    assert.equal(ci.lower, null);
    assert.equal(ci.upper, null);
  });

  await t.test('unsupported confidence level throws', () => {
    assert.throws(() => svc.calculateConfidenceInterval(100, acc, 0.42));
  });
});

test('generateForecast with a STRING productId (integration regression)', async (t) => {
  const mongod = await MongoMemoryServer.create({ instance: { launchTimeout: 30000 } });
  await mongoose.connect(mongod.getUri());
  try {
    const user = await User.create({ name: 'u', email: 'u@f.test', password: 'x'.repeat(10), role: 'ADMIN' });
    const product = await Product.create({ name: 'Widget', sku: 'W-1', category: 'Test', price: 10, stock: 5 });

    // One completed sales order per month for the last 6 months
    const now = new Date();
    for (let m = 6; m >= 1; m--) {
      const createdAt = new Date(now.getFullYear(), now.getMonth() - m, 15);
      const qty = 10 + m;
      await Order.create({
        type: 'SALES', status: 'COMPLETED', createdBy: user._id,
        items: [{ product: product._id, quantity: qty, priceAtTime: 10 }],
        totalAmount: qty * 10, createdAt
      });
    }

    await t.test('string id finds the history and saves a forecast', async () => {
      const doc = await svc.generateForecast(product._id.toString(), { method: 'EXPONENTIAL_SMOOTHING' });
      assert.equal(doc.historicalData.salesData.length, 6);
      assert.ok(doc.forecast.predictedDemand > 0);
      assert.equal(doc.forecast.metrics.backtestPoints, 3);
      assert.ok(doc.forecast.confidenceInterval.upper >= doc.forecast.predictedDemand);
    });

    await t.test('invalid id → 400 error', async () => {
      await assert.rejects(svc.generateForecast('not-an-id'), (e) => e.status === 400);
    });
  } finally {
    await mongoose.disconnect();
    await mongod.stop();
  }
});
