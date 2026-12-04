# Model card: Stock.IMS weekly demand forecaster (`gbm-1.0.0`)

## Overview
| | |
|---|---|
| Task | Forecast units sold per SKU for each of the next 1–4 weeks, with an 80% or 95% prediction interval |
| Model | One global `HistGradientBoostingRegressor` (scikit-learn 1.9.1), Poisson loss, recursive multi-step, rows weighted by series volume |
| Inputs | Weekly sales history of a SKU (`week`, `quantity`). Nothing else: no price, promotions, customer or user data |
| Output | Mean forecast plus interval per week, and the demand class. Series with fewer than 8 weeks of history fall back to exponential smoothing |
| Code | `ml/inventory_ml/` · served by `ml/inventory_ml/api.py` · called from `backend/services/forecastingService.js` |
| Owner | Project author (portfolio project) |

## Intended use
- **Decision support** for inventory planners: a forecast and its uncertainty alongside stock levels and reorder suggestions.
- **Not** for automatic purchasing. Every replenishment plan in this app needs explicit approval from a MANAGER or ADMIN (`docs/REPLENISHMENT_AGENT.md`), and the forecast feeds into that review.
- Not suitable for brand-new products with fewer than 8 weeks of sales. The service says so and falls back to exponential smoothing.

## Training data
- **Synthetic.** The repo has no real multi-year sales history (the seed scripts create a few orders), so the shipped model is trained on `inventory_ml.synth.generate_sales`: 60 SKUs × 156 weeks, seed 42. The data covers six demand patterns (smooth, seasonal, trend, erratic, intermittent, lumpy) plus random promotion spikes.
- **This is the single biggest limitation.** The metrics below show the pipeline works and how methods rank on *known* demand structures. They are **not** evidence of accuracy on real data.
- To retrain on real data: `node backend/scripts/exportWeeklySales.js > ml/data/weekly_sales.csv`, then `python -m inventory_ml.backtest --data …` and `python -m inventory_ml.train --data …`. The backtest should be read before the new model is deployed.

## Evaluation
Rolling-origin backtest with 13 origins every 4 weeks over the final 52 weeks, horizons 1–4. The model is re-fit at every origin on data before it. The full report is in `ml/reports/backtest.md`.

| Metric | GBM | SES (previous app default) |
|---|---|---|
| WAPE | 37.7% | 39.1% |
| Bias | +0.7% | +1.1% |
| WAPE, lumpy SKUs | 134.9% | 178.1% |
| WAPE, intermittent SKUs | 149.4% | 134.7% |
| WAPE, smooth SKUs | 21.1% | 21.0% |

- GBM − SES WAPE: **−1.3 pt (95% bootstrap CI −4.6 to +1.5)**. That is **not significant**. GBM beats SES on 37% of individual SKUs; its gain is concentrated in lumpy and erratic SKUs.
- Interval coverage (out-of-sample): 80% nominal → 78.6% empirical; 95% → 93.1%.
- Model selection used a separate development window (`ml/reports/experiments.md`). An earlier variant had been scored on the test period, so the test set is not perfectly pristine.

**Why WAPE?** MAPE is undefined when actual demand is 0, which is common for intermittent SKUs. WAPE (Σ|error| / Σ actual) is robust to that and weights errors by volume, which tracks inventory cost.

## Known failure modes
| Situation | What happens | Mitigation |
|---|---|---|
| Intermittent demand (many zero weeks) | Worse than SES (149% vs 135% WAPE) | Planned: route intermittent SKUs to SES or Croston based on demand class |
| Promotions or one-off events | Not modelled; spikes inflate the next weeks' forecasts | Planned: a promotion flag as a feature once the app stores promotions |
| New SKUs (< 8 weeks) | ML not used | Explicit `ses_fallback`, with a warning and no interval |
| Structural change (new market, lost customer) | Forecasts lag until history adapts | Drift monitor: level-shift check and live/backtest error ratio raise a `MODEL_DRIFT` alert |
| ML service down or asleep (free tier) | — | Backend falls back to exponential smoothing and records `fallbackReason` |
| Long horizons | Interval quantiles are per horizon, but the residuals come from only 13 origins | Re-estimated at every training |

## Monitoring
- **Daily drift check** (`DRIFT_CRON`, 03:00 UTC). The backend sends 52 weeks of weekly sales to `/v1/drift`, stores a `DriftReport`, and raises at most one `MODEL_DRIFT` alert per 24 hours.
  - **PSI** on scale-free features (`lag_1`, `roll_mean_4`, `zero_frac_13`) against the last 26 training weeks. 0.10 is moderate, 0.25 significant.
  - **Level shift:** the share of SKUs whose last-4-week mean moved ≥2× **and** |z| > 3 relative to their own noise. 10% is moderate, 25% significant.
  - **Performance:** live one-week WAPE / backtest WAPE > 1.5 means degraded (needs at least 30 points).
- Thresholds were fixed in advance and their behaviour measured by simulation (`ml/reports/drift_calibration.md`, 25 synthetic catalogs × 30 SKUs):

  | Scenario | `DRIFT` raised |
  |---|---|
  | stable (same process continues) | **0%** false alarms (0/25; 95% upper bound ≈ 12%) |
  | demand level ×0.5 / ×2 / ×3 | 100% / 100% / 100% |
  | demand becomes intermittent | 100% |

  `WARN` (moderate PSI) appeared in **72% of stable runs**, so it is noise at these thresholds and does **not** raise alerts; only `DRIFT` does. The tested changes are large and abrupt; detection of smaller or gradual changes (e.g. ×1.3 over months) has not been measured.
- **Service metrics:** `/v1/metrics` (latency p50/p95/p99, errors) and `X-Process-Time-Ms` on every response, shown in the app's Model health panel.

## Ethical considerations
- The model uses no personal data. Inputs are SKU codes, week dates and quantities only (see `docs/PRIVACY_AND_RESPONSIBLE_AI.md`).
- Over-forecasting ties up cash and creates waste. Under-forecasting causes stock-outs. Both costs fall on the business, not on individuals. A human approves every purchase.
- Presenting a forecast without its uncertainty invites over-trust. The UI shows the interval and the method used, including when it fell back.
