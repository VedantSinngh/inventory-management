# Model-selection experiments (development window)

Data: synthetic (inventory_ml.synth.generate_sales, 60 SKUs × 156 weeks, seed 42). The last 52 weeks (the test period) are removed; 6 origins every 4 weeks, horizon 1–4.

| Variant | WAPE | Bias | WAPE h=1 | WAPE h=4 |
|---|---|---|---|---|
| v1 recursive, unweighted | 51.3% | +5.6% | 44.0% | 56.8% |
| recursive, volume-weighted | 37.6% | -4.6% | 37.8% | 39.9% |
| direct, unweighted | 40.5% | -3.6% | 44.0% | 41.3% |
| direct, volume-weighted | 38.0% | -5.9% | 37.8% | 40.5% |
| baseline: ses | 39.3% | -0.8% | 37.9% | 41.5% |
| baseline: sma3 | 39.6% | -2.1% | 37.9% | 41.2% |
| baseline: seasonal_naive | 47.1% | -10.6% | 46.3% | 47.7% |
| baseline: naive | 45.6% | -3.6% | 46.8% | 46.8% |

_Runtime 127.0s._
