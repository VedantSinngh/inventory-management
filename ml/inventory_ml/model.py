"""Global gradient-boosting demand forecaster.

HistGradientBoostingRegressor(s) trained across all SKUs on scale-normalised
features (see features.py), Poisson loss because demand is a non-negative count.

Two multi-step strategies are supported:

  recursive  (default) one 1-step model; step h's prediction is appended to the
             history to build step h+1's features.
  direct     one model per horizon h, each trained to predict week t+h-1 from
             features available at t. No error feedback between steps.

Experiment log (reports/experiments.md, reports/backtest.md):
  * v1 = recursive + unweighted rows. It LOST to simple exponential smoothing on the
    test backtest (WAPE 47.9% vs 39.1%, +12.9% bias, worse at longer horizons).
  * Hypothesis A: recursion feeds smooth predictions back into features, so
    intermittent SKUs look smooth at later steps. Hypothesis B: unweighted rows let
    tiny, noisy SKUs dominate the loss, while WAPE is volume-weighted.
  * Variants compared on a DEVELOPMENT window that excludes the 52 test weeks:
    weighting rows by series scale (B) was the main fix (51.3% → 37.6%); switching
    to direct (A) mattered little once rows were weighted (38.0%).
  * Selection rule fixed in advance: lowest development WAPE → recursive, weighted.
    The recursive-vs-direct gap (0.4 pt) is within noise.

Hyperparameters are fixed a priori (not tuned on the test backtest).
"""
from __future__ import annotations

import numpy as np
import pandas as pd
from sklearn.ensemble import HistGradientBoostingRegressor

from .features import FEATURE_NAMES, features_at

DEFAULT_PARAMS = dict(
    loss="poisson",
    learning_rate=0.05,
    max_iter=300,
    max_leaf_nodes=31,
    min_samples_leaf=40,
    l2_regularization=1.0,
    random_state=0,
)


class GBMForecaster:
    name = "gbm"

    def __init__(self, horizon: int = 4, strategy: str = "recursive", weighting: str = "scale", **params):
        if strategy not in ("direct", "recursive"):
            raise ValueError("strategy must be 'direct' or 'recursive'")
        if weighting not in ("scale", "none"):
            raise ValueError("weighting must be 'scale' or 'none'")
        self.horizon = horizon
        self.strategy = strategy
        self.weighting = weighting
        self.params = {**DEFAULT_PARAMS, **params}
        self.models: dict[int, HistGradientBoostingRegressor] = {}

    # ---- training -------------------------------------------------------
    def fit(self, X: pd.DataFrame, Y: np.ndarray, scales: np.ndarray | None = None) -> "GBMForecaster":
        """X: features at time t. Y: (n, H) scaled targets for weeks t..t+H-1 (NaN where unknown)."""
        Y = np.asarray(Y, dtype=float)
        if Y.ndim == 1:
            Y = Y[:, None]
        steps = range(1, self.horizon + 1) if self.strategy == "direct" else [1]
        Xf = X[list(FEATURE_NAMES)]
        for h in steps:
            y = Y[:, h - 1]
            ok = ~np.isnan(y)
            w = np.asarray(scales, dtype=float)[ok] if (self.weighting == "scale" and scales is not None) else None
            m = HistGradientBoostingRegressor(**self.params)
            m.fit(Xf[ok], y[ok], sample_weight=w)
            self.models[h] = m
        return self

    # ---- inference --------------------------------------------------------
    def _predict_scaled(self, h: int, X: pd.DataFrame) -> np.ndarray:
        return np.clip(self.models[h].predict(X[list(FEATURE_NAMES)]), 0, None)

    def predict_paths(self, histories: list[np.ndarray], next_weeks: list[pd.Timestamp], horizon: int | None = None) -> np.ndarray:
        """Forecast `horizon` weeks for many series at once. Returns (n_series, horizon) in original units."""
        horizon = horizon or self.horizon
        if horizon > self.horizon:
            raise ValueError(f"model was trained for horizon <= {self.horizon}")
        n = len(histories)
        out = np.zeros((n, horizon))

        if self.strategy == "direct":
            feats, scales = zip(*(features_at(np.asarray(h, float), pd.Timestamp(w)) for h, w in zip(histories, next_weeks)))
            X = pd.DataFrame(list(feats), columns=FEATURE_NAMES)
            s = np.asarray(scales)
            for h in range(1, horizon + 1):
                out[:, h - 1] = self._predict_scaled(h, X) * s
            return out

        hists = [list(np.asarray(h, dtype=float)) for h in histories]
        for step in range(horizon):
            feats, scales = [], []
            for i, hist in enumerate(hists):
                f, sc = features_at(np.asarray(hist), pd.Timestamp(next_weeks[i]) + pd.Timedelta(weeks=step))
                feats.append(f)
                scales.append(sc)
            yhat = self._predict_scaled(1, pd.DataFrame(feats, columns=FEATURE_NAMES)) * np.asarray(scales)
            out[:, step] = yhat
            for i, v in enumerate(yhat):
                hists[i].append(float(v))
        return out

    def predict_path(self, history: np.ndarray, next_week: pd.Timestamp, horizon: int | None = None) -> np.ndarray:
        return self.predict_paths([history], [next_week], horizon)[0]
