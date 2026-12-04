import pytest

from inventory_ml.schema import to_wide, validate_sales
from inventory_ml.synth import generate_sales


TRAIN_WEEKS = 90
FUTURE_WEEKS = 12


@pytest.fixture(scope="session")
def full_sales():
    """Same catalog observed for TRAIN_WEEKS + FUTURE_WEEKS weeks."""
    return generate_sales(n_skus=12, n_weeks=TRAIN_WEEKS + FUTURE_WEEKS, seed=7)


@pytest.fixture(scope="session")
def small_sales(full_sales):
    """The part of history the test model is trained on."""
    cutoff = sorted(full_sales["week"].unique())[TRAIN_WEEKS]
    return full_sales[full_sales["week"] < cutoff].reset_index(drop=True)


@pytest.fixture(scope="session")
def small_wide(small_sales):
    clean, report = validate_sales(small_sales, now=small_sales["week"].max())
    return to_wide(clean, report)


@pytest.fixture(scope="session")
def artifact_path(tmp_path_factory, small_sales):
    """Train a small real artifact once per test session."""
    from inventory_ml.train import train

    d = tmp_path_factory.mktemp("model")
    csv = d / "sales.csv"
    small_sales[["sku", "week", "quantity"]].to_csv(csv, index=False)
    out = d / "model.joblib"
    train(data=str(csv), out=str(out), horizon=4, calib_origins=2)
    return out
