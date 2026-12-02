# Rules — publication

Levels (enforced in `policy.json`):

| Level | What | Who decides |
|---|---|---|
| L0 | read, sync, audit, report | automatic |
| L1 | drafts, assets, code in a worktree, tests, build | automatic within budget; output waits for review |
| L2 | commit/push/deploy, publish content, IndexNow/Bing/GSC submissions, social posts | only after bootstrap + pilot, only actions the owner listed in `l2_allow`, each with independent QA, a valid approval bound to the artifact hash, a diff/preview and a rollback note |
| L3 | ads, budgets, bids, targeting, auto-apply, payment methods, purchases, billing/pricing/entitlements, access/security, outreach | a specific owner approval every time; never from the scheduler |

- Bootstrap (now): L2 and L3 are off. Nothing leaves the machine except read-only requests.
- An approval covers exactly one task, action and artifact version. Any change to the artifact invalidates it. Expired approvals are never renewed automatically.
- Never retry a publish or any external write whose outcome is unknown; block and ask the owner to check.
- Never publish fixture/test data (enforced).
- No spam, mass outreach, bought links, directory blasts, fake engagement or identical cross-posting. Follow each platform's policy and account permissions.
