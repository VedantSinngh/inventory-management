/**
 * Weekly sales series per product, built from completed SALES orders.
 *
 * This is the single data contract between MongoDB and the ML service:
 *   [{ sku, history: [{ week: 'YYYY-MM-DD' (Monday), quantity }] }]
 *
 * - Weeks start on Monday (UTC), matching ml/inventory_ml/schema.py.
 * - Only COMPLETE weeks are included: the current, in-progress week would look
 *   like a demand drop and bias both forecasts and drift checks.
 * - Weeks with no sales between a product's first sale and the last complete week
 *   are filled with 0 (no row in Mongo = no sales that week).
 */
import mongoose from 'mongoose';
import Order from '../models/Order.js';
import Product from '../models/Product.js';

const DAY_MS = 24 * 60 * 60 * 1000;

/** Monday 00:00 UTC of the week containing `date`. */
export const weekStartUTC = (date) => {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const dow = (d.getUTCDay() + 6) % 7; // Monday = 0
  return new Date(d.getTime() - dow * DAY_MS);
};

export const lastCompleteWeekStart = (now = new Date()) => new Date(weekStartUTC(now).getTime() - 7 * DAY_MS);

const isoDay = (d) => d.toISOString().slice(0, 10);

/**
 * @param {Array<string|ObjectId>|null} productIds  restrict to these products (null = all active)
 * @param {number} weeks  how many complete weeks of history to return
 * @param {Date} now
 */
export async function getWeeklySeries(productIds = null, weeks = 156, now = new Date()) {
  const lastWeek = lastCompleteWeekStart(now);
  const firstWeek = new Date(lastWeek.getTime() - (weeks - 1) * 7 * DAY_MS);
  const endExclusive = new Date(lastWeek.getTime() + 7 * DAY_MS);

  const productFilter = { deletedAt: null };
  if (productIds) {
    productFilter._id = { $in: productIds.map((id) => new mongoose.Types.ObjectId(String(id))) };
  }
  const products = await Product.find(productFilter).select('_id sku').lean();
  if (!products.length) return [];
  const skuById = new Map(products.map((p) => [String(p._id), p.sku]));

  const rows = await Order.aggregate([
    { $match: { type: 'SALES', status: 'COMPLETED', createdAt: { $gte: firstWeek, $lt: endExclusive } } },
    { $unwind: '$items' },
    { $match: { 'items.product': { $in: products.map((p) => p._id) } } },
    {
      $group: {
        _id: {
          product: '$items.product',
          week: { $dateTrunc: { date: '$createdAt', unit: 'week', startOfWeek: 'monday', timezone: 'UTC' } }
        },
        quantity: { $sum: '$items.quantity' }
      }
    }
  ]);

  const byProduct = new Map();
  for (const r of rows) {
    const key = String(r._id.product);
    if (!byProduct.has(key)) byProduct.set(key, new Map());
    byProduct.get(key).set(isoDay(new Date(r._id.week)), r.quantity);
  }

  const series = [];
  for (const [productId, weeksMap] of byProduct) {
    const sku = skuById.get(productId);
    if (!sku) continue;
    const firstSale = [...weeksMap.keys()].sort()[0];
    const history = [];
    for (let t = new Date(`${firstSale}T00:00:00Z`).getTime(); t <= lastWeek.getTime(); t += 7 * DAY_MS) {
      const key = isoDay(new Date(t));
      history.push({ week: key, quantity: Math.max(0, weeksMap.get(key) || 0) });
    }
    series.push({ sku, productId, history });
  }
  return series;
}

/** Strip internal fields before sending to the ML service (only sku/week/quantity leave the backend). */
export const toMlPayload = (series) => series.map(({ sku, history }) => ({ sku, history }));
