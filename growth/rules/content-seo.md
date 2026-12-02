# Rules — content and SEO

Order for every content task: inventory/intent check → product facts → brief → real output/demo → draft → fact check → visual QA → technical SEO QA → publication permission → measurement plan.

- Check `docs/content/blog-inventory-*.csv`, `docs/seo-geo.md` (landing pages and the ones *deliberately not created*) and the content inventory table before proposing a URL. Upgrading an existing page beats a new URL.
- One page per intent. No near-duplicates, no swapping words to clone a page, no thin pages, no "one post a day" quota.
- Every product claim must match product facts with a source (code path or verified UI). Pricing/credits claims: read `docs/pricing.md` and `docs/AI_SAAS_COMPLIANCE.md`.
- No invented reviews, customer counts, testimonials, statistics or study results.
- Keep canonical, title, H1 and URL unchanged unless the task scope says otherwise; schema must match visible content (`docs/seo-geo.md`).
- GSC: dates are Pacific time; anonymized queries and row caps hide part of the data; impressions are not search volume.
- Evaluate SEO changes from the production deploy date over equal-length windows after a recrawl (≥ 28 days), against the site-wide trend.
