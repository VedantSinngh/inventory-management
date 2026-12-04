"""Input validation for weekly sales data and reshaping to a SKU x week grid.

Validation is strict on things that would silently corrupt a model
(negative / non-numeric quantities, unparseable dates, duplicate rows, future
weeks) and explicit about assumptions (missing weeks are treated as zero sales).
"""
from __future__ import annotations

from dataclasses import dataclass, field

import numpy as np
import pandas as pd

REQUIRED_COLUMNS = ("sku", "week", "quantity")


class DataValidationError(ValueError):
    def __init__(self, issues: list[str]):
        self.issues = issues
        super().__init__("Sales data failed validation:\n  - " + "\n  - ".join(issues))


@dataclass
class ValidationReport:
    rows_in: int
    rows_out: int
    n_skus: int
    first_week: str | None
    last_week: str | None
    filled_zero_weeks: int = 0
    warnings: list[str] = field(default_factory=list)

    def as_dict(self) -> dict:
        return self.__dict__.copy()


def validate_sales(df: pd.DataFrame, now: pd.Timestamp | None = None) -> tuple[pd.DataFrame, ValidationReport]:
    """Validate a long sales frame. Returns (clean_frame, report) or raises DataValidationError."""
    issues: list[str] = []
    missing = [c for c in REQUIRED_COLUMNS if c not in df.columns]
    if missing:
        raise DataValidationError([f"missing required columns: {missing}"])

    out = df[list(REQUIRED_COLUMNS)].copy()
    rows_in = len(out)

    if out["sku"].isna().any() or (out["sku"].astype(str).str.strip() == "").any():
        issues.append("sku must be a non-empty string on every row")
    out["sku"] = out["sku"].astype(str).str.strip()

    weeks = pd.to_datetime(out["week"], errors="coerce", utc=False)
    if weeks.isna().any():
        issues.append(f"{int(weeks.isna().sum())} rows have an unparseable 'week' date")
    # Normalise any date to the Monday that starts its week
    out["week"] = (weeks - pd.to_timedelta(weeks.dt.dayofweek, unit="D")).dt.normalize()

    qty = pd.to_numeric(out["quantity"], errors="coerce")
    if qty.isna().any():
        issues.append(f"{int(qty.isna().sum())} rows have a non-numeric quantity")
    if np.isinf(qty.fillna(0)).any():
        issues.append("quantity contains infinite values")
    if (qty < 0).any():
        issues.append(f"{int((qty < 0).sum())} rows have a negative quantity (returns must be netted upstream)")
    out["quantity"] = qty

    if issues:
        raise DataValidationError(issues)

    dupes = out.duplicated(subset=["sku", "week"]).sum()
    if dupes:
        raise DataValidationError([f"{int(dupes)} duplicate (sku, week) rows; aggregate before sending"])

    now = now or pd.Timestamp.now().normalize()
    future = out["week"] > now + pd.Timedelta(days=7)
    if future.any():
        raise DataValidationError([f"{int(future.sum())} rows are dated in the future"])

    report = ValidationReport(
        rows_in=rows_in,
        rows_out=len(out),
        n_skus=out["sku"].nunique(),
        first_week=str(out["week"].min().date()) if len(out) else None,
        last_week=str(out["week"].max().date()) if len(out) else None,
    )
    return out.sort_values(["sku", "week"]).reset_index(drop=True), report


def to_wide(df: pd.DataFrame, report: ValidationReport | None = None, end_week: pd.Timestamp | None = None) -> pd.DataFrame:
    """Pivot to a (week x sku) float grid. Missing weeks inside the range are filled with 0.

    Each SKU's series starts at its first observed week; weeks before that are NaN
    (product did not exist yet), so they are not mistaken for zero demand.
    """
    if df.empty:
        return pd.DataFrame()
    end_week = end_week or df["week"].max()
    index = pd.date_range(df["week"].min(), end_week, freq="W-MON")
    wide = df.pivot_table(index="week", columns="sku", values="quantity", aggfunc="sum").reindex(index)
    filled = 0
    for sku in wide.columns:
        first = df.loc[df["sku"] == sku, "week"].min()
        mask = (wide.index >= first) & wide[sku].isna()
        filled += int(mask.sum())
        wide.loc[mask, sku] = 0.0
    if report is not None:
        report.filled_zero_weeks = filled
        if filled:
            report.warnings.append(f"{filled} missing (sku, week) cells treated as zero sales")
    wide.index.name = "week"
    return wide.astype(float)


def series_values(wide: pd.DataFrame, sku: str) -> tuple[pd.DatetimeIndex, np.ndarray]:
    """Non-NaN history of one SKU as (weeks, values)."""
    s = wide[sku].dropna()
    return s.index, s.to_numpy(dtype=float)
