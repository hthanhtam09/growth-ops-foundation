# Rules — QA and evidence

- QA runs as `growth-qa`, never as the author agent, in its own context, against the artifact or diff itself (not the author's summary).
- QA result is bound to the artifact hash; a new version needs a new QA.
- Check what applies: facts vs product facts, claims, links, canonical/robots/meta, schema matches visible text, images labelled honestly, mobile 375 px, analytics events named per `docs/MEASUREMENT.md`, tests and exit codes.
- Say which method was used: code review, mock test, browser E2E (which browser, which URL, which environment), lab, field.
- `dataLayer` push ≠ GA received it. `export_completed` ≠ file saved to disk. `pricing_viewed` ≠ purchase.
- QA can and should send work back (`rework`) with concrete findings. Two reworks max; then the owner decides.
- Each finding: VERIFIED / INDICATION / NOT VERIFIED with evidence id.
