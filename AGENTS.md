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
- A new table with reading data also needs `src/models/merge.ts` (merged books),
  `deleteKosyncUserData` (clearing data) and `ACCOUNT_TABLES` (older exports must
  still import). Leave history imported from services, caches, queues and secrets
  out of `ACCOUNT_TABLES`.
- A bug fix needs a test that fails without it.
- Run `npx tsc --noEmit`, `npm test` and `npm test --prefix app`, and `cargo test`
  in `app/src-tauri` for Rust changes. CI runs only the first two.
- Push, open PRs or comment only when the human asks. Say what you didn't test.
- Never run `npm version`: it pushes and publishes a release.
- Keep PR descriptions short.
- When your code changes are done and before you open a PR, start one new agent
  to review them. Ask it two things: what can go wrong, and can this be slimmer?
  Give it only the goal and the diff, not your own opinion or a checklist. Tell
  it to only read and not to start other agents.
- Check that a finding is real before you fix it. Don't start another review
  after the fixes, just run the tests again.
- Bot review comments: check each one in the code and ask if it's really needed.
  It can be true and still not worth a fix. Then tell the human why in a sentence.
