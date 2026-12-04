"""Drift monitoring.

Three signals, each answering a different question:

1. Feature drift (PSI) on scale-free, fast-moving features
   (lag_1, roll_mean_4, zero_frac_13): "does recent demand have a different SHAPE
   (spikiness, intermittency) than recent training data?"
   PSI = sum((a - e) * ln(a / e)) over shared bins; <0.10 stable, 0.10–0.25 moderate,
   >0.25 significant.

2. Level shift per SKU: "did demand LEVELS move?" For every SKU seen in training,
   compare the mean of its last 4 weeks with its own mean over the last 26 training
   weeks. A SKU counts as shifted only if it moved by ≥2x (up or down) AND the move is
   large relative to its own week-to-week noise (|z| > 3, z = Δmean / (sd / √4)); without
   the z-test, lumpy/intermittent SKUs "shift" by chance. Share of shifted SKUs:
   ≥10% moderate, ≥25% significant.

3. Performance: "is it hurting accuracy?" One-step WAPE over the most recent weeks
   (actuals now known) divided by the WAPE measured in the training-time backtest.
   Ratio > 1.5 → degraded (only judged with ≥ 30 points).

Design history (why not plain PSI on every feature): v1 ran PSI on all features with a
reference built from the full 3-year history. It reported DRIFT on the training data
itself (PSI 1.59 on log_scale). Two reasons: (a) levels legitimately move over years,
so the reference must be RECENT; (b) features that are nearly constant within a SKU
(log_scale, roll_std_13) have an effective sample size equal to the number of SKUs, so
one SKU crossing a bin edge moves all its rows. Level is therefore checked per SKU
instead. Thresholds were then checked by simulation (inventory_ml.drift_sim →
reports/drift_calibration.md).
"""
from __future__ import annotations

import numpy as np
import pandas as pd

from . import metrics
from .features import FEATURE_NAMES, MIN_HISTORY, features_at

PSI_FEATURES = ("lag_1", "roll_mean_4", "zero_frac_13")
PSI_MODERATE = 0.10
PSI_SIGNIFICANT = 0.25
LEVEL_RATIO = 2.0
LEVEL_Z = 3.0
LEVEL_SHARE_MODERATE = 0.10
LEVEL_SHARE_SIGNIFICANT = 0.25
LEVEL_RECENT_WEEKS = 4
PERF_DEGRADED_RATIO = 1.5
PERF_MIN_POINTS = 30
MIN_ROWS = 30
REFERENCE_WEEKS = 26


def bin_props(values: np.ndarray, edges: np.ndarray) -> np.ndarray:
    idx = np.searchsorted(edges, values, side="right")
    counts = np.bincount(idx, minlength=len(edges) + 1).astype(float)
    return counts / max(1.0, counts.sum())


def psi(expected: np.ndarray, actual: np.ndarray, eps: float = 1e-4) -> float:
    e = np.clip(np.asarray(expected, float), eps, None)
    a = np.clip(np.asarray(actual, float), eps, None)
    return float(np.sum((a - e) * np.log(a / e)))


def _status(value: float, moderate: float, significant: float) -> str:
    if value >= significant:
        return "significant"
    if value >= moderate:
        return "moderate"
    return "stable"


def build_reference(
    X: pd.DataFrame,
    weeks: pd.Series,
    wide: pd.DataFrame,
    reference_weeks: int = REFERENCE_WEEKS,
    n_bins: int | None = None,
) -> dict:
    """Reference distributions from the LAST `reference_weeks` of training data."""
    cutoff = pd.Timestamp(weeks.max()) - pd.Timedelta(weeks=reference_weeks - 1)
    Xr = X[(pd.to_datetime(weeks) >= cutoff).to_numpy()]
    if n_bins is None:
        n_bins = 10 if len(Xr) >= 500 else 5
    psi_ref = {}
    for f in PSI_FEATURES:
        col = Xr[f].dropna().to_numpy(dtype=float)
        edges = np.unique(np.quantile(col, np.linspace(0, 1, n_bins + 1)[1:-1]))
        psi_ref[f] = {"edges": edges.tolist(), "props": bin_props(col, edges).tolist()}
    window = wide.iloc[-reference_weeks:]
    means, sds = window.mean(skipna=True), window.std(skipna=True, ddof=1)
    return {
        "meta": {"rows": int(len(Xr)), "reference_weeks": reference_weeks, "bins": n_bins},
        "psi": psi_ref,
        "sku_levels": {str(k): {"mean": float(means[k]), "sd": float(sds[k]) if pd.notna(sds[k]) else 0.0}
                       for k in window.columns if pd.notna(means[k])},
    }


def _recent_feature_rows(wide: pd.DataFrame, recent_weeks: int) -> pd.DataFrame:
    rows = []
    for sku in wide.columns:
        s = wide[sku].dropna()
        vals, wk = s.to_numpy(float), s.index
        for t in range(max(MIN_HISTORY, vals.size - recent_weeks), vals.size):
            rows.append(features_at(vals[:t], wk[t])[0])
    return pd.DataFrame(rows, columns=FEATURE_NAMES)


def _level_shift(ref_levels: dict, wide: pd.DataFrame) -> dict:
    ratios, moved, new_skus = {}, [], []
    for sku in wide.columns:
        recent = wide[sku].dropna().iloc[-LEVEL_RECENT_WEEKS:]
        if str(sku) not in ref_levels:
            new_skus.append(str(sku))
            continue
        ref, sd = ref_levels[str(sku)]["mean"], ref_levels[str(sku)]["sd"]
        if recent.size < LEVEL_RECENT_WEEKS or ref <= 0:
            continue
        m = float(recent.mean())
        r = (m + 0.5) / (ref + 0.5)  # +0.5 smoothing for tiny volumes
        se = max(sd, 1.0) / np.sqrt(LEVEL_RECENT_WEEKS)
        z = (m - ref) / se
        ratios[str(sku)] = r
        if (r >= LEVEL_RATIO or r <= 1 / LEVEL_RATIO) and abs(z) > LEVEL_Z:
            moved.append(str(sku))
    share = len(moved) / len(ratios) if ratios else 0.0
    return {
        "skus_compared": len(ratios),
        "skus_shifted": len(moved),
        "share_shifted": round(share, 3),
        "median_ratio": round(float(np.median(list(ratios.values()))), 3) if ratios else None,
        "examples": sorted(moved, key=lambda s: -abs(np.log(ratios[s])))[:5],
        "new_skus": len(new_skus),
        "status": _status(share, LEVEL_SHARE_MODERATE, LEVEL_SHARE_SIGNIFICANT) if ratios else "insufficient_data",
    }


def _performance(artifact: dict, wide: pd.DataFrame, perf_weeks: int) -> dict:
    hists, next_weeks, actuals = [], [], []
    for sku in wide.columns:
        s = wide[sku].dropna()
        vals, wk = s.to_numpy(float), s.index
        for t in range(max(MIN_HISTORY, vals.size - perf_weeks), vals.size):
            hists.append(vals[:t])
            next_weeks.append(wk[t])
            actuals.append(vals[t])
    ref_wape = artifact.get("reference_wape_h1")
    out = {"n_points": len(actuals), "reference_wape": ref_wape}
    if len(actuals) < PERF_MIN_POINTS:
        out["status"] = "insufficient_data"
        return out
    preds = artifact["model"].predict_paths(hists, next_weeks, 1)[:, 0]
    live = metrics.wape(actuals, preds)
    ratio = (live / ref_wape) if (ref_wape and not np.isnan(live)) else None
    out.update({
        "live_wape": None if np.isnan(live) else round(live, 4),
        "ratio": None if ratio is None else round(ratio, 3),
        "status": "degraded" if (ratio is not None and ratio > PERF_DEGRADED_RATIO) else "ok",
    })
    return out


def drift_report(artifact: dict, wide: pd.DataFrame, recent_weeks: int = 8, perf_weeks: int = 4) -> dict:
    ref = artifact["drift_reference"]
    X = _recent_feature_rows(wide, recent_weeks)
    if len(X) < MIN_ROWS:
        return {
            "status": "INSUFFICIENT_DATA",
            "message": f"need >= {MIN_ROWS} recent (sku, week) rows with {MIN_HISTORY}+ weeks of history; got {len(X)}",
            "n_rows": int(len(X)),
            "n_skus": int(wide.shape[1]),
            "model_version": artifact.get("version"),
        }

    features = {}
    for f, r in ref["psi"].items():
        value = psi(np.asarray(r["props"]), bin_props(X[f].dropna().to_numpy(float), np.asarray(r["edges"], float)))
        features[f] = {"psi": round(value, 4), "status": _status(value, PSI_MODERATE, PSI_SIGNIFICANT)}

    level = _level_shift(ref["sku_levels"], wide)
    perf = _performance(artifact, wide, perf_weeks)

    statuses = {v["status"] for v in features.values()} | {level["status"]}
    if "significant" in statuses or perf.get("status") == "degraded":
        overall = "DRIFT"
    elif "moderate" in statuses:
        overall = "WARN"
    else:
        overall = "OK"

    return {
        "status": overall,
        "features": features,
        "level_shift": level,
        "performance": perf,
        "n_rows": int(len(X)),
        "n_skus": int(wide.shape[1]),
        "thresholds": {
            "psi_moderate": PSI_MODERATE, "psi_significant": PSI_SIGNIFICANT,
            "level_ratio": LEVEL_RATIO, "level_z": LEVEL_Z, "level_share_moderate": LEVEL_SHARE_MODERATE,
            "level_share_significant": LEVEL_SHARE_SIGNIFICANT,
            "perf_degraded_ratio": PERF_DEGRADED_RATIO, "perf_min_points": PERF_MIN_POINTS,
        },
        "model_version": artifact.get("version"),
    }
