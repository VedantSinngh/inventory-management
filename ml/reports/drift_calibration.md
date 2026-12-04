# Drift monitor calibration (simulation)

25 random synthetic catalogs × 30 SKUs. Model trained on 104 weeks; the check runs 12 weeks later; changes start 8 weeks before the check. Thresholds were fixed before this run.

| Scenario | DRIFT | DRIFT or WARN | via PSI | via level shift | via error ratio |
|---|---|---|---|---|---|
| stable | 0% | 72% | 0% | 0% | 0% |
| level ×0.5 | 100% | 100% | 100% | 68% | 72% |
| level ×2 | 100% | 100% | 100% | 100% | 16% |
| level ×3 | 100% | 100% | 100% | 100% | 48% |
| became intermittent | 100% | 100% | 100% | 20% | 100% |

For `stable`, every column is a **false-alarm rate**; for the other rows it is a **detection rate**.

_Runtime 477s._
