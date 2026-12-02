# Rules — money

- Budgets are separate: AI/runtime, media generation, Ads, other services. Limits per run/day/month live in `growth/config/budget.json`; while `confirmed_by_owner` is false, every paid step is refused.
- The owner's chat subscription is not an API budget. Headless/API usage is billed separately; check before automating.
- Paid steps reserve their worst-case cost first and pass a hard cap to the tool (`--max-budget-usd`). Real cost is recorded after the run. A run costing more than 2× its cap opens a circuit breaker.
- Never raise a limit when it is hit. Stop and report.
- Ads: read-only unless the owner approves a specific change. A financial approval states account, campaign, action, old → new value, currency, limit, effective window, risk and rollback.
- If you see a spending risk (runaway campaign, unexpected charge), report it at once with a proposed action; do not act on production campaigns without approval.
