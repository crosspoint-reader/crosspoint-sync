# Hardcover pause syncing implementation plan

**Goal:** Automatically paused books pause in Hardcover, resume correctly, and delayed events respect current local status.

**Architecture:** Reuse the connector queue with a status-only event carried by Hardcover. Emit it from automatic pause/resume transitions. Resolve current local status inside Hardcover push after its remote lookup, and do not write reading sessions for status-only events or paused books. Existing progress backfill will reconcile already paused books.

**Scope:** `src/models/pause.ts`, `src/connectors/{types,fanout,hardcover}.ts`, `test/hardcover-pause.test.ts`. No new dependencies, migrations, UI, or changes to other services.

**Review focus:** unchanged device syncs while paused; retried pause after resume; newer transitions during network lookup; preserving pages and dates; failed/empty status writes remaining retryable. Keep Hardcover Read books protected.

- [x] Add regression tests and observe failures for pause, resume, backfill, delayed events, settings, and failed status writes.
- [x] Add status event fan-out and emit only for changed documents using SQLite RETURNING.
- [x] Resolve Hardcover shelf status from current local state and confirm mutations; skip session writes for paused/status events.
- [x] Run focused tests, the server suite, TypeScript build, and diff review.

Execution: implement inline, as requested. User approved the behavior described in the preceding investigation; routine implementation choices stay with the implementer.

Review: two findings reproduced with failing tests and fixed: reject completion payloads that disagree with current unfinished local progress, and retain zero-page original reads when recovering a failed resume lookup. Status writes interrupted by local changes remain pending for reconciliation, including transitions within one second. Resume may repair a new empty read using the prior read's pages, edition, and start date.

Verification so far: 159 focused tests and TypeScript build passed before review fixes. Full default-parallel suite passed 1415/1416 with one CrossPaper cover-render timeout; the six CrossPaper tests passed in isolation. Final verification: `npm test -- --silent --maxWorkers=2` passed all 1418 tests across 97 files, including 19 Hardcover pause/resume regressions; `npm run build` passed; `git diff --check` passed. Live Hardcover mutations were not tested. No dependencies or database migrations changed.
