/**
 * Export weekly sales per SKU as CSV for (re)training the ML model on real data.
 *
 *   MONGO_URI=... node scripts/exportWeeklySales.js > ../ml/data/weekly_sales.csv
 *   cd ../ml && python -m inventory_ml.backtest --data data/weekly_sales.csv
 *            python -m inventory_ml.train    --data data/weekly_sales.csv
 *
 * Output columns: sku, week (Monday, YYYY-MM-DD), quantity. Only SKU codes, dates and
 * quantities are exported: no customer, user or supplier data.
 */
import 'dotenv/config';
import mongoose from 'mongoose';
import { getWeeklySeries } from '../services/salesSeriesService.js';

const weeks = Number(process.argv[2]) || 156;

if (!process.env.MONGO_URI) {
  console.error('MONGO_URI is required');
  process.exit(1);
}

await mongoose.connect(process.env.MONGO_URI);
try {
  const series = await getWeeklySeries(null, weeks);
  const csvEscape = (v) => (/[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
  process.stdout.write('sku,week,quantity\n');
  let rows = 0;
  for (const s of series) {
    for (const p of s.history) {
      process.stdout.write(`${csvEscape(s.sku)},${p.week},${p.quantity}\n`);
      rows += 1;
    }
  }
  console.error(`Exported ${rows} rows for ${series.length} SKUs (${weeks} weeks).`);
} finally {
  await mongoose.disconnect();
}
