# Rules — browser use and private data

- Prefer official APIs/connectors; use a browser only when the UI is the only way.
- The owner logs in and enters OTPs. Never ask for or accept passwords, tokens, cookies or storageState in chat; never extract sessions from a browser profile.
- One agent controls a given browser session at a time.
- Seeing an account is not permission to change it. In Phase 1–2 everything is read-only.
- When several properties/streams/sites exist, match domain and environment (production vs dev) before reading; record the identifier in `growth/config/connections.json` (identifiers only).
- Screenshots only at the step that proves something; check them for personal data before saving; never record continuous video.
- Never log user file names, project content, form contents, private URL paths or query strings.
- Customer behaviour tracking (session replay etc.) is out of scope unless a separate owner-approved task defines purpose, minimal data, consent and a network check.
