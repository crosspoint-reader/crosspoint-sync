# CrossPoint Sync

- Pick the smallest solution and keep the diff slim. "No change" is a valid answer.
- Reuse what exists. Export a helper or constant, don't copy it.
- No new setting, table or dependency unless the task needs it. One topic per PR.
- Rare case, big fix: describe it, don't build it.
- Before changing `app/`, read `app/AGENTS.md`.
- Sync changes: test every order of reader and server, equal or missing times,
  a waiting push, and a new reader on page 1. Never lose the reader's place.
- Don't save a temporary failure as a final result.
- Never edit or rename a migration that is on `main`.
- A new table with reading data also needs `ACCOUNT_TABLES` (older exports must
  still import) and `src/models/merge.ts` (merged books).
- A bug fix needs a test that fails without it.
- Run `npx tsc --noEmit`, `npm test` and `npm test --prefix app`, and `cargo test`
  in `app/src-tauri` for Rust changes. CI runs only the first two.
- Push, open PRs or comment only when the human asks. Say what you didn't test.
- Never run `npm version`: it pushes and publishes a release.
- Keep PR descriptions short.
- Before your own PR that changes code, have one fresh agent review it, once.
  Give it the goal and the diff, not a checklist or your conclusions. It only
  reads and starts no other agents. Reproduce a finding before you fix it.
