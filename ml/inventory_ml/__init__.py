"""Demand-forecasting service for Stock.IMS.

Modules
-------
synth      synthetic weekly sales generator (the repo has no real sales history)
schema     input validation + long->wide reshaping
features   leakage-safe lag/rolling/calendar features, scale-normalised
baselines  naive, seasonal-naive, SMA-3 and SES(0.3) (the last two mirror the Node service)
model      global HistGradientBoosting forecaster with recursive multi-step prediction
metrics    MAE, RMSE, WAPE, sMAPE, bias, interval coverage
backtest   rolling-origin evaluation, demand classification, reports
drift      PSI feature drift + live one-step error monitoring
train      fit the production artifact
api        FastAPI app
"""

__version__ = "1.0.0"
