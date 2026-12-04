"""Rolling-origin (walk-forward) backtest of the GBM model against baselines.

For each origin T (every `step` weeks over the last part of the data):
  * the GBM is re-fit using only training rows whose target week is < T,
  * every method forecasts weeks T .. T+horizon-1 from history < T,
  * forecasts are scored against what actually happened.

Prediction intervals are split-conformal style: residual quantiles (in scaled
units, per horizon) are estimated on the FIRST half of origins and their
coverage is measured on the SECOND half, so the reported coverage is out-of-sample.

Usage:
    python -m inventory_ml.backtest --data synthetic --out reports
    python -m inventory_ml.backtest --data path/to/weekly_sales.csv --out reports
"""
from __future__ import annotations

import argparse
import json
import time
from pathlib import Path

import numpy as np
import pandas as pd

from . import metrics
from .baselines import BASELINES
from .features import MIN_HISTORY, build_training_frame, mask_targets_before, series_scale
from .model import GBMForecaster
from .schema import to_wide, validate_sales
from .synth import generate_sales

METHODS = ("gbm", *BASELINES.keys())


def classify_demand(values: np.ndarray) -> str:
    """Syntetos-Boylan classes from ADI (avg inter-demand interval) and CV^2 of non-zero sizes."""
    nz = values[values > 0]
    if nz.size < 2:
        return "insufficient"
    adi = values.size / nz.size
    cv2 = (nz.std() / nz.mean()) ** 2
    if adi < 1.32:
        return "smooth" if cv2 < 0.49 else "erratic"
    return "intermittent" if cv2 < 0.49 else "lumpy"


def choose_origins(weeks: pd.DatetimeIndex, n_origins: int, step: int, horizon: int) -> list[pd.Timestamp]:
    last_valid = len(weeks) - horizon  # origin index must leave room for the full horizon
    idx = [last_valid - step * k for k in range(n_origins)][::-1]
    idx = [i for i in idx if i >= MIN_HISTORY]
    return [weeks[i] for i in idx]


def rolling_backtest(
    wide: pd.DataFrame,
    n_origins: int = 13,
    step: int = 4,
    horizon: int = 4,
    model_params: dict | None = None,
) -> pd.DataFrame:
    X, Y, meta = build_training_frame(wide, horizon=horizon)
    scales = meta["scale"].to_numpy()
    origins = choose_origins(wide.index, n_origins, step, horizon)
    first_origin = origins[0]

    classes = {}
    for sku in wide.columns:
        hist = wide.loc[wide.index < first_origin, sku].dropna().to_numpy()
        classes[sku] = classify_demand(hist) if hist.size else "insufficient"

    rows = []
    for origin in origins:
        # Only targets strictly before the origin are visible to training (no look-ahead)
        model = GBMForecaster(horizon=horizon, **(model_params or {})).fit(
            X, mask_targets_before(Y, meta, origin), scales=scales
        )

        skus, hists, actuals = [], [], []
        for sku in wide.columns:
            s = wide[sku].dropna()
            hist = s[s.index < origin].to_numpy()
            future = s[(s.index >= origin)].to_numpy()[:horizon]
            if hist.size < MIN_HISTORY or future.size < horizon:
                continue
            skus.append(sku)
            hists.append(hist)
            actuals.append(future)
        if not skus:
            continue

        gbm_paths = model.predict_paths(hists, [origin] * len(skus), horizon)
        for i, sku in enumerate(skus):
            scale = series_scale(hists[i])
            preds = {"gbm": gbm_paths[i]}
            for name, fn in BASELINES.items():
                preds[name] = fn(hists[i], horizon)
            for method, path in preds.items():
                for h in range(horizon):
                    rows.append((sku, classes[sku], origin, h + 1, actuals[i][h], method, float(path[h]), scale))

    return pd.DataFrame(rows, columns=["sku", "demand_class", "origin", "h", "actual", "method", "pred", "scale"])


def interval_quantiles(results: pd.DataFrame, levels=(0.8, 0.95)) -> dict:
    """Per-horizon residual quantiles in scaled units: {"level": {"h": [q_lo, q_hi]}} (string keys, JSON-safe)."""
    g = results[results["method"] == "gbm"].copy()
    g["res"] = (g["actual"] - g["pred"]) / g["scale"]
    out = {}
    for level in levels:
        lo, hi = (1 - level) / 2, 1 - (1 - level) / 2
        out[str(level)] = {
            str(int(h)): [float(np.quantile(d["res"], lo)), float(np.quantile(d["res"], hi))]
            for h, d in g.groupby("h")
        }
    return out


def evaluate_coverage(results: pd.DataFrame, levels=(0.8, 0.95)) -> dict:
    """Calibrate on the first half of origins, measure coverage on the second half."""
    origins = sorted(results["origin"].unique())
    cut = origins[len(origins) // 2]
    calib = results[results["origin"] < cut]
    test = results[(results["origin"] >= cut) & (results["method"] == "gbm")]
    q = interval_quantiles(calib, levels)
    out = {}
    for level in levels:
        qs = q[str(level)]
        lo = test["pred"] + test["scale"] * test["h"].map(lambda h: qs[str(int(h))][0])
        hi = test["pred"] + test["scale"] * test["h"].map(lambda h: qs[str(int(h))][1])
        lo = lo.clip(lower=0)
        out[str(level)] = {
            "nominal": level,
            "empirical": metrics.coverage(test["actual"], lo, hi),
            "mean_width": float((hi - lo).mean()),
            "n": int(len(test)),
        }
    return out


def summarize(results: pd.DataFrame) -> dict:
    overall = {m: metrics.summary(d["actual"], d["pred"]) for m, d in results.groupby("method")}
    by_class = {
        cls: {m: metrics.wape(dd["actual"], dd["pred"]) for m, dd in d.groupby("method")}
        for cls, d in results.groupby("demand_class")
    }
    class_counts = results.drop_duplicates("sku").groupby("demand_class").size().to_dict()
    by_h = {
        int(h): {m: metrics.wape(dd["actual"], dd["pred"]) for m, dd in d.groupby("method")}
        for h, d in results.groupby("h")
    }
    # Per-SKU win rate of GBM vs the app's previous default (SES alpha=0.3)
    per_sku = results.groupby(["sku", "method"]).apply(
        lambda d: np.abs(d["actual"] - d["pred"]).sum(), include_groups=False
    ).unstack()
    win_rate_vs_ses = float((per_sku["gbm"] < per_sku["ses"]).mean())
    worst = (
        results[results["method"] == "gbm"]
        .groupby(["sku", "demand_class"])
        .apply(lambda d: metrics.wape(d["actual"], d["pred"]), include_groups=False)
        .sort_values(ascending=False)
        .head(5)
    )
    # Is the GBM-vs-SES WAPE gap more than noise? Bootstrap over SKUs (SKU = unit of resampling).
    abs_err = per_sku  # total |error| per (sku, method)
    vol = results[results["method"] == "gbm"].groupby("sku")["actual"].sum().reindex(abs_err.index)
    rng = np.random.default_rng(0)
    skus = abs_err.index.to_numpy()
    diffs = []
    for _ in range(2000):
        idx = rng.choice(len(skus), size=len(skus), replace=True)
        v = vol.to_numpy()[idx].sum()
        diffs.append((abs_err["gbm"].to_numpy()[idx].sum() - abs_err["ses"].to_numpy()[idx].sum()) / v)
    lo, hi = np.quantile(diffs, [0.025, 0.975])
    point = (abs_err["gbm"].sum() - abs_err["ses"].sum()) / vol.sum()

    return {
        "wape_diff_gbm_minus_ses": {"point": float(point), "ci95": [float(lo), float(hi)]},
        "overall": overall,
        "by_class": by_class,
        "class_counts": {k: int(v) for k, v in class_counts.items()},
        "by_horizon": by_h,
        "gbm_win_rate_vs_ses": win_rate_vs_ses,
        "worst_skus_gbm": [{"sku": s, "class": c, "wape": float(w)} for (s, c), w in worst.items()],
        "n_origins": int(results["origin"].nunique()),
        "n_skus": int(results["sku"].nunique()),
    }


def _fmt(v, pct=False):
    if v is None or (isinstance(v, float) and np.isnan(v)):
        return "–"
    return f"{v * 100:.1f}%" if pct else f"{v:.2f}"


def write_report(summary: dict, coverage: dict, meta: dict, out_dir: Path) -> None:
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / "backtest.json").write_text(
        json.dumps({"meta": meta, "summary": summary, "coverage": coverage}, indent=2, default=str)
    )

    methods = sorted(summary["overall"], key=lambda m: summary["overall"][m]["wape"])
    L = [
        "# Backtest report",
        "",
        f"_Generated by `python -m inventory_ml.backtest` on {meta['generated_at']}._",
        "",
        f"**Data:** {meta['data_source']}  ",
        f"**Setup:** {summary['n_skus']} SKUs, {summary['n_origins']} rolling origins every {meta['step']} weeks, "
        f"horizon 1–{meta['horizon']} weeks, GBM re-fit at every origin on data before it.  ",
        f"**Runtime:** {meta['runtime_s']:.1f}s",
        "",
        "## Overall (all origins, all horizons)",
        "",
        "| Method | WAPE ↓ | MAE | RMSE | sMAPE | Bias |",
        "|---|---|---|---|---|---|",
    ]
    for m in methods:
        o = summary["overall"][m]
        L.append(f"| {m} | {_fmt(o['wape'], True)} | {_fmt(o['mae'])} | {_fmt(o['rmse'])} | {_fmt(o['smape'])} | {_fmt(o['bias'], True)} |")

    L += ["", "`sma3` and `ses` reproduce the Node service's SIMPLE_MOVING_AVERAGE and EXPONENTIAL_SMOOTHING.", "",
          "## WAPE by demand class (Syntetos-Boylan, from pre-backtest history)", "",
          "| Class (SKUs) | " + " | ".join(methods) + " |", "|---|" + "---|" * len(methods)]
    for cls, d in sorted(summary["by_class"].items()):
        n = summary["class_counts"].get(cls, 0)
        L.append(f"| {cls} ({n}) | " + " | ".join(_fmt(d.get(m), True) for m in methods) + " |")

    L += ["", "## WAPE by horizon", "", "| h (weeks) | " + " | ".join(methods) + " |", "|---|" + "---|" * len(methods)]
    for h, d in sorted(summary["by_horizon"].items()):
        L.append(f"| {h} | " + " | ".join(_fmt(d.get(m), True) for m in methods) + " |")

    L += ["", "## Prediction-interval coverage (GBM, out-of-sample)", "",
          "Residual quantiles calibrated on the first half of origins, coverage measured on the second half.", "",
          "| Nominal | Empirical | Mean width (units) | Points |", "|---|---|---|---|"]
    for lvl, c in coverage.items():
        L.append(f"| {float(lvl):.0%} | {c['empirical']:.1%} | {c['mean_width']:.1f} | {c['n']} |")

    L += ["", "## Error analysis", "",
          f"- WAPE difference GBM − SES: **{summary['wape_diff_gbm_minus_ses']['point'] * 100:+.1f} pt** "
          f"(95% bootstrap CI over SKUs: {summary['wape_diff_gbm_minus_ses']['ci95'][0] * 100:+.1f} to "
          f"{summary['wape_diff_gbm_minus_ses']['ci95'][1] * 100:+.1f} pt; negative = GBM better).",
          f"- GBM beats SES (the app's old default) on **{summary['gbm_win_rate_vs_ses']:.0%}** of SKUs by total absolute error.",
          "- Worst SKUs for GBM (WAPE):"]
    for w in summary["worst_skus_gbm"]:
        L.append(f"  - {w['sku']} ({w['class']}): {w['wape']:.0%}")
    L += ["", "## Caveats", "",
          "- Results are on **synthetic data** unless the data source above says otherwise. They show the pipeline works "
          "and how methods rank on known demand patterns; they are not a claim about real-world accuracy.",
          "- Promotions are injected into the data but not given to any model.",
          "- Hyperparameters were fixed before running the backtest (no tuning on the evaluation set).",
          "- The model *variant* (recursive vs direct, row weighting) was chosen on a separate development window "
          "that excludes these test weeks; see `experiments.md`. An earlier variant was evaluated on this test "
          "period before that protocol existed, so the test set is not perfectly pristine.", ""]
    (out_dir / "backtest.md").write_text("\n".join(L), encoding="utf-8")


VARIANTS = {
    "v1 recursive, unweighted": dict(strategy="recursive", weighting="none"),
    "recursive, volume-weighted": dict(strategy="recursive", weighting="scale"),
    "direct, unweighted": dict(strategy="direct", weighting="none"),
    "direct, volume-weighted": dict(strategy="direct", weighting="scale"),
}


def run_experiments(wide: pd.DataFrame, holdout_weeks: int = 52, n_origins: int = 6, step: int = 4, horizon: int = 4) -> pd.DataFrame:
    """Compare model variants on a DEVELOPMENT window that ends before the test origins.

    The test backtest uses the last `holdout_weeks` weeks; here we drop them entirely,
    so model choices are made without looking at test-period outcomes.
    """
    dev = wide.iloc[:-holdout_weeks]
    rows = []
    base = None
    for name, params in VARIANTS.items():
        res = rolling_backtest(dev, n_origins=n_origins, step=step, horizon=horizon, model_params=params)
        g = res[res["method"] == "gbm"]
        rows.append({"variant": name, "wape": metrics.wape(g["actual"], g["pred"]), "bias": metrics.bias(g["actual"], g["pred"]),
                     "wape_h1": metrics.wape(g.loc[g.h == 1, "actual"], g.loc[g.h == 1, "pred"]),
                     f"wape_h{horizon}": metrics.wape(g.loc[g.h == horizon, "actual"], g.loc[g.h == horizon, "pred"])})
        base = res
    for m in ("ses", "sma3", "seasonal_naive", "naive"):
        b = base[base["method"] == m]
        rows.append({"variant": f"baseline: {m}", "wape": metrics.wape(b["actual"], b["pred"]), "bias": metrics.bias(b["actual"], b["pred"]),
                     "wape_h1": metrics.wape(b.loc[b.h == 1, "actual"], b.loc[b.h == 1, "pred"]),
                     f"wape_h{horizon}": metrics.wape(b.loc[b.h == horizon, "actual"], b.loc[b.h == horizon, "pred"])})
    return pd.DataFrame(rows)


def load_data(source: str) -> tuple[pd.DataFrame, str]:
    if source == "synthetic":
        df = generate_sales()
        desc = "synthetic (inventory_ml.synth.generate_sales, 60 SKUs × 156 weeks, seed 42)"
        # synthetic weeks are in the past relative to 'now' only if start is old enough; validate against its own end
        clean, report = validate_sales(df, now=df["week"].max())
    else:
        df = pd.read_csv(source)
        desc = f"CSV: {source}"
        clean, report = validate_sales(df)
    return to_wide(clean, report), desc


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--data", default="synthetic")
    ap.add_argument("--out", default="reports")
    ap.add_argument("--origins", type=int, default=13)
    ap.add_argument("--step", type=int, default=4)
    ap.add_argument("--horizon", type=int, default=4)
    ap.add_argument("--experiments", action="store_true", help="compare model variants on the development window only")
    args = ap.parse_args(argv)

    if args.experiments:
        wide, desc = load_data(args.data)
        t0 = time.perf_counter()
        table = run_experiments(wide, horizon=args.horizon)
        out = Path(args.out); out.mkdir(parents=True, exist_ok=True)
        lines = ["# Model-selection experiments (development window)", "",
                 f"Data: {desc}. The last 52 weeks (the test period) are removed; 6 origins every 4 weeks, horizon 1–{args.horizon}.", "",
                 "| Variant | WAPE | Bias | WAPE h=1 | WAPE h=%d |" % args.horizon, "|---|---|---|---|---|"]
        for r in table.to_dict("records"):
            lines.append(f"| {r['variant']} | {r['wape']:.1%} | {r['bias']:+.1%} | {r['wape_h1']:.1%} | {r[f'wape_h{args.horizon}']:.1%} |")
        lines.append("")
        lines.append(f"_Runtime {time.perf_counter() - t0:.1f}s._")
        text = "\n".join(lines) + "\n"
        (out / "experiments.md").write_text(text, encoding="utf-8")
        print(text)
        return

    t0 = time.perf_counter()
    wide, desc = load_data(args.data)
    results = rolling_backtest(wide, n_origins=args.origins, step=args.step, horizon=args.horizon)
    summary = summarize(results)
    coverage = evaluate_coverage(results)
    meta = {
        "data_source": desc,
        "step": args.step,
        "horizon": args.horizon,
        "generated_at": pd.Timestamp.now().strftime("%Y-%m-%d %H:%M"),
        "runtime_s": time.perf_counter() - t0,
    }
    write_report(summary, coverage, meta, Path(args.out))
    best = min(summary["overall"], key=lambda m: summary["overall"][m]["wape"])
    print(f"Backtest done in {meta['runtime_s']:.1f}s. Best WAPE: {best} "
          f"{summary['overall'][best]['wape']:.3f}. Report: {Path(args.out) / 'backtest.md'}")


if __name__ == "__main__":
    main()
