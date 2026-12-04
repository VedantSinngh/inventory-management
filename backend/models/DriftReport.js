import mongoose from 'mongoose';

/**
 * One row per drift check (cron or manual). Keeps a history so model health can be
 * charted over time and so an alert can always be traced back to the evidence.
 */
const driftReportSchema = new mongoose.Schema({
  status: {
    type: String,
    enum: ['OK', 'WARN', 'DRIFT', 'INSUFFICIENT_DATA', 'ERROR'],
    required: true
  },
  trigger: { type: String, enum: ['cron', 'manual'], default: 'cron' },
  triggeredBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  modelVersion: String,
  nSkus: Number,
  report: mongoose.Schema.Types.Mixed, // raw response from the ML service
  error: String,
  alert: { type: mongoose.Schema.Types.ObjectId, ref: 'Alert' },
  durationMs: Number
}, { timestamps: true });

driftReportSchema.index({ createdAt: -1 });

export default mongoose.model('DriftReport', driftReportSchema);
