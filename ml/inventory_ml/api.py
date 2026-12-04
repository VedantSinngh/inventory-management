"""FastAPI service for demand forecasts and drift checks.

Endpoints
  GET  /health          liveness + whether a model is loaded (no auth; used by Render)
  GET  /v1/model-info   artifact metadata (version, data, metrics, features)
  GET  /v1/metrics      request counts and latency percentiles (in-process)
  POST /v1/forecast     weekly forecasts with prediction intervals
  POST /v1/drift        feature-drift (PSI) + live-error report

Auth: if ML_API_KEY is set, every /v1/* call must send it as `X-API-Key`.
The service holds no PII: requests contain only SKU codes, week dates and quantities.

Run locally:
    uvicorn inventory_ml.api:app --port 8000
"""
from __future__ import annotations

import hmac
import logging
import math
import os
import time
from collections import deque
from contextlib import asynccontextmanager
from datetime import date
from typing import Literal

import joblib
import numpy as np
import pandas as pd
from fastapi import Depends, FastAPI, Header, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field, field_validator

from . import __version__
from .backtest import classify_demand
from .baselines import ses
from .drift import drift_report
from .features import MIN_HISTORY, series_scale
from .schema import DataValidationError, to_wide, validate_sales

log = logging.getLogger("inventory_ml")
logging.basicConfig(level=os.getenv("LOG_LEVEL", "INFO").upper(), format="%(asctime)s %(levelname)s %(name)s %(message)s")

MAX_SERIES = 1000
MAX_POINTS = 520  # 10 years of weeks

STATE: dict = {"artifact": None, "load_error": None, "latencies": deque(maxlen=1000), "requests": 0, "errors": 0}


def load_artifact() -> None:
    path = os.getenv("MODEL_PATH", "artifacts/model.joblib")
    try:
        STATE["artifact"] = joblib.load(path)
        STATE["load_error"] = None
        log.info("Loaded model %s from %s", STATE["artifact"]["version"], path)
    except Exception as exc:  # service still starts so /health can report the problem
        STATE["artifact"] = None
        STATE["load_error"] = f"{type(exc).__name__}: {exc}"
        log.error("Could not load model from %s: %s", path, STATE["load_error"])


@asynccontextmanager
async def lifespan(_app: FastAPI):
    if not os.getenv("ML_API_KEY"):
        log.warning("ML_API_KEY is not set: /v1 endpoints are unauthenticated (fine locally, not in production)")
    load_artifact()
    yield


app = FastAPI(title="Stock.IMS demand-forecasting service", version=__version__, lifespan=lifespan)


@app.middleware("http")
async def timing(request: Request, call_next):
    start = time.perf_counter()
    try:
        response = await call_next(request)
    except Exception:
        STATE["errors"] += 1
        raise
    ms = (time.perf_counter() - start) * 1000
    response.headers["X-Process-Time-Ms"] = f"{ms:.1f}"
    if request.url.path.startswith("/v1/"):
        STATE["requests"] += 1
        STATE["latencies"].append(ms)
        if response.status_code >= 500:
            STATE["errors"] += 1
        log.info("%s %s %d %.1fms", request.method, request.url.path, response.status_code, ms)
    return response


def require_api_key(x_api_key: str | None = Header(default=None)) -> None:
    expected = os.getenv("ML_API_KEY")
    if not expected:
        return
    if not x_api_key or not hmac.compare_digest(x_api_key.encode(), expected.encode()):
        raise HTTPException(status_code=401, detail="invalid or missing X-API-Key")


def require_model() -> dict:
    if STATE["artifact"] is None:
        raise HTTPException(status_code=503, detail=f"model not loaded: {STATE['load_error']}")
    return STATE["artifact"]


# ---------------------------------------------------------------- schemas
class Point(BaseModel):
    week: date
    quantity: float = Field(ge=0)

    @field_validator("quantity")
    @classmethod
    def finite(cls, v: float) -> float:
        if not math.isfinite(v):
            raise ValueError("quantity must be finite")
        return v


class Series(BaseModel):
    sku: str = Field(min_length=1, max_length=64)
    history: list[Point] = Field(min_length=1, max_length=MAX_POINTS)


class ForecastRequest(BaseModel):
    series: list[Series] = Field(min_length=1, max_length=MAX_SERIES)
    horizon: int = Field(default=4, ge=1, le=12)
    level: Literal[0.8, 0.95] = 0.8


class DriftRequest(BaseModel):
    series: list[Series] = Field(min_length=1, max_length=MAX_SERIES)
    recent_weeks: int = Field(default=8, ge=2, le=52)


def _to_wide(series: list[Series]):
    df = pd.DataFrame(
        [{"sku": s.sku, "week": p.week, "quantity": p.quantity} for s in series for p in s.history]
    )
    try:
        clean, report = validate_sales(df)
    except DataValidationError as exc:
        raise HTTPException(status_code=422, detail=exc.issues)
    return to_wide(clean, report), report


# ---------------------------------------------------------------- routes
@app.get("/health")
def health():
    a = STATE["artifact"]
    return JSONResponse(
        status_code=200 if a else 503,
        content={"status": "ok" if a else "degraded", "model_loaded": a is not None,
                 "model_version": a["version"] if a else None, "error": STATE["load_error"]},
    )


@app.get("/v1/model-info", dependencies=[Depends(require_api_key)])
def model_info(artifact: dict = Depends(require_model)):
    return {k: v for k, v in artifact.items() if k not in ("model", "drift_reference")}


@app.get("/v1/metrics", dependencies=[Depends(require_api_key)])
def service_metrics():
    lat = np.asarray(STATE["latencies"], float)
    pct = (lambda q: round(float(np.percentile(lat, q)), 1)) if lat.size else (lambda q: None)
    return {"requests": STATE["requests"], "errors": STATE["errors"], "window": int(lat.size),
            "latency_ms": {"p50": pct(50), "p95": pct(95), "p99": pct(99)}}


@app.post("/v1/forecast", dependencies=[Depends(require_api_key)])
def forecast(req: ForecastRequest, artifact: dict = Depends(require_model)):
    model = artifact["model"]
    if req.horizon > artifact["horizon"]:
        raise HTTPException(status_code=422, detail=f"horizon must be <= {artifact['horizon']} for this model")

    wide, report = _to_wide(req.series)
    q = artifact["interval_quantiles"][str(req.level)]

    results, ml_idx, ml_hist, ml_next = [], [], [], []
    for sku in wide.columns:
        s = wide[sku].dropna()
        hist = s.to_numpy(float)
        next_week = s.index[-1] + pd.Timedelta(weeks=1)
        entry = {
            "sku": sku,
            "demand_class": classify_demand(hist),
            "history_weeks": int(hist.size),
            "weeks": [str((next_week + pd.Timedelta(weeks=h)).date()) for h in range(req.horizon)],
        }
        if hist.size < MIN_HISTORY:
            # Not enough history for the ML features: fall back to SES and say so
            entry.update(method="ses_fallback", mean=ses(hist, req.horizon).round(2).tolist(),
                         lower=None, upper=None,
                         warning=f"only {hist.size} weeks of history (< {MIN_HISTORY}); used exponential smoothing, no interval")
        else:
            entry.update(method="gbm")
            ml_idx.append(len(results))
            ml_hist.append(hist)
            ml_next.append(next_week)
        results.append(entry)

    if ml_idx:
        paths = model.predict_paths(ml_hist, ml_next, req.horizon)
        for row, idx in enumerate(ml_idx):
            scale = series_scale(ml_hist[row])
            mean = paths[row]
            lo = np.array([max(0.0, mean[h] + scale * q[str(h + 1)][0]) for h in range(req.horizon)])
            hi = np.array([mean[h] + scale * q[str(h + 1)][1] for h in range(req.horizon)])
            results[idx].update(mean=mean.round(2).tolist(), lower=lo.round(2).tolist(), upper=hi.round(2).tolist())

    return {"model_version": artifact["version"], "level": req.level, "horizon": req.horizon,
            "validation": report.as_dict(), "forecasts": results}


@app.post("/v1/drift", dependencies=[Depends(require_api_key)])
def drift(req: DriftRequest, artifact: dict = Depends(require_model)):
    wide, report = _to_wide(req.series)
    out = drift_report(artifact, wide, recent_weeks=req.recent_weeks)
    out["validation"] = report.as_dict()
    return out
