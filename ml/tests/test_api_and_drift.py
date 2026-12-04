import joblib
import numpy as np
import pytest
from fastapi.testclient import TestClient

from inventory_ml.drift import drift_report, psi
from inventory_ml.schema import to_wide, validate_sales
from inventory_ml.synth import generate_sales

KEY = "test-key-123"


@pytest.fixture()
def client(artifact_path, monkeypatch):
    monkeypatch.setenv("MODEL_PATH", str(artifact_path))
    monkeypatch.setenv("ML_API_KEY", KEY)
    from inventory_ml.api import app

    with TestClient(app) as c:
        yield c


def _series(sales, skus=None, weeks=None):
    out = []
    for sku, d in sales.groupby("sku"):
        if skus and sku not in skus:
            continue
        d = d.tail(weeks) if weeks else d
        out.append({"sku": sku, "history": [{"week": str(w.date()), "quantity": float(q)} for w, q in zip(d["week"], d["quantity"])]})
    return out


# ---------------------------------------------------------------- drift unit tests
def test_psi_properties():
    p = np.array([0.25, 0.25, 0.25, 0.25])
    assert psi(p, p) == pytest.approx(0.0)
    assert psi(p, np.array([0.7, 0.1, 0.1, 0.1])) > 0.25


def _wide(sales):
    clean, rep = validate_sales(sales, now=sales["week"].max())
    return to_wide(clean, rep)


def test_drift_stable_when_same_catalog_continues(artifact_path, full_sales):
    """Model trained on weeks 0-89; 12 more weeks of the SAME process arrive → no significant drift."""
    art = joblib.load(artifact_path)
    rep = drift_report(art, _wide(full_sales))
    assert rep["status"] in ("OK", "WARN"), rep
    assert all(v["status"] != "significant" for v in rep["features"].values()), rep["features"]
    assert rep["level_shift"]["status"] == "stable", rep["level_shift"]
    assert rep["performance"]["status"] == "ok"


def test_drift_detects_level_shift(artifact_path):
    """Same catalog, but demand jumps 6x at week 94 → DRIFT on the level feature."""
    art = joblib.load(artifact_path)
    shifted = generate_sales(n_skus=12, n_weeks=102, seed=7, level_shift_week=94, shift_factor=6.0)
    rep = drift_report(art, _wide(shifted))
    assert rep["status"] == "DRIFT", rep
    assert rep["level_shift"]["status"] == "significant"
    assert rep["level_shift"]["median_ratio"] > 2


def test_drift_insufficient_data(artifact_path):
    art = joblib.load(artifact_path)
    tiny = generate_sales(n_skus=2, n_weeks=10, seed=1)
    assert drift_report(art, _wide(tiny))["status"] == "INSUFFICIENT_DATA"


# ---------------------------------------------------------------- API
def test_health_is_open(client):
    r = client.get("/health")
    assert r.status_code == 200 and r.json()["model_loaded"] is True


def test_auth_required(client):
    assert client.get("/v1/model-info").status_code == 401
    assert client.get("/v1/model-info", headers={"X-API-Key": "wrong"}).status_code == 401
    r = client.get("/v1/model-info", headers={"X-API-Key": KEY})
    assert r.status_code == 200
    body = r.json()
    assert "model" not in body and "drift_reference" not in body  # no internals leak
    assert body["horizon"] == 4


def test_forecast_shapes_and_intervals(client, small_sales):
    req = {"series": _series(small_sales, skus={"SKU-000", "SKU-001"}), "horizon": 3, "level": 0.8}
    r = client.post("/v1/forecast", json=req, headers={"X-API-Key": KEY})
    assert r.status_code == 200, r.text
    assert "X-Process-Time-Ms" in r.headers
    fc = r.json()["forecasts"]
    assert len(fc) == 2
    for f in fc:
        assert f["method"] == "gbm"
        assert len(f["mean"]) == len(f["lower"]) == len(f["upper"]) == 3
        assert all(lo <= m <= hi for lo, m, hi in zip(f["lower"], f["mean"], f["upper"]))
        assert all(lo >= 0 for lo in f["lower"])


def test_wider_interval_at_higher_level(client, small_sales):
    s = _series(small_sales, skus={"SKU-000"})
    w = {}
    for level in (0.8, 0.95):
        f = client.post("/v1/forecast", json={"series": s, "horizon": 1, "level": level}, headers={"X-API-Key": KEY}).json()["forecasts"][0]
        w[level] = f["upper"][0] - f["lower"][0]
    assert w[0.95] >= w[0.8]


def test_short_history_falls_back_to_ses(client, small_sales):
    r = client.post("/v1/forecast", json={"series": _series(small_sales, skus={"SKU-003"}, weeks=4)},
                    headers={"X-API-Key": KEY})
    f = r.json()["forecasts"][0]
    assert f["method"] == "ses_fallback" and f["lower"] is None and "warning" in f


def test_forecast_validation_errors(client):
    bad = {"series": [{"sku": "A", "history": [{"week": "2024-01-01", "quantity": -5}]}]}
    assert client.post("/v1/forecast", json=bad, headers={"X-API-Key": KEY}).status_code == 422
    dup = {"series": [{"sku": "A", "history": [{"week": "2024-01-01", "quantity": 1}, {"week": "2024-01-02", "quantity": 1}]}]}
    r = client.post("/v1/forecast", json=dup, headers={"X-API-Key": KEY})
    assert r.status_code == 422 and "duplicate" in str(r.json())
    too_far = {"series": [{"sku": "A", "history": [{"week": "2024-01-01", "quantity": 1}]}], "horizon": 12}
    assert client.post("/v1/forecast", json=too_far, headers={"X-API-Key": KEY}).status_code == 422


def test_drift_endpoint_and_metrics(client, small_sales):
    r = client.post("/v1/drift", json={"series": _series(small_sales)}, headers={"X-API-Key": KEY})
    assert r.status_code == 200, r.text
    assert r.json()["status"] in ("OK", "WARN", "DRIFT")
    m = client.get("/v1/metrics", headers={"X-API-Key": KEY}).json()
    assert m["requests"] >= 1 and m["latency_ms"]["p50"] is not None
