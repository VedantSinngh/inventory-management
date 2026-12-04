/**
 * Model-health endpoints for the dashboard.
 *
 * GET  /api/ml/health          ML service status, model info, latency and latest drift report
 * GET  /api/ml/drift/reports   drift-check history
 * POST /api/ml/drift/run       run a drift check now (ADMIN)
 */
import express from 'express';
import { protect, authorize } from '../middleware/auth.js';
import DriftReport from '../models/DriftReport.js';
import { runDriftCheck } from '../services/driftMonitorService.js';
import { isMlConfigured, mlClient } from '../services/mlClient.js';

const router = express.Router();

// Express 4 does not catch rejected promises from async handlers
const ah = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

router.get('/health', protect, authorize('ADMIN', 'MANAGER'), ah(async (req, res) => {
  const latestDrift = await DriftReport.findOne().sort({ createdAt: -1 }).lean();
  if (!isMlConfigured()) {
    return res.json({ configured: false, reachable: false, latestDrift });
  }
  try {
    const [health, info, metrics] = await Promise.all([
      mlClient.health(),
      mlClient.modelInfo(),
      mlClient.metrics()
    ]);
    res.json({
      configured: true,
      reachable: true,
      service: health,
      model: {
        version: info.version,
        trainedAt: info.trained_at,
        dataSource: info.data_source,
        nSkus: info.n_skus,
        nWeeks: info.n_weeks,
        horizon: info.horizon,
        referenceWapeH1: info.reference_wape_h1
      },
      metrics,
      latestDrift
    });
  } catch (err) {
    res.json({ configured: true, reachable: false, error: err.message, latestDrift });
  }
}));

router.get('/drift/reports', protect, authorize('ADMIN', 'MANAGER'), ah(async (req, res) => {
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 10, 1), 100);
  const reports = await DriftReport.find().sort({ createdAt: -1 }).limit(limit).lean();
  res.json(reports);
}));

router.post('/drift/run', protect, authorize('ADMIN'), ah(async (req, res) => {
  const result = await runDriftCheck({ trigger: 'manual', userId: req.user._id });
  if (result?.skipped) {
    return res.status(409).json({ message: 'Drift monitoring is not configured', reason: result.reason });
  }
  res.status(result.status === 'ERROR' ? 502 : 200).json(result);
}));

export default router;
