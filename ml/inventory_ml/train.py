"""Train the production artifact.

    python -m inventory_ml.train --data synthetic --out artifacts/model.joblib
    python -m inventory_ml.train --data exports/weekly_sales.csv --out artifacts/model.joblib

Steps
  1. load + validate data (schema.validate_sales) and reshape to a week x SKU grid
  2. short rolling backtest (last 6 origins) to estimate
       - per-horizon residual quantiles for prediction intervals
       - reference one-step WAPE used by the performance-drift monitor
  3. fit the final model on ALL data
  4. store drift reference bins for the monitored features
  5. save one joblib artifact + a human-readable model_info.json next to it

The artifact is rebuilt at deploy time (see render.yaml), so no binary model is
committed to git and the artifact always matches the deployed library versions.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import platform
import time
from pathlib import Path

import joblib
import numpy as np
import pandas as pd
import sklearn

from . import __version__, metrics
from .backtest import interval_quantiles, load_data, rolling_backtest
from .drift import build_reference
from .features import FEATURE_NAMES, build_training_frame
from .model import GBMForecaster


def fingerprint(wide: pd.DataFrame) -> str:
    h = hashlib.sha256()
    h.update(",".join(map(str, wide.columns)).encode())
    h.update(np.nan_to_num(wide.to_numpy(), nan=-1).tobytes())
    return h.hexdigest()[:10]


def train(data: str = "synthetic", out: str = "artifacts/model.joblib", horizon: int = 4, calib_origins: int = 6) -> dict:
    t0 = time.perf_counter()
    wide, desc = load_data(data)

    res = rolling_backtest(wide, n_origins=calib_origins, step=4, horizon=horizon)
    g = res[(res["method"] == "gbm") & (res["h"] == 1)]
    ref_wape_h1 = metrics.wape(g["actual"], g["pred"])
    quantiles = interval_quantiles(res)

    X, Y, meta = build_training_frame(wide, horizon=horizon)
    model = GBMForecaster(horizon=horizon).fit(X, Y, scales=meta["scale"].to_numpy())

    fp = fingerprint(wide)
    info = {
        "version": f"gbm-{__version__}-{fp}",
        "trained_at": pd.Timestamp.now(tz="UTC").isoformat(),
        "data_source": desc,
        "data_fingerprint": fp,
        "n_skus": int(wide.shape[1]),
        "n_weeks": int(wide.shape[0]),
        "n_training_rows": int(len(X)),
        "horizon": horizon,
        "strategy": model.strategy,
        "weighting": model.weighting,
        "features": list(FEATURE_NAMES),
        "params": model.params,
        "interval_quantiles": quantiles,
        "reference_wape_h1": ref_wape_h1,
        "libs": {"python": platform.python_version(), "sklearn": sklearn.__version__,
                 "numpy": np.__version__, "pandas": pd.__version__},
        "train_seconds": None,
    }
    artifact = {**info, "model": model, "drift_reference": build_reference(X, weeks=meta["week"], wide=wide)}
    info["train_seconds"] = artifact["train_seconds"] = round(time.perf_counter() - t0, 1)

    out_path = Path(out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    joblib.dump(artifact, out_path)
    (out_path.parent / "model_info.json").write_text(json.dumps(info, indent=2, default=str))
    return info


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--data", default="synthetic")
    ap.add_argument("--out", default="artifacts/model.joblib")
    ap.add_argument("--horizon", type=int, default=4)
    args = ap.parse_args(argv)
    info = train(args.data, args.out, args.horizon)
    print(f"Trained {info['version']} on {info['n_skus']} SKUs × {info['n_weeks']} weeks in "
          f"{info['train_seconds']}s; reference 1-step WAPE {info['reference_wape_h1']:.3f} -> {args.out}")


if __name__ == "__main__":
    main()
