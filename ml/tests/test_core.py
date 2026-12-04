import math

import numpy as np
import pandas as pd
import pytest

from inventory_ml import metrics
from inventory_ml.backtest import classify_demand, rolling_backtest
from inventory_ml.baselines import moving_average, naive, seasonal_naive, ses
from inventory_ml.features import (FEATURE_NAMES, LAGS, build_training_frame, features_at,
                                   mask_targets_before, series_scale)
from inventory_ml.schema import DataValidationError, to_wide, validate_sales


# ---------------------------------------------------------------- metrics
def test_metrics_known_values():
    a, p = [10, 0, 30], [8, 2, 33]
    assert metrics.mae(a, p) == pytest.approx(7 / 3)
    assert metrics.wape(a, p) == pytest.approx(7 / 40)
    assert metrics.bias(a, p) == pytest.approx((43 - 40) / 40)
    assert metrics.rmse(a, p) == pytest.approx(math.sqrt((4 + 4 + 9) / 3))


def test_wape_and_smape_handle_zero_demand():
    assert math.isnan(metrics.wape([0, 0], [1, 2]))
    assert metrics.smape([0, 0], [0, 0]) == 0.0  # 0/0 counts as perfect


def test_coverage():
    assert metrics.coverage([1, 5, 9], [0, 0, 0], [2, 6, 8]) == pytest.approx(2 / 3)


# ---------------------------------------------------------------- baselines
def test_baselines():
    h = np.arange(1, 61, dtype=float)
    assert naive(h, 2).tolist() == [60, 60]
    assert moving_average(h, 1, window=3)[0] == 59
    assert seasonal_naive(h, 2).tolist() == [h[-52], h[-51]]
    assert ses(np.array([10.0, 20.0, 30.0]), 1)[0] == pytest.approx(18.1)  # mirrors the Node ES test


# ---------------------------------------------------------------- features
def test_features_only_use_the_past():
    hist = np.array([5, 0, 7, 3, 9, 4, 6, 8, 2, 10], dtype=float)
    f1, s1 = features_at(hist, pd.Timestamp("2024-03-04"))
    f2, s2 = features_at(hist.copy(), pd.Timestamp("2024-03-04"))
    assert f1 == f2 and s1 == s2
    assert len(f1) == len(FEATURE_NAMES)
    assert f1[0] == pytest.approx(hist[-1] / s1)          # lag_1
    assert math.isnan(f1[LAGS.index(52)])                  # lag_52 unavailable with 10 weeks


def test_scale_fallbacks():
    assert series_scale(np.array([])) == 1.0
    assert series_scale(np.zeros(20)) == 1.0
    assert series_scale(np.array([4.0] + [0.0] * 13)) == pytest.approx(4 / 14)


def test_training_frame_targets_align(small_wide):
    X, Y, meta = build_training_frame(small_wide, horizon=3)
    row = meta.iloc[0]
    s = small_wide[row["sku"]].dropna()
    t = s.index.get_loc(row["week"])
    assert Y[0, 0] * row["scale"] == pytest.approx(s.iloc[t])
    assert Y[0, 2] * row["scale"] == pytest.approx(s.iloc[t + 2])


def test_mask_targets_before_blocks_lookahead(small_wide):
    X, Y, meta = build_training_frame(small_wide, horizon=4)
    origin = small_wide.index[50]
    Ym = mask_targets_before(Y, meta, origin)
    weeks = meta["week"].to_numpy()
    for h in range(4):
        visible = ~np.isnan(Ym[:, h])
        assert (weeks[visible] + np.timedelta64(7 * h, "D") < np.datetime64(origin)).all()


def test_backtest_has_no_lookahead(small_wide):
    """Changing data AFTER the origin must not change forecasts made AT the origin."""
    origin_idx = len(small_wide) - 4
    base = rolling_backtest(small_wide, n_origins=1, step=4, horizon=4)
    tampered = small_wide.copy()
    tampered.iloc[origin_idx:] = tampered.iloc[origin_idx:] * 10 + 500
    after = rolling_backtest(tampered, n_origins=1, step=4, horizon=4)
    key = ["sku", "method", "h"]
    merged = base.merge(after, on=key, suffixes=("", "_t"))
    assert np.allclose(merged["pred"], merged["pred_t"])
    assert not np.allclose(merged["actual"], merged["actual_t"])  # sanity: the future really changed


def test_backtest_reports_all_methods(small_wide):
    res = rolling_backtest(small_wide, n_origins=2, step=4, horizon=2)
    assert set(res["method"]) == {"gbm", "naive", "seasonal_naive", "sma3", "ses"}
    assert (res["pred"] >= 0).all()


def test_classify_demand():
    assert classify_demand(np.full(30, 10.0)) == "smooth"
    assert classify_demand(np.array([0, 0, 5, 0, 0, 5, 0, 0, 5, 0] * 3, dtype=float)) == "intermittent"
    assert classify_demand(np.zeros(10)) == "insufficient"


# ---------------------------------------------------------------- schema
def _df(rows):
    return pd.DataFrame(rows, columns=["sku", "week", "quantity"])


def test_schema_rejects_bad_rows():
    with pytest.raises(DataValidationError, match="negative"):
        validate_sales(_df([["A", "2024-01-01", -1]]))
    with pytest.raises(DataValidationError, match="non-numeric"):
        validate_sales(_df([["A", "2024-01-01", "ten"]]))
    with pytest.raises(DataValidationError, match="duplicate"):
        validate_sales(_df([["A", "2024-01-01", 1], ["A", "2024-01-03", 2]]))  # same ISO week
    with pytest.raises(DataValidationError, match="future"):
        validate_sales(_df([["A", "2099-01-05", 1]]))
    with pytest.raises(DataValidationError, match="missing required"):
        validate_sales(pd.DataFrame({"sku": ["A"]}))


def test_schema_fills_gaps_with_zero_but_not_before_launch():
    clean, report = validate_sales(_df([["A", "2024-01-01", 3], ["A", "2024-01-22", 4], ["B", "2024-01-15", 1]]))
    wide = to_wide(clean, report)
    assert wide["A"].tolist() == [3, 0, 0, 4]
    assert math.isnan(wide["B"].iloc[0])  # B did not exist yet: not a zero-sales week
    # A: 2 gap weeks; B: launched 01-15, missing 01-22 → 1 more
    assert report.filled_zero_weeks == 3
