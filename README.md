# Stock.IMS: inventory management with ML demand forecasting

A full-stack inventory and supply-chain app with role-based access: products, orders, warehouses, shipments, alerts and an LLM replenishment assistant. It also includes a **Python ML service** for weekly demand forecasts with prediction intervals and **daily drift monitoring**.

**Live demo:** not deployed yet. See [DEPLOY.md](DEPLOY.md) (Render + Vercel + MongoDB Atlas).

## Architecture
```
React + Vite (Vercel) ──HTTPS / WSS──▶ Node/Express + Socket.io (Render) ──▶ MongoDB Atlas
                                            │  weekly series {sku, week, qty}  (X-API-Key, 8 s timeout)
                                            ▼
                               Python FastAPI + scikit-learn (Render)
                               /v1/forecast · /v1/drift · /v1/metrics
```
- The backend calls the ML service for `ML_GRADIENT_BOOSTING` forecasts. If the service is down, it **falls back to exponential smoothing** and records why.
- A daily cron sends recent sales to `/v1/drift`, stores a `DriftReport`, and raises a `MODEL_DRIFT` alert when needed. The Analytics page shows model health.
- LLM replenishment agent: read-only tools, server-side validation, human approval, and PII redaction ([docs/REPLENISHMENT_AGENT.md](docs/REPLENISHMENT_AGENT.md)).

## ML results (synthetic data: the repo has no real sales history)
| Method | WAPE (rolling backtest, 13 origins, 1–4 weeks) |
|---|---|
| **GBM (ml/)** | **37.7%** |
| Exponential smoothing (previous app method) | 39.1% |
| SMA-3 / seasonal naive / naive | 40.4% / 47.4% / 48.9% |

- The GBM−SES gap is −1.3 pt (95% CI −4.6 to +1.5), which is **not significant**. GBM is better on lumpy SKUs and worse on intermittent ones.
- 80% intervals cover 78.6% of actuals out of sample.
- Drift monitor, measured by simulation: 0/25 false alarms and 100% detection of ×0.5, ×2 and ×3 level shifts.
- Measured latency on a laptop: 39 ms p50 for 1 series and 88 ms p50 for 20 series in one batch.
- Details: [ml/README.md](ml/README.md), including the experiment log (v1 lost to the baseline and why), [reports/backtest.md](ml/reports/backtest.md) and [docs/MODEL_CARD.md](docs/MODEL_CARD.md).

## Bugs found and fixed (with regression tests)
- Passing `authorize([...])` an array made every role, **including ADMIN, get 403** on dead-stock and LLM-alert routes.
- `POST /api/forecasts/generate` never worked. A string `productId` doesn't match ObjectIds inside an aggregation, and a text note was written into a numeric field (CastError).
- The forecast "confidence interval" got **narrower** as confidence went up. Accuracy was MAPE on a single point, always computed with SMA. WMA gave the oldest week the largest weight.
- One test hung forever because supertest requests are lazy, and `npm test` was just `echo`, so CI ran no tests.

## Run locally
```powershell
# 1. backend (needs MongoDB; copy backend/.env.example to backend/.env)
cd backend; npm install; node fix-passwords.js; npm run dev
# 2. ML service (optional): see ml/README.md
cd ml; python -m venv .venv; .venv\Scripts\pip install -r requirements.txt; .venv\Scripts\python -m inventory_ml.train; .venv\Scripts\uvicorn inventory_ml.api:app --port 8000
# 3. frontend
cd frontend; npm install; npm run dev
```
Set `ML_SERVICE_URL=http://localhost:8000` (and the same `ML_API_KEY` on both sides) to enable ML. The seed script creates demo users with **publicly known passwords**, so change them before sharing a deployment.

## Tests
| Part | Command | Count |
|---|---|---|
| Backend | `cd backend; npm test` | 62 (RBAC, forecasting math, ML integration via stub server, PII redaction, replenishment agent) |
| ML | `cd ml; python -m pytest` | 24 (metrics, no-look-ahead, schema, drift, API with a real trained model) |
| Frontend | `npm run build` in CI, plus a bundle check | — |

## Docs
[DEPLOY.md](DEPLOY.md) · [PLAN.md](PLAN.md) · [docs/MODEL_CARD.md](docs/MODEL_CARD.md) · [docs/PRIVACY_AND_RESPONSIBLE_AI.md](docs/PRIVACY_AND_RESPONSIBLE_AI.md) · [ml/README.md](ml/README.md). The `data/` folder holds older guides that may be out of date.

Roles: **STAFF** handle day-to-day stock and orders; **MANAGER** approves orders and replenishment plans and runs forecasts; **ADMIN** has full access, including users and drift checks.
