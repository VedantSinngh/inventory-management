import mongoose from 'mongoose';
import Order from '../models/Order.js';
import Forecast from '../models/Forecast.js';
import Product from '../models/Product.js';
import { mlClient, MlServiceError } from './mlClient.js';
import { getWeeklySeries, toMlPayload } from './salesSeriesService.js';

// Two-sided standard-normal quantiles for the supported confidence levels
const Z_SCORES = { 0.8: 1.2816, 0.9: 1.6449, 0.95: 1.96, 0.99: 2.5758 };

export const STATISTICAL_METHODS = ['SIMPLE_MOVING_AVERAGE', 'WEIGHTED_MOVING_AVERAGE', 'EXPONENTIAL_SMOOTHING'];

class ForecastingService {
  /**
   * Generate demand forecast for a product
   */
  async generateForecast(productId, options = {}) {
    const {
      method = 'SIMPLE_MOVING_AVERAGE',
      period = 'MONTHLY',
      historicalPeriodMonths = 12,
      forecastPeriodMonths = 6,
      confidence = 0.8
    } = options;

    // Aggregation pipelines do NOT cast types: a string productId never matches the
    // ObjectId stored in items.product, which made every API forecast report
    // "insufficient history". Cast (and validate) up front.
    if (!mongoose.isValidObjectId(productId)) {
      const err = new Error('Invalid productId');
      err.status = 400;
      throw err;
    }
    const productObjectId = new mongoose.Types.ObjectId(String(productId));

    if (method === 'ML_GRADIENT_BOOSTING') {
      return this.generateMlForecast(productObjectId, options);
    }

    try {
      // Get historical sales data
      const historicalData = await this.getHistoricalSalesData(productObjectId, historicalPeriodMonths);

      if (historicalData.length < 3) {
        const err = new Error('Insufficient historical data for forecasting (need at least 3 periods)');
        err.status = 422;
        throw err;
      }

      const forecast = this.predictWith(method, historicalData, forecastPeriodMonths);

      // Accuracy from a rolling one-step backtest of the SAME method that produced the forecast
      const accuracy = this.calculateAccuracy(historicalData, method);
      const confidenceInterval = this.calculateConfidenceInterval(forecast.predictedDemand, accuracy, confidence);

      // Analyze trends and seasonality
      const trend = this.calculateTrend(historicalData);
      const seasonalFactors = this.detectSeasonality(historicalData);

      // Generate recommendations
      const recommendations = this.generateRecommendations(forecast, historicalData);

      // Save forecast
      const forecastDoc = new Forecast({
        product: productObjectId,
        forecastDate: new Date(),
        period,
        method,
        historicalData: {
          periodStart: new Date(Date.now() - historicalPeriodMonths * 30 * 24 * 60 * 60 * 1000),
          periodEnd: new Date(),
          salesData: historicalData,
          averageDemand: historicalData.reduce((sum, d) => sum + d.quantity, 0) / historicalData.length,
          demandVariance: this.calculateVariance(historicalData.map(d => d.quantity)),
          trend
        },
        forecast: {
          predictedDemand: forecast.predictedDemand,
          confidenceInterval,
          accuracy: accuracy.mape ?? undefined,
          seasonalFactors,
          metrics: {
            mae: accuracy.mae,
            wape: accuracy.wape,
            mape: accuracy.mape,
            residualStd: accuracy.residualStd,
            backtestPoints: accuracy.n
          }
        },
        recommendations
      });

      await forecastDoc.save();

      return forecastDoc;
    } catch (error) {
      console.error('Forecast generation error:', error);
      throw error;
    }
  }

  /**
   * Weekly forecast from the Python ML service (ml/), with automatic fallback.
   *
   * If the service is not configured, unreachable (e.g. a sleeping free-tier
   * instance), times out or rejects the input, the same weekly history is forecast
   * with exponential smoothing and the reason is stored in forecast.fallbackReason,
   * so the caller always gets a forecast and can see which method produced it.
   */
  async generateMlForecast(productObjectId, options = {}) {
    const { horizonWeeks = 4, confidence = 0.8, historyWeeks = 156 } = options;
    const product = await Product.findById(productObjectId).select('sku name').lean();
    if (!product) {
      const err = new Error('Product not found');
      err.status = 404;
      throw err;
    }

    const [series] = await getWeeklySeries([productObjectId], historyWeeks);
    if (!series || series.history.length < 3) {
      const err = new Error('Insufficient weekly sales history for forecasting (need at least 3 weeks)');
      err.status = 422;
      throw err;
    }
    const weekly = series.history.map((p) => ({ date: new Date(`${p.week}T00:00:00Z`), quantity: p.quantity }));

    let predicted, ci, model, fallbackReason, usedMethod = 'ML_GRADIENT_BOOSTING';
    try {
      const resp = await mlClient.forecast(toMlPayload([series]), { horizon: horizonWeeks, level: confidence });
      const fc = resp.forecasts[0];
      if (fc.method !== 'gbm') {
        // Service itself fell back (too little history): record that honestly
        fallbackReason = fc.warning || `ML service used ${fc.method}`;
      }
      predicted = Math.round(fc.mean[0]);
      ci = {
        lower: fc.lower ? Math.round(fc.lower[0]) : null,
        upper: fc.upper ? Math.round(fc.upper[0]) : null,
        confidence
      };
      model = { name: fc.method, version: resp.model_version, horizon: fc.mean, lower: fc.lower || [], upper: fc.upper || [], weeks: fc.weeks };
    } catch (err) {
      if (!(err instanceof MlServiceError)) throw err;
      usedMethod = 'EXPONENTIAL_SMOOTHING';
      fallbackReason = `ML service unavailable (${err.message}); used exponential smoothing`;
      const es = this.exponentialSmoothing(weekly, horizonWeeks);
      const acc = this.calculateAccuracy(weekly, 'EXPONENTIAL_SMOOTHING');
      predicted = es.predictedDemand;
      ci = this.calculateConfidenceInterval(predicted, acc, confidence);
      model = { name: 'ses_fallback', horizon: Array(horizonWeeks).fill(predicted) };
    }

    const doc = new Forecast({
      product: productObjectId,
      forecastDate: new Date(),
      period: 'WEEKLY',
      method: usedMethod,
      historicalData: {
        periodStart: weekly[0].date,
        periodEnd: weekly[weekly.length - 1].date,
        salesData: weekly,
        averageDemand: weekly.reduce((s, d) => s + d.quantity, 0) / weekly.length,
        demandVariance: this.calculateVariance(weekly.map((d) => d.quantity)),
        trend: this.calculateTrend(weekly)
      },
      forecast: { predictedDemand: predicted, confidenceInterval: ci, model, fallbackReason },
      recommendations: this.generateRecommendations({ predictedDemand: predicted }, weekly)
    });
    await doc.save();
    return doc;
  }

  /**
   * Get historical sales data for a product
   */
  async getHistoricalSalesData(productId, months = 12) {
    try {
      const startDate = new Date();
      startDate.setMonth(startDate.getMonth() - months);

      const sales = await Order.aggregate([
        {
          $match: {
            type: 'SALES',
            status: 'COMPLETED',
            createdAt: { $gte: startDate }
          }
        },
        {
          $unwind: '$items'
        },
        {
          $match: {
            'items.product': productId
          }
        },
        {
          $group: {
            _id: {
              year: { $year: '$createdAt' },
              month: { $month: '$createdAt' }
            },
            totalQuantity: { $sum: '$items.quantity' },
            totalValue: { $sum: { $multiply: ['$items.quantity', '$items.priceAtTime'] } },
            orderCount: { $sum: 1 }
          }
        },
        {
          $sort: { '_id.year': 1, '_id.month': 1 }
        }
      ]);

      return sales.map(sale => ({
        date: new Date(sale._id.year, sale._id.month - 1),
        quantity: sale.totalQuantity,
        value: sale.totalValue,
        orders: sale.orderCount
      }));

    } catch (error) {
      console.error('Historical data retrieval error:', error);
      throw new Error('Failed to retrieve historical sales data');
    }
  }

  /**
   * Simple Moving Average forecasting
   */
  simpleMovingAverage(historicalData, periods) {
    const values = historicalData.map(d => d.quantity);
    const windowSize = Math.min(3, values.length); // Use last 3 periods
    const recentValues = values.slice(-windowSize);
    const average = recentValues.reduce((sum, val) => sum + val, 0) / recentValues.length;

    return {
      predictedDemand: Math.round(average),
      method: 'SMA',
      windowSize
    };
  }

  /**
   * Weighted Moving Average forecasting
   */
  weightedMovingAverage(historicalData, periods) {
    const values = historicalData.map(d => d.quantity);
    // Ordered oldest -> newest so the most recent period gets the largest weight.
    // (Was [0.5, 0.3, 0.2], which gave the OLDEST period 0.5 despite the intent.)
    const weights = [0.2, 0.3, 0.5];
    const windowSize = Math.min(weights.length, values.length);
    const recentValues = values.slice(-windowSize);

    let weightedSum = 0;
    let weightSum = 0;

    for (let i = 0; i < recentValues.length; i++) {
      const weight = weights[weights.length - recentValues.length + i];
      weightedSum += recentValues[i] * weight;
      weightSum += weight;
    }

    return {
      predictedDemand: Math.round(weightedSum / weightSum),
      method: 'WMA',
      weights: weights.slice(-recentValues.length)
    };
  }

  /**
   * Exponential Smoothing forecasting
   */
  exponentialSmoothing(historicalData, periods, alpha = 0.3) {
    const values = historicalData.map(d => d.quantity);

    // Calculate smoothed values
    let smoothed = [values[0]];
    for (let i = 1; i < values.length; i++) {
      smoothed.push(alpha * values[i] + (1 - alpha) * smoothed[i - 1]);
    }

    const predictedDemand = Math.round(smoothed[smoothed.length - 1]);

    return {
      predictedDemand,
      method: 'ES',
      alpha
    };
  }

  /**
   * Dispatch to a statistical method. Unknown methods fall back to SMA.
   */
  predictWith(method, historicalData, periods = 1) {
    switch (method) {
      case 'WEIGHTED_MOVING_AVERAGE':
        return this.weightedMovingAverage(historicalData, periods);
      case 'EXPONENTIAL_SMOOTHING':
        return this.exponentialSmoothing(historicalData, periods);
      case 'SIMPLE_MOVING_AVERAGE':
      default:
        return this.simpleMovingAverage(historicalData, periods);
    }
  }

  /**
   * Rolling-origin (walk-forward) one-step backtest of `method`.
   *
   * For every origin i >= minTrain, fit on data[0..i) and predict data[i].
   * Previously this scored a single held-out point and always used SMA, even
   * when the forecast came from WMA/ES; MAPE also silently returned 0 when the
   * actual was 0.
   *
   * Returns:
   *   mae          mean absolute error (units)
   *   wape         sum|e| / sum(actual): robust to zero-demand periods (null if all actuals are 0)
   *   mape         mean |e|/actual over NON-zero actuals, in % (null if none)
   *   residualStd  RMS of one-step residuals, used for the prediction interval
   *   n            number of backtest points
   *   accuracy     HIGH / MEDIUM / LOW label derived from WAPE
   */
  calculateAccuracy(historicalData, method = 'SIMPLE_MOVING_AVERAGE', minTrain = 3) {
    const values = historicalData.map(d => d.quantity);
    const errors = [];
    const actuals = [];

    for (let i = minTrain; i < values.length; i++) {
      const pred = this.predictWith(method, historicalData.slice(0, i), 1).predictedDemand;
      errors.push(values[i] - pred);
      actuals.push(values[i]);
    }

    const n = errors.length;
    if (n === 0) {
      return { n: 0, mae: null, wape: null, mape: null, residualStd: null, accuracy: 'LOW' };
    }

    const absErrors = errors.map(Math.abs);
    const sumAbs = absErrors.reduce((s, v) => s + v, 0);
    const sumActual = actuals.reduce((s, v) => s + v, 0);
    const nonZero = actuals.map((a, i) => [a, absErrors[i]]).filter(([a]) => a > 0);

    const mae = sumAbs / n;
    const wape = sumActual > 0 ? sumAbs / sumActual : null;
    const mape = nonZero.length > 0
      ? (nonZero.reduce((s, [a, e]) => s + e / a, 0) / nonZero.length) * 100
      : null;
    const residualStd = Math.sqrt(errors.reduce((s, e) => s + e * e, 0) / n);

    let accuracy = 'LOW';
    if (wape !== null && wape <= 0.2) accuracy = 'HIGH';
    else if (wape !== null && wape <= 0.5) accuracy = 'MEDIUM';

    return { n, mae, wape, mape, residualStd, accuracy };
  }

  /**
   * Prediction interval: pred ± z(confidence) · σ, with σ = RMS of the one-step
   * backtest residuals (normal approximation).
   *
   * The old formula was pred·MAPE·(1 − confidence), which made the band NARROWER as
   * confidence went UP (95% was tighter than 60%) and collapsed to zero width when
   * MAPE was 0. Here a higher confidence always gives a wider band.
   * Caveat: σ comes from 1-step-ahead errors, so multi-period horizons are understated.
   */
  calculateConfidenceInterval(predictedDemand, accuracy, confidence = 0.8) {
    const z = Z_SCORES[confidence];
    if (z === undefined) {
      throw new Error(`Unsupported confidence level ${confidence}; use one of ${Object.keys(Z_SCORES).join(', ')}`);
    }

    if (accuracy?.residualStd === null || accuracy?.residualStd === undefined) {
      // Not enough history to estimate uncertainty: be explicit rather than invent a band
      return { lower: null, upper: null, confidence, sigma: null };
    }

    const margin = z * accuracy.residualStd;
    return {
      lower: Math.max(0, Math.round(predictedDemand - margin)),
      upper: Math.round(predictedDemand + margin),
      confidence,
      sigma: accuracy.residualStd
    };
  }

  /**
   * Calculate trend direction
   */
  calculateTrend(historicalData) {
    if (historicalData.length < 2) return 0;

    const values = historicalData.map(d => d.quantity);
    const n = values.length;

    // Linear regression slope
    const sumX = (n * (n - 1)) / 2;
    const sumY = values.reduce((sum, val) => sum + val, 0);
    const sumXY = values.reduce((sum, val, index) => sum + (val * index), 0);
    const sumXX = (n * (n - 1) * (2 * n - 1)) / 6;

    const slope = (n * sumXY - sumX * sumY) / (n * sumXX - sumX * sumX);

    return slope; // Positive = increasing, negative = decreasing
  }

  /**
   * Detect seasonality (simplified)
   */
  detectSeasonality(historicalData) {
    if (historicalData.length < 12) return []; // Need at least a year

    const monthlyAverages = {};
    historicalData.forEach(data => {
      const month = data.date.getMonth();
      if (!monthlyAverages[month]) {
        monthlyAverages[month] = [];
      }
      monthlyAverages[month].push(data.quantity);
    });

    const seasonalFactors = [];
    for (let month = 0; month < 12; month++) {
      const values = monthlyAverages[month] || [];
      const average = values.length > 0 ? values.reduce((sum, val) => sum + val, 0) / values.length : 0;
      seasonalFactors.push(average);
    }

    return seasonalFactors;
  }

  /**
   * Generate recommendations based on forecast
   */
  generateRecommendations(forecast, historicalData) {
    const recommendations = [];

    const averageDemand = historicalData.reduce((sum, d) => sum + d.quantity, 0) / historicalData.length;
    const safetyStock = Math.round(forecast.predictedDemand * 0.2); // 20% safety stock
    const reorderPoint = Math.round(forecast.predictedDemand * 0.5); // Reorder at 50% of forecast

    recommendations.push({
      safetyStock,
      reorderPoint,
      reorderQuantity: Math.round(forecast.predictedDemand * 1.5) // Order 150% of forecast
    });

    // Price recommendations based on demand
    const trend = this.calculateTrend(historicalData);
    if (trend > 0) {
      recommendations[0].priceNote = 'Consider price increase due to rising demand';
    } else if (trend < 0) {
      recommendations[0].priceNote = 'Consider price decrease or promotions to boost demand';
    }

    return recommendations[0];
  }

  /**
   * Calculate variance
   */
  calculateVariance(values) {
    const mean = values.reduce((sum, val) => sum + val, 0) / values.length;
    const squaredDiffs = values.map(val => Math.pow(val - mean, 2));
    return squaredDiffs.reduce((sum, val) => sum + val, 0) / values.length;
  }

  /**
   * Update forecasts for all products (batch job)
   */
  async updateAllForecasts() {
    try {
      const products = await Product.find({ deletedAt: null });
      const results = [];

      for (const product of products) {
        try {
          const forecast = await this.generateForecast(product._id);
          results.push({
            product: product.name,
            success: true,
            forecastId: forecast._id
          });
        } catch (error) {
          results.push({
            product: product.name,
            success: false,
            error: error.message
          });
        }
      }

      return results;
    } catch (error) {
      console.error('Batch forecast update error:', error);
      throw new Error('Failed to update forecasts');
    }
  }
}

export default new ForecastingService();