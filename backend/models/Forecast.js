import mongoose from 'mongoose';

const forecastSchema = new mongoose.Schema({
  product: { type: mongoose.Schema.Types.ObjectId, ref: 'Product', required: true },
  forecastDate: { type: Date, required: true },
  period: {
    type: String,
    enum: ['DAILY', 'WEEKLY', 'MONTHLY', 'QUARTERLY'],
    default: 'MONTHLY'
  },
  method: {
    type: String,
    enum: ['SIMPLE_MOVING_AVERAGE', 'WEIGHTED_MOVING_AVERAGE', 'EXPONENTIAL_SMOOTHING', 'LINEAR_REGRESSION', 'SEASONAL_ARIMA', 'ML_GRADIENT_BOOSTING'],
    default: 'SIMPLE_MOVING_AVERAGE'
  },
  historicalData: {
    periodStart: Date,
    periodEnd: Date,
    salesData: [{
      date: Date,
      quantity: Number,
      value: Number
    }],
    averageDemand: Number,
    demandVariance: Number,
    trend: Number // positive for increasing, negative for decreasing
  },
  forecast: {
    predictedDemand: { type: Number, required: true },
    confidenceInterval: {
      lower: Number,
      upper: Number,
      confidence: { type: Number, min: 0, max: 1, default: 0.8 },
      sigma: Number // residual std used for the interval
    },
    accuracy: Number, // MAPE % over non-zero actuals (kept for backward compatibility)
    // Rolling one-step backtest metrics of the method that produced this forecast
    metrics: {
      mae: Number,
      wape: Number,
      mape: Number,
      residualStd: Number,
      backtestPoints: Number
    },
    // Set when the forecast came from the Python ML service
    model: {
      name: String,
      version: String,
      horizon: [Number], // per-step predictions (mean)
      lower: [Number],
      upper: [Number],
      weeks: [String]
    },
    // Set when the ML service was requested but a statistical method was used instead
    fallbackReason: String,
    seasonalFactors: [Number] // For seasonal forecasting
  },
  factors: {
    external: [{
      name: String, // e.g., 'holiday', 'promotion', 'weather'
      impact: Number, // percentage impact on demand
      description: String
    }],
    internal: [{
      name: String, // e.g., 'price_change', 'new_product_launch'
      impact: Number,
      description: String
    }]
  },
  recommendations: {
    safetyStock: Number,
    reorderPoint: Number,
    reorderQuantity: Number,
    suggestedPrice: Number,
    priceNote: String // qualitative pricing hint (was wrongly written into suggestedPrice)
  },
  status: {
    type: String,
    enum: ['GENERATED', 'REVIEWED', 'APPROVED', 'IMPLEMENTED'],
    default: 'GENERATED'
  },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  reviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  reviewedAt: Date
}, {
  timestamps: true
});

// Indexes
forecastSchema.index({ product: 1, forecastDate: 1 });
forecastSchema.index({ period: 1 });
forecastSchema.index({ status: 1 });
forecastSchema.index({ createdAt: -1 });

const Forecast = mongoose.model('Forecast', forecastSchema);
export default Forecast;