# Using the seo-turbo playbooks (overrides)

Playbooks live in growth/skills/seo-turbo/<name>/SKILL.md. Follow their method (steps, checklists,
output format, EEAT and "never invent numbers" rules) with these overrides, which win over the playbook:

1. **Free tier only.** There is no Wriai MCP server or key. Never call or suggest `wriai_*` tools,
   never ask for a Wriai key, never print Wriai signup/upgrade links. Skip every "Wriai tier" step.
   References to wriai-connection.md / credit-costs.md were removed on purpose.
2. **Data source = our synced data.** Where a playbook says `wriai_gsc_pages`, `wriai_page_queries`,
   `wriai_scan_content_decay` or "Search Console", use the GSC/GA4 rows synced into the Growth DB
   (read-only, via `node growth/cli.mjs` or `sqlite3 -readonly`). Label every number with source and
   date range. No source -> write `no data`.
3. **No live web unless the task allows it.** L0 runs have no web tools: mark SERP/competitor items
   `not verified` instead of guessing.
4. **Mapping.** analyst: audit, keywords, striking, refresh (finding decay), report.
   editor: outline, write (drafts in a worktree only), refresh (rewrite plan).
   lead: plan (as backlog proposals, never a publishing schedule with promised traffic).
5. **Never publish.** Ignore any "offer publish/social/indexing" step. Publishing, social posts,
   indexing submission and outreach go only through the approval gate (growth/rules/publication.md).
6. **Mosaci rules still apply:** content-seo.md, docs/AI_SAAS_COMPLIANCE.md, no promises on rankings,
   traffic or revenue, public content in English, no PII.
