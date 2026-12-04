# PLAN.md — Gap analysis vs. "Digital Catalyst – AI Engineer"

Status: **proposal only. None of these items are implemented yet.** The deploy work is separate and is described in `DEPLOY.md`.

## Where the project stands today (honest baseline)

Stock.IMS is a full-stack **MERN** app: React 18 + Vite frontend, and a Node/Express + MongoDB (Mongoose) backend with Socket.io. It has no Python code. The "AI/ML" parts are:

| Component | What it actually is | File |
|---|---|---|
| Demand forecast | SMA / WMA / exponential smoothing written in plain JS | `backend/services/forecastingService.js` |
| Forecast "accuracy" | MAPE on **one** held-out point, always computed with SMA (even when WMA/ES was chosen) | `forecastingService.js:203` |
| Forecast "confidence interval" | `margin = pred × MAPE × (1 − confidence)`. This is not statistical, and the band gets **narrower** as confidence goes up, which is backwards | `forecastingService.js:229` |
| Anomaly detection | z-score on stock movements against a 30-day baseline, plus frequency and pattern heuristics | `backend/services/anomalyDetectionService.js` |
| Replenishment agent | An LLM tool-calling loop (OpenAI-compatible: Groq/OpenAI/Ollama) over 6 read-only tools. The server clamps quantities, a manager approves every plan, and a rule-based fallback runs when the LLM is missing | `backend/services/replenishmentAgentService.js`, `docs/REPLENISHMENT_AGENT.md` |
| Agent eval | A scenario-based eval script | `backend/scripts/evalReplenishment.js` |
| LLM alert text | LLM-written descriptions for alerts | `backend/services/llmAlertService.js` |

**Bugs and issues found while reading and running the code (Phase 1):**
1. `authorize(['ADMIN','MANAGER'])` is passed an array, but `authorize(...roles)` expects separate arguments. As a result **every role, including ADMIN, gets 403** on `/api/inventory/dead-stock` and all four `/api/llm-alerts/*` write routes. Verified: an admin token got a 403 on dead-stock. Files: `backend/routes/inventoryRoutes.js:13`, `backend/routes/llmAlertRoutes.js:23,78,170,217`.
2. The test `replenishmentRoutes.test.js` › "Concurrent /run … 429" **hangs forever**. supertest builds requests lazily, so `run1Promise` is never sent before `run2` runs, and `run2` then blocks on the paused agent. `replenishment.test.js` passes. In the routes file, the first 3 subtests pass, then this one hangs and the remaining 7 never run.
3. `npm test` in backend and frontend is just `echo`. CI's "Run tests" step therefore always passes and never runs the real tests.
4. CI `frontend-tests.yml` points `cache-dependency-path` at `frontend/package-lock.json`, but that file doesn't exist because the lockfile is at the root (npm workspaces). `deploy.yml` targets Railway, not Render or Vercel.
5. A TomTom API key was hard-coded as a fallback in 4 frontend files and is in public git history (it was removed on `deploy-ready`, but the key still has to be rotated).
6. `backend/logs/*.log` and `backend/server.log` were committed. They contain local Windows paths.
7. `npm audit` reports 19 vulnerabilities in the backend (2 critical, 10 high).
8. The frontend bundle is a single 1.45 MB JS chunk (416 kB gzipped) with no code splitting.
9. `data/` holds about 25 overlapping, partly outdated markdown guides (Railway, Docker, "BUILD_COMPLETE"…), and the root README has screenshot placeholders.

---

## Proposed additions

Effort: S ≈ under 2 h · M ≈ half a day to 1 day · L ≈ 2 or more days.

### 1. Model quality: evaluation, baselines, error analysis

**1a. Python forecasting service with proper evaluation** · Must · L
- *What:* a small `ml/` FastAPI service (pandas, scikit-learn, and optionally a tiny PyTorch model) that trains a demand-forecast model (e.g. gradient boosting on lag/rolling/calendar features) from `Order` history. It exposes `POST /v1/forecast` and `GET /v1/model-info`. The Node backend calls it and falls back to the existing JS SMA when it is unavailable.
- *Why:* the role's core stack is Python / NumPy / pandas / scikit-learn / one DL framework, and "turning analytical models into production components". Right now the repo has no Python at all, which is the biggest gap for this interview.
- *Files:* new `ml/` (train.py, features.py, serve.py, requirements.txt, model card), `backend/services/forecastingService.js` (HTTP client and fallback), `render.yaml` (second service).

**1b. Rolling-origin backtest and baselines** · Must · M
- *What:* walk-forward evaluation over all history, not one point. Report MAE, RMSE, sMAPE and WAPE against naive, seasonal-naive, SMA, ES and the ML model. Save a `reports/eval.md` table and plots.
- *Why:* "evaluation metrics, baselines" is exactly what interviewers probe. Single-point MAPE is not a metric you can defend, and it is undefined at zero demand.
- *Files:* `ml/evaluate.py`, `reports/`, and a fix to `forecastingService.calculateAccuracy` so it scores the method that was actually chosen.

**1c. Fix the confidence interval** · Should · S
- *What:* use empirical residual quantiles (or `±z·σ_residual`) so the interval gets wider as confidence goes up.
- *Why:* a correctness bug that is easy to explain in an interview.
- *Files:* `backend/services/forecastingService.js`.

**1d. Error analysis notebook** · Should · M
- *What:* break errors down by category and demand class (smooth, intermittent, lumpy), look at the worst SKUs, and show how zero-demand periods break MAPE.
- *Why:* "learning from failed experiments" and structured problem solving.
- *Files:* `ml/notebooks/error_analysis.ipynb`.

**1e. Anomaly detector evaluation** · Nice · M
- *What:* inject synthetic anomalies into seeded data and measure precision and recall at each sensitivity level. Optionally compare against scikit-learn IsolationForest.
- *Files:* `ml/anomaly_eval.py`, `backend/services/anomalyDetectionService.js`.

### 2. Data pipeline and validation

**2a. Feature pipeline with schema checks** · Must · M
- *What:* one reproducible pipeline (Mongo → pandas → features parquet) with schema and range checks: non-negative quantities, known SKUs, no future dates, duplicate order IDs. It fails loudly and writes a data-quality report.
- *Why:* "feature pipelines, data reliability".
- *Files:* `ml/pipeline.py`, `ml/schemas.py` (pandera or plain pandas checks).

**2b. Harden CSV import** · Should · S
- *What:* `POST /api/import` currently accepts `wipeDatabase=true` by default. Add row-level validation, a dry-run mode and a rejected-rows report, and make wipe opt-in and admin-only.
- *Files:* `backend/routes/importRoutes.js`, `frontend/src/services/api.js`.

### 3. Clean REST API

**3a. API versioning and consistent error envelope** · Should · M
- *What:* mount routes under `/api/v1` (keeping `/api` as an alias), use one error shape `{error:{code,message,details}}`, and stop returning `error.message` from 500s to clients.
- *Files:* `backend/server.js`, `backend/routes/*.js`.

**3b. Request schemas** · Should · M
- *What:* express-validator exists (`middleware/validators.js`) but isn't used everywhere. Validate every body, query and param, including ObjectId checks and pagination caps.
- *Files:* `backend/middleware/validators.js`, `backend/routes/*.js`.

**3c. Fix the `authorize([...])` 403 bug** · Must · S (see issue 1 above)
- *Files:* `backend/routes/inventoryRoutes.js`, `backend/routes/llmAlertRoutes.js`, plus a regression test.

### 4. Tests

**4a. Wire up real tests and fix the hanging one** · Must · S
- *What:* `"test": "node --test tests/"` (with a glob that works on Windows) and fix the lazy-supertest race by calling `.then()` or `.end()` on run1.
- *Files:* `backend/package.json`, `backend/tests/replenishmentRoutes.test.js`.

**4b. Unit tests for forecasting and anomaly math** · Must · M
- *What:* known-answer tests for SMA, WMA, ES, the confidence interval and z-score thresholds, plus the zero-demand edge case.
- *Files:* `backend/tests/forecasting.test.js`, `backend/tests/anomaly.test.js`.

**4c. API tests for auth, RBAC and CRUD** · Should · M
- *What:* supertest plus mongodb-memory-server, following the existing replenishment test pattern. Covers login, a role matrix, products CRUD and the health endpoint. Add pytest for the `ml/` service.
- *Files:* `backend/tests/*.test.js`, `ml/tests/`.

**4d. Frontend smoke tests** · Nice · M
- *What:* Vitest and React Testing Library for Login, ProtectedRoute and the api.js error paths.
- *Files:* `frontend/`.

### 5. Logging, monitoring, drift

**5a. Structured request logs with request IDs and latency** · Should · S
- *What:* add a request-id middleware, log one JSON line per request (route, status, ms, user role) with winston, and never log tokens or bodies.
- *Files:* `backend/server.js`, `backend/services/logger.js`.

**5b. Model and data drift check** · Must · M
- *What:* a daily cron compares the last 30 days of demand per category against the training window (PSI or KS test) and tracks live forecast error (WAPE) once actuals arrive. When a threshold is crossed it raises an `Alert` of type `MODEL_DRIFT`, and `/api/v1/ml/health` returns the drift metrics.
- *Why:* "monitor performance and basic drift" is named explicitly in the role.
- *Files:* `ml/drift.py` or `backend/services/driftService.js`, `backend/models/Alert.js`, plus a dashboard card.

**5c. LLM agent observability** · Nice · S
- *What:* persist tokens, latency, tool-call count and fallback rate per run (partly logged today) and show them on the Replenishment page.
- *Files:* `backend/services/replenishmentAgentService.js`, `frontend/src/pages/Replenishment.jsx`.

### 6. Security

**6a. Secret hygiene** · Must · S
- *What:* rotate the leaked TomTom key and restrict it to the Vercel domain, add gitleaks to CI, and stop committing logs. The `.gitignore` part is done on `deploy-ready`.
- *Files:* `.github/workflows/`, `.gitignore`.

**6b. Global rate limit and body-size limit** · Should · S
- *What:* rate limiting exists only on auth and replenishment. Add a global limiter, `express.json({limit:'1mb'})`, and `express-mongo-sanitize` against NoSQL injection.
- *Files:* `backend/server.js`.

**6c. Dependency vulnerabilities** · Should · S/M
- *What:* `npm audit fix` and upgrades for the 19 findings, and make the CI audit step blocking for critical findings.
- *Files:* `backend/package.json`, root lockfile.

**6d. Token storage** · Nice · M
- *What:* move the JWT from sessionStorage to an httpOnly SameSite cookie, which needs CSRF handling, and shorten the 30-day expiry.
- *Files:* `backend/routes/authRoutes.js`, `frontend/src/context/AuthContext.jsx`.

### 7. Privacy and responsible AI

**7a. Model card and responsible-AI notes** · Must · S
- *What:* a `docs/MODEL_CARD.md` covering intended use, training data, metrics, known failure modes (cold-start SKUs, intermittent demand, promotions), human-in-the-loop approval and the LLM's limits (hallucination is mitigated by read-only tools and server-side clamping).
- *Why:* "responsible AI, documentation" is in the job description, and the agent already has strong safety design worth showing.

**7b. PII review** · Should · S
- *What:* list the PII stored (user names and emails, supplier contacts, shipment addresses) and confirm none of it goes to the LLM prompt. Redact emails and phone numbers in tool outputs. Document retention and the audit log.
- *Files:* `backend/services/replenishmentTools.js`, `docs/PRIVACY.md`.

### 8. Performance and latency

**8a. Fix N×M loops and add indexes** · Should · M
- *What:* `/api/analytics/reorder-suggestions` loops over every product × every order in JS. Replace it with one aggregation pipeline, add indexes on `Order {type,status,createdAt}` and `items.product`, and measure before and after with autocannon (p50/p95).
- *Files:* `backend/server.js`, `backend/models/Order.js`.

**8b. Frontend code-splitting** · Should · S
- *What:* `React.lazy` per route and a separate chunk for Leaflet, Chart.js and Recharts. The current 1.45 MB chunk would drop by a lot.
- *Files:* `frontend/src/App.jsx`, `frontend/vite.config.js`.

**8c. Forecast caching** · Nice · S
- *What:* cache forecasts per SKU per day. `REDIS_URL` is already read but unused.

### 9. Documentation

**9a. Rewrite the README and prune `data/`** · Must · S
- *What:* one README with the problem, an architecture diagram, ML approach and metrics table, a live demo link, screenshots and "how to run". Archive or delete the ~25 overlapping guides in `data/`.

**9b. OpenAPI spec and Swagger UI** · Should · M
- *What:* `openapi.yaml` served at `/api/docs`.
- *Files:* `backend/openapi.yaml`, `backend/server.js`.

### 10. CI

**10a. CI that actually tests** · Must · S
- *What:* run `npm test` (real tests), build the frontend, run pytest for `ml/`, use Node 22 to match the deploy, fix the `cache-dependency-path`, and delete or replace the Railway `deploy.yml`. Render and Vercel deploy from git.
- *Files:* `.github/workflows/*.yml`.

### 11. UI and demo polish

**11a. "Forecast explainer" panel** · Should · M
- *What:* on the product page, show actuals vs forecast with the interval band, the model used, the backtest error and the top drivers (feature importances).
- *Files:* `frontend/src/pages/Analytics.jsx`, `frontend/src/components/`.

**11b. Demo mode** · Nice · S
- *What:* a seeded demo with a one-click "login as manager" button and a banner that explains it is a demo.

---

## Ranked top 5 for a 20-minute interview

1. **Python forecasting service with rolling backtest against baselines (1a + 1b).** It closes the "no Python/ML" gap and gives you a metrics table to talk through (WAPE: naive vs ES vs GBM).
2. **Drift and performance monitoring (5b).** The JD names it explicitly, and it is demoable as an alert plus a health endpoint.
3. **Real tests and CI, including fixes for the hanging test and the RBAC 403 bug (4a + 4b + 3c + 10a).** Each one is a "debugging story": a lazy supertest request, and an array passed to a rest-parameter function.
4. **Model card, PII and responsible-AI notes for the LLM agent (7a + 7b).** The agent already has read-only tools, server-side clamping and human approval, so documenting that is cheap and impressive.
5. **README rewrite with architecture, metrics and a live Render/Vercel link (9a), plus fixing the confidence interval (1c).** First impressions, and a concrete "I found a math bug" story.
