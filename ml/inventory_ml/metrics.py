"""Forecast error metrics.

WAPE is the headline metric: it is robust to zero-demand weeks (where MAPE is
undefined) and weights errors by volume, which matches inventory cost better
than an unweighted average of percentages.
"""
from __future__ import annotations

import numpy as np


def _arr(x) -> np.ndarray:
    return np.asarray(x, dtype=float)


def mae(actual, pred) -> float:
    return float(np.mean(np.abs(_arr(actual) - _arr(pred))))


def rmse(actual, pred) -> float:
    return float(np.sqrt(np.mean((_arr(actual) - _arr(pred)) ** 2)))


def wape(actual, pred) -> float:
    a, p = _arr(actual), _arr(pred)
    denom = np.abs(a).sum()
    return float(np.abs(a - p).sum() / denom) if denom > 0 else float("nan")


def smape(actual, pred) -> float:
    """Symmetric MAPE in [0, 2]; a 0/0 term counts as a perfect forecast."""
    a, p = _arr(actual), _arr(pred)
    denom = np.abs(a) + np.abs(p)
    with np.errstate(divide="ignore", invalid="ignore"):
        terms = np.where(denom == 0, 0.0, 2 * np.abs(a - p) / denom)
    return float(terms.mean())


def bias(actual, pred) -> float:
    """(sum(pred) - sum(actual)) / sum(actual): positive = over-forecasting."""
    a, p = _arr(actual), _arr(pred)
    denom = a.sum()
    return float((p.sum() - denom) / denom) if denom > 0 else float("nan")


def coverage(actual, lower, upper) -> float:
    a = _arr(actual)
    return float(np.mean((a >= _arr(lower)) & (a <= _arr(upper))))


def summary(actual, pred) -> dict:
    return {
        "mae": mae(actual, pred),
        "rmse": rmse(actual, pred),
        "wape": wape(actual, pred),
        "smape": smape(actual, pred),
        "bias": bias(actual, pred),
        "n": int(np.asarray(actual).size),
    }
