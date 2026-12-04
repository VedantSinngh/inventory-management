"""Synthetic weekly sales generator.

The project has no real multi-year sales history (the seed scripts create a
handful of orders), so models are developed and evaluated on synthetic data
with KNOWN structure. Every number in reports/ produced from this generator is
a result on synthetic data and must be described that way.

Each SKU gets one of six demand patterns so the evaluation covers the classic
Syntetos-Boylan demand classes (smooth / erratic / intermittent / lumpy):

  smooth        Poisson around a level with mild seasonality
  seasonal      strong yearly seasonality
  trend         clear upward or downward trend
  erratic       over-dispersed (gamma-Poisson) demand
  intermittent  many zero weeks, small regular sizes
  lumpy         many zero weeks, highly variable sizes

Promotions (random short spikes) are added to non-intermittent SKUs. The model
is NOT told about promotions, which is realistic: the app stores no promo data.

`level_shift_week` / `shift_factor` multiply demand from a given week onward;
used to create drifted data for testing the drift monitor.
"""
from __future__ import annotations

import numpy as np
import pandas as pd

PATTERNS = ("smooth", "seasonal", "trend", "erratic", "intermittent", "lumpy")


def generate_sales(
    n_skus: int = 60,
    n_weeks: int = 156,
    start: str = "2023-01-02",
    seed: int = 42,
    level_shift_week: int | None = None,
    shift_factor: float = 1.0,
) -> pd.DataFrame:
    """Return a long DataFrame with columns sku, week (Monday), quantity (int >= 0)."""
    rng = np.random.default_rng(seed)
    weeks = pd.date_range(start=start, periods=n_weeks, freq="W-MON")
    t = np.arange(n_weeks)
    frames = []

    for i in range(n_skus):
        pattern = PATTERNS[i % len(PATTERNS)]
        base = float(rng.lognormal(mean=3.0, sigma=0.7))  # median ~20 units/week
        phase = rng.uniform(0, 52)
        amp = rng.uniform(0.35, 0.6) if pattern == "seasonal" else rng.uniform(0.0, 0.15)
        slope = rng.uniform(-0.25, 0.5) if pattern == "trend" else rng.uniform(-0.05, 0.05)

        season = 1 + amp * np.sin(2 * np.pi * (t + phase) / 52)
        trend = np.clip(1 + slope * t / 52, 0.2, None)
        mu = base * season * trend

        if level_shift_week is not None:
            mu = np.where(t >= level_shift_week, mu * shift_factor, mu)

        if pattern in ("smooth", "seasonal", "trend"):
            qty = rng.poisson(mu)
        elif pattern == "erratic":
            lam = rng.gamma(shape=1.2, scale=mu / 1.2)
            qty = rng.poisson(lam)
        elif pattern == "intermittent":
            p = rng.uniform(0.2, 0.45)
            occurs = rng.random(n_weeks) < p
            size = 1 + rng.poisson(np.maximum(mu * 0.3, 0.5))
            qty = np.where(occurs, size, 0)
        else:  # lumpy
            p = rng.uniform(0.1, 0.3)
            occurs = rng.random(n_weeks) < p
            size = 1 + rng.poisson(rng.gamma(shape=0.6, scale=np.maximum(mu, 1) / 0.6))
            qty = np.where(occurs, size, 0)

        if pattern not in ("intermittent", "lumpy"):
            promo = rng.random(n_weeks) < 0.03
            qty = np.where(promo, np.round(qty * rng.uniform(1.5, 3.0, n_weeks)), qty)

        frames.append(
            pd.DataFrame(
                {
                    "sku": f"SKU-{i:03d}",
                    "pattern": pattern,
                    "week": weeks,
                    "quantity": np.asarray(qty, dtype=np.int64),
                }
            )
        )

    return pd.concat(frames, ignore_index=True)
