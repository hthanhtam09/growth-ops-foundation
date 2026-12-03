<!-- Copied from shared/references/output-formats.md by scripts/sync-shared.mjs. Edit the shared file, not this copy. -->

# Output formats

Keep outputs scannable: a short summary first, then tables, then details. Use the user's language for all labels.

## Summary block (every skill)

```
## Summary
- Tier: Wriai (credits: 1,245,000) | Free (estimates)
- Scope: <site / page / keywords>
- Top 3 actions: <one line each>
- Credits used: <n> (Wriai tier only)
```

## Priority labels

| Label | Meaning |
|---|---|
| **Critical** | Blocks indexing or ranking now (noindex, 5xx, blocked by robots, canonical to another site) |
| **High** | Clear ranking or traffic loss (missing title, duplicate content, striking-distance keyword with a weak page) |
| **Medium** | Worth fixing this month |
| **Quick win** | Under 15 minutes, visible benefit |

Each issue row: `Priority | Issue | Where | Why it matters | Fix | How to verify`.

## Files (Claude Code only)

When the session can write files, also save the full result in `seo-turbo-reports/<skill>-<domain-or-keyword>-<YYYY-MM-DD>.md`, and tables of more than 30 rows as `.csv` next to it. Tell the user the paths. In Claude.ai, keep everything in the chat.

## Source marks

- `[GSC]`, `[SERP]`, `[Keyword Planner]`, `[Wriai DR]`: value from a Wriai tool.
- `[page]`: read from the page in this session.
- `[user]`: pasted by the user.
- `[estimate]`: judgement, with the reason in the same row.
