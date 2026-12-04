"""Calibrate the drift monitor by simulation.

For many random catalogs: train on T weeks, then observe 12 more weeks under one of
several scenarios, and record what the monitor reports. This measures:

  * false-alarm rate  – "stable" scenario (same process continues)
  * detection rate    – scenarios with a real change starting 8 weeks before the check

    python -m inventory_ml.drift_sim --seeds 25 --out reports

Thresholds in drift.py were fixed BEFORE running this; the simulation reports how
they behave, it does not tune them.
"""
from __future__ import annotations

import argparse
import tempfile
import time
from pathlib import Path

import joblib
import numpy as np
import pandas as pd

from .drift import drift_report
from .schema import to_wide, validate_sales
from .synth import generate_sales
from .train import train

T, EXTRA, CHANGE_AT = 104, 12, 104 + 4  # change starts 8 weeks before the end


def scenarios(seed: int, n_skus: int) -> dict[str, pd.DataFrame]:
    n = T + EXTRA
    base = generate_sales(n_skus=n_skus, n_weeks=n, seed=seed)
    out = {"stable": base}
    for f in (0.5, 2.0, 3.0):
        out[f"level ×{f:g}"] = generate_sales(n_skus=n_skus, n_weeks=n, seed=seed, level_shift_week=CHANGE_AT, shift_factor=f)
    # Shape change: demand becomes intermittent (half the weeks have no sales) at the same average volume
    rng = np.random.default_rng(seed + 1000)
    inter = base.copy()
    weeks = sorted(inter["week"].unique())
    late = inter["week"] >= weeks[CHANGE_AT]
    keep = rng.random(len(inter)) < 0.5
    inter.loc[late, "quantity"] = np.where(keep[late.to_numpy()], inter.loc[late, "quantity"] * 2, 0)
    out["became intermittent"] = inter
    return out


def run(seeds: int, n_skus: int) -> pd.DataFrame:
    rows = []
    with tempfile.TemporaryDirectory() as d:
        for seed in range(seeds):
            sc = scenarios(seed, n_skus)
            hist = sc["stable"]
            cutoff = sorted(hist["week"].unique())[T]
            train_csv = Path(d) / f"train_{seed}.csv"
            hist[hist["week"] < cutoff][["sku", "week", "quantity"]].to_csv(train_csv, index=False)
            model_path = Path(d) / f"m_{seed}.joblib"
            train(str(train_csv), str(model_path), horizon=4, calib_origins=2)
            art = joblib.load(model_path)
            for name, df in sc.items():
                clean, rep = validate_sales(df, now=df["week"].max())
                r = drift_report(art, to_wide(clean, rep))
                rows.append({
                    "seed": seed, "scenario": name, "status": r["status"],
                    "psi_flag": any(v["status"] == "significant" for v in r["features"].values()),
                    "level_flag": r["level_shift"]["status"] == "significant",
                    "perf_flag": r["performance"].get("status") == "degraded",
                })
    return pd.DataFrame(rows)


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--seeds", type=int, default=25)
    ap.add_argument("--skus", type=int, default=30)
    ap.add_argument("--out", default="reports")
    args = ap.parse_args(argv)
    t0 = time.perf_counter()
    df = run(args.seeds, args.skus)
    order = ["stable", "level ×0.5", "level ×2", "level ×3", "became intermittent"]
    g = df.groupby("scenario")
    L = ["# Drift monitor calibration (simulation)", "",
         f"{args.seeds} random synthetic catalogs × {args.skus} SKUs. Model trained on {T} weeks; the check runs "
         f"{EXTRA} weeks later; changes start 8 weeks before the check. Thresholds were fixed before this run.", "",
         "| Scenario | DRIFT | DRIFT or WARN | via PSI | via level shift | via error ratio |",
         "|---|---|---|---|---|---|"]
    for name in order:
        d = g.get_group(name)
        L.append(f"| {name} | {(d.status == 'DRIFT').mean():.0%} | {d.status.isin(['DRIFT', 'WARN']).mean():.0%} | "
                 f"{d.psi_flag.mean():.0%} | {d.level_flag.mean():.0%} | {d.perf_flag.mean():.0%} |")
    L += ["", "For `stable`, every column is a **false-alarm rate**; for the other rows it is a **detection rate**.",
          f"", f"_Runtime {time.perf_counter() - t0:.0f}s._", ""]
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    (out / "drift_calibration.md").write_text("\n".join(L), encoding="utf-8")
    df.to_csv(out / "drift_calibration.csv", index=False)
    print("\n".join(L))


if __name__ == "__main__":
    main()
