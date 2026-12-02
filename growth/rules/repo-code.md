# Rules — repo and code

- Work only in the task's git worktree (`growth/.data/worktrees/<task>` on branch `growth/<task>`). Never in the owner's checkout; never touch the owner's index or uncommitted changes.
- Write only to your agent's `write_paths` in `growth/config/policy.json`. The runner diffs the worktree after the run and blocks the task if anything else changed.
- Protected paths (billing, credits, plans, access, conversion algorithms, `lib/errors/client.ts`, env, CI, Supabase, growth policy/budget) are read-only for every agent.
- Read the Next.js guide in `node_modules/next/dist/docs/` before changing Next.js code (`AGENTS.md`).
- Smallest change that fixes the evidenced problem. Add or update a test that fails before and passes after. Run `pnpm typecheck`, `pnpm lint`, and the relevant `pnpm vitest run <file>`; report exit codes.
- No new dependency without an owner decision.
- A symptom seen only through a tool (blocked fetch, headless quirk) is not a product bug. Reproduce from a second vantage point first.
