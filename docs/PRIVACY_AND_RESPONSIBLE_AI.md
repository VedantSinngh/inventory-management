# Privacy and responsible AI

This covers the two AI components that leave the core app: the **LLM replenishment agent** (a third-party LLM API: Groq, OpenAI or Anthropic) and the **ML forecasting service** (`ml/`, which we host ourselves).

## 1. What personal data the app stores
| Data | Where | Personal? |
|---|---|---|
| User name, email, bcrypt password hash, role | `User` | Yes |
| Supplier contact email, phone, address | `Supplier.contactInfo` | Yes (business contacts) |
| Shipment origin and destination addresses | `Shipment` | Possibly (if delivering to individuals) |
| Who did what, and when | `AuditLog` | Yes (user ids) |
| Products, stock, orders (quantities and prices) | `Product`, `Order` | No |

## 2. What leaves the backend
| Destination | Data sent | Personal data? |
|---|---|---|
| ML service (`/v1/forecast`, `/v1/drift`) | SKU code, week date, quantity | **No.** `toMlPayload()` strips everything else, and a test asserts the payload keys |
| LLM provider (replenishment agent) | Results of 6 read-only tools: SKU, name, stock, thresholds, forecasts, anomalies, lead time, MOQ | **No by design.** `getSupplierInfo` returns name, lead time and MOQ only, with no contact details |
| LLM provider (alert descriptions) | Alert type, product name and stock, supplier name and lead time | No |
| Email (SMTP) | Verification and reset links to the user's own address | Yes, required for the feature |
| Map providers (TomTom / OSM) | Coordinates and place-name searches typed by staff | Possibly (addresses) |

**Defense in depth.** Before any tool result reaches the LLM, `backend/services/piiRedaction.js` drops personal keys (email, phone, address, contact info, user ids, tokens) at any depth and masks email addresses and phone numbers inside free text such as product names and notes. Each redaction is logged as a warning, so a tool that starts leaking data shows up in the logs. Tests: `backend/tests/piiRedaction.test.js`, including the full agent loop with a fake LLM client.

## 3. Responsible-AI controls on the LLM agent
| Risk | Control | Where |
|---|---|---|
| Hallucinated SKUs or quantities | Every LLM item is re-validated against the live DB; unknown SKUs are dropped; quantities are clamped to `computeMaxQuantity()` | `replenishmentAgentService.serverSideValidateAndNormalize` |
| Autonomous purchasing | Tools are **read-only**. Plans are saved as `PENDING_APPROVAL`, and only a MANAGER or ADMIN can approve each item. Approval creates a *pending* purchase order and does not change stock | `replenishmentRoutes.js` |
| Prompt injection via data (e.g. a product named "ignore previous instructions…") | Tool output is wrapped in `<tool_data>` and the system prompt says to treat it as data only. The server-side validation above limits the damage even if the model is manipulated | agent system prompt |
| LLM outage or missing API key | Deterministic rule-based planner (min-heap reorder queue + exponential smoothing) | `generateRuleBasedPlan` |
| Runaway cost or abuse | Max 4 tool iterations, a per-user concurrency lock, and a rate limit on `/run` | `replenishmentRoutes.js` |
| Accountability | Every approval (single and approve-all) is written to `AuditLog` with the user id. **Gap:** rejections are not audited yet | `replenishmentRoutes.js` |

## 4. Controls on the forecasting model
- Uncertainty is always shown (interval plus method), including when the result is a fallback, so a single number isn't over-trusted.
- Known weaknesses are documented, with a plan for each: intermittent demand, promotions, new SKUs (`docs/MODEL_CARD.md`).
- Drift monitoring raises an alert instead of silently degrading.
- The evaluation is honest: the gain over the old method is reported with a confidence interval, and here it is **not significant**.

## 5. Gaps and next steps (not done yet)
- **Retention:** no TTL on `AuditLog`, `DriftReport` or old forecasts. Propose 12 months for drift reports and forecasts; audit logs per policy.
- **Data-subject requests:** there is no endpoint to export or delete a user's data. User deletion is a soft delete.
- **LLM provider terms:** check whether the chosen provider retains prompts or uses them for training, and prefer a zero-retention setting.
- **Shipment addresses** go to map providers when staff search; they should be minimized to city level where possible.
- **Audit rejections** of agent plan items, not only approvals.
- **Token storage:** the JWT lives in `sessionStorage` with a 30-day expiry (PLAN.md 6d).
