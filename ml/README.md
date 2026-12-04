# inventory-ml: demand forecasting and drift monitoring

A small Python service that the Node backend calls for weekly demand forecasts and model-health checks. It runs FastAPI with scikit-learn, uses pandas and NumPy for the data pipeline, and is tested with pytest.

```
Mongo orders ──(Node: salesSeriesService)──▶ weekly series {sku, week, quantity}
                                                   │
                       POST /v1/forecast ◀─────────┤  (on demand, 8 s timeout, falls back to SES)
                       POST /v1/drift    ◀─────────┘  (daily cron → DriftReport → MODEL_DRIFT alert)
                                │
     schema.validate_sales → features_at (no look-ahead) → GBM (Poisson loss) → mean + conformal interval
```

## Quick start

```powershell
cd ml
python -m venv .venv
.venv\Scripts\python -m pip install -r requirements-dev.txt
.venv\Scripts\python -m pytest                                  # 24 tests
.venv\Scripts\python -m inventory_ml.train                      # → artifacts/model.joblib (~45 s)
$env:ML_API_KEY = "dev-key"; .venv\Scripts\uvicorn inventory_ml.api:app --port 8000
```

Then point the backend at it with `ML_SERVICE_URL=http://localhost:8000` and `ML_API_KEY=dev-key`.

| Command | What it does |
|---|---|
| `python -m inventory_ml.backtest` | Rolling-origin backtest against baselines; writes `reports/backtest.md` and `.json` |
| `python -m inventory_ml.backtest --experiments` | Compares model variants on the **development window** only; writes `reports/experiments.md` |
| `python -m inventory_ml.drift_sim` | Measures the drift monitor's false-alarm and detection rates; writes `reports/drift_calibration.md` |
| `python -m inventory_ml.train --data <csv>` | Trains the production artifact (synthetic data, or a CSV with `sku,week,quantity`) |

To use real data, run `node backend/scripts/exportWeeklySales.js > ml/data/weekly_sales.csv`, then pass `--data data/weekly_sales.csv` to `backtest` and `train`.

## API

| Endpoint | Auth | Notes |
|---|---|---|
| `GET /health` | none | 503 if the model failed to load (Render health check) |
| `GET /v1/model-info` | `X-API-Key` | version, training data, backtest WAPE, interval quantiles |
| `GET /v1/metrics` | `X-API-Key` | request and error counts, latency p50/p95/p99 |
| `POST /v1/forecast` | `X-API-Key` | `{series:[{sku, history:[{week, quantity}]}], horizon≤4, level: 0.8 or 0.95}` |
| `POST /v1/drift` | `X-API-Key` | same `series` shape; returns PSI, level shift, performance and an overall `OK`/`WARN`/`DRIFT` status |

Input is validated twice: pydantic checks types and limits (≤1000 series, ≤520 weeks each, quantity ≥ 0 and finite), and `schema.validate_sales` checks dates, duplicate weeks and future weeks. Bad input returns a 422 that lists the problems. A series with fewer than 8 weeks of history is forecast with exponential smoothing, and the response labels it `ses_fallback` with a warning and no interval.

## Results

The data is **synthetic**: 60 SKUs × 156 weeks across six demand patterns. The repo has no real sales history. See [reports/backtest.md](reports/backtest.md).

| Method | WAPE (13 origins, h = 1–4) | Bias |
|---|---|---|
| **GBM (this service)** | **37.7%** | +0.7% |
| SES α=0.3 (the app's previous method) | 39.1% | +1.1% |
| SMA-3 | 40.4% | +0.4% |
| Seasonal naive | 47.4% | −7.9% |
| Naive | 48.9% | +7.4% |

- The GBM − SES difference is **−1.3 pt, with a 95% bootstrap CI over SKUs of −4.6 to +1.5 pt**. The gain is **not statistically significant**.
- GBM is clearly better on lumpy SKUs (135% vs 178% WAPE) and slightly better on erratic ones. It is **worse on intermittent SKUs** (149% vs 135%) and roughly tied on smooth ones.
- Out-of-sample 80% and 95% intervals cover 78.6% and 93.1% of actuals respectively.

### Experiment log (what failed and what was learned)
1. **v1 lost to SES:** WAPE 47.9% vs 39.1%, with +12.9% bias that got worse with horizon. I evaluated it on the test period before I had a separate development window, so the test set is not perfectly pristine, and I say so in the report.
2. Hypotheses: (A) the recursive forecast feeds smooth predictions back into its own features, and (B) unweighted rows let tiny, noisy SKUs dominate the loss.
3. I compared four variants on a development window that **excludes the test weeks** ([reports/experiments.md](reports/experiments.md)). **B was the main cause:** weighting rows by volume took WAPE from 51.3% to 37.6%. A barely mattered once rows were weighted (direct 38.0% vs recursive 37.6%).
4. The selection rule was fixed in advance (lowest development WAPE), which chose recursive with volume weighting. I then ran the test backtest once.
5. **Drift monitor v1 flagged the training data itself as drifted.** The reference covered three years (levels move over years), and per-SKU-constant features had an effective sample size equal to the number of SKUs. Fixes: a recent reference window, PSI only on scale-free features, and a per-SKU level check that accounts for noise. Then I measured the monitor by simulation instead of trusting textbook thresholds ([reports/drift_calibration.md](reports/drift_calibration.md)): **0/25 false DRIFT alarms, 100% detection** of ×0.5, ×2 and ×3 level shifts and of demand turning intermittent. WARN fired on 72% of stable runs, so it is informational only and never alerts.

## Design notes
- **One global model across SKUs, trained on scale-normalised features.** A SKU with 3 sales a week and one with 3,000 share demand shapes. Each series is divided by its recent mean, and the target is too.
- **Poisson loss:** demand is a non-negative count.
- **No look-ahead.** `features_at(history, week)` only sees earlier weeks, and the backtest masks every target on or after the origin. `test_backtest_has_no_lookahead` changes the future data and asserts that predictions don't move.
- **Intervals:** split-conformal-style residual quantiles per horizon, in scaled units. Coverage is measured on origins that weren't used for calibration.
- **The artifact is trained during the Render build.** No binary goes into git, and pickle compatibility with the installed library versions is guaranteed.
- **Latency:** forecasts are batched (one model call per horizon step for all series), and every response carries an `X-Process-Time-Ms` header.
