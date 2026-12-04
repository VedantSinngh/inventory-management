"""Leakage-safe features for one-step-ahead weekly demand prediction.

`features_at(history, target_week)` only ever sees values strictly BEFORE the
target week; this is the single place features are computed for training,
backtesting, serving and drift monitoring, so all four agree by construction.

All demand-valued features are divided by a per-series `scale` (recent mean),
which lets one global model learn shapes shared across SKUs whose volumes
differ by orders of magnitude. The target is likewise y / scale.
"""
from __future__ import annotations

import math

import numpy as np
import pandas as pd

LAGS = (1, 2, 3, 4, 5, 6, 7, 8, 52)
MIN_HISTORY = 8  # weeks of history required before the ML model is used

FEATURE_NAMES = (
    [f"lag_{k}" for k in LAGS]
    + ["roll_mean_4", "roll_mean_13", "roll_std_13", "zero_frac_13", "weeks_since_sale",
       "log_scale", "woy_sin", "woy_cos", "history_len"]
)

# Subset monitored for drift (calendar features are excluded: they shift by design)
DRIFT_FEATURES = ("lag_1", "roll_mean_4", "roll_std_13", "zero_frac_13", "log_scale")


def series_scale(history: np.ndarray) -> float:
    """Recent mean demand (last 13 weeks), falling back to the full mean, then 1."""
    if history.size == 0:
        return 1.0
    recent = history[-13:]
    m = float(recent.mean())
    if m <= 0:
        m = float(history.mean())
    return m if m > 0 else 1.0


def features_at(history: np.ndarray, target_week: pd.Timestamp) -> tuple[list[float], float]:
    """Feature vector for predicting the value at `target_week` from `history` (all earlier weeks)."""
    h = np.asarray(history, dtype=float)
    n = h.size
    s = series_scale(h)
    feats: list[float] = []
    for k in LAGS:
        feats.append(h[-k] / s if n >= k else math.nan)

    last4, last13 = h[-4:], h[-13:]
    feats.append(float(last4.mean()) / s if n else math.nan)
    feats.append(float(last13.mean()) / s if n else math.nan)
    feats.append(float(last13.std()) / s if n >= 2 else math.nan)
    feats.append(float((last13 == 0).mean()) if n else math.nan)

    nz = np.flatnonzero(h > 0)
    feats.append(float(n - 1 - nz[-1]) if nz.size else float(n))

    feats.append(math.log1p(s))
    woy = int(pd.Timestamp(target_week).isocalendar().week)
    feats.append(math.sin(2 * math.pi * woy / 52.18))
    feats.append(math.cos(2 * math.pi * woy / 52.18))
    feats.append(min(n, 156) / 156)
    return feats, s


def build_training_frame(
    wide: pd.DataFrame, horizon: int = 4, min_history: int = MIN_HISTORY
) -> tuple[pd.DataFrame, np.ndarray, pd.DataFrame]:
    """Every (sku, week t) with >= min_history prior weeks becomes one training row.

    Returns
      X     features computed from weeks < t
      Y     (n, horizon) scaled targets for weeks t, t+1, ..., t+horizon-1 (NaN past the data end)
      meta  sku, week (= t), scale, plus `last_target_week` = week of the furthest target

    No look-ahead for a backtest origin T: train only on rows whose *target* weeks
    are all < T, i.e. filter on Y-column-specific target weeks. `target_week(h)` is
    meta.week + (h-1) weeks; the backtest masks each horizon column accordingly.
    """
    rows, targets, meta = [], [], []
    for sku in wide.columns:
        s = wide[sku].dropna()
        values = s.to_numpy(dtype=float)
        weeks = s.index
        n = values.size
        for t in range(min_history, n):
            f, scale = features_at(values[:t], weeks[t])
            rows.append(f)
            targets.append([values[t + h] / scale if t + h < n else np.nan for h in range(horizon)])
            meta.append((sku, weeks[t], scale, values[t]))
    X = pd.DataFrame(rows, columns=FEATURE_NAMES)
    Y = np.asarray(targets, dtype=float).reshape(len(rows), horizon)
    meta_df = pd.DataFrame(meta, columns=["sku", "week", "scale", "actual"])
    return X, Y, meta_df


def mask_targets_before(Y: np.ndarray, meta: pd.DataFrame, origin: pd.Timestamp) -> np.ndarray:
    """Copy of Y with every target whose week is >= origin set to NaN (prevents look-ahead)."""
    Y = Y.copy()
    weeks = meta["week"].to_numpy()
    for h in range(Y.shape[1]):
        target_week = weeks + np.timedelta64(7 * h, "D")
        Y[target_week >= np.datetime64(origin), h] = np.nan
    return Y
