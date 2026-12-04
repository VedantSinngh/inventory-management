"""Baseline forecasters. Each takes a 1-D history and a horizon, returns `horizon` predictions.

`sma3` and `ses` mirror the Node service's SIMPLE_MOVING_AVERAGE (window 3) and
EXPONENTIAL_SMOOTHING (alpha 0.3) so the ML model is compared against what the
app actually used, not just textbook baselines.
"""
from __future__ import annotations

import numpy as np


def naive(history: np.ndarray, horizon: int) -> np.ndarray:
    return np.full(horizon, float(history[-1]))


def seasonal_naive(history: np.ndarray, horizon: int, season: int = 52) -> np.ndarray:
    if history.size < season:
        return naive(history, horizon)
    return np.array([float(history[-season + (h % season)]) for h in range(horizon)])


def moving_average(history: np.ndarray, horizon: int, window: int = 3) -> np.ndarray:
    return np.full(horizon, float(history[-window:].mean()))


def ses(history: np.ndarray, horizon: int, alpha: float = 0.3) -> np.ndarray:
    level = float(history[0])
    for v in history[1:]:
        level = alpha * float(v) + (1 - alpha) * level
    return np.full(horizon, level)


BASELINES = {
    "naive": naive,
    "seasonal_naive": seasonal_naive,
    "sma3": lambda h, n: moving_average(h, n, window=3),
    "ses": ses,
}
