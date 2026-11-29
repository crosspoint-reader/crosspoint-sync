# Reader Settings Sync Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Show and edit a connected reader's settings in the app, save portable settings to the signed-in account, and manually apply compatible settings to another reader.

**Architecture:** The app calls firmware `/api/settings` directly over its existing Tauri HTTP transport. A versioned, validated snapshot lives in one server row per `users.id`. A client-side matcher compares saved settings with the target's live descriptors before any write.

**Tech Stack:** React 19, Tauri HTTP plugin, Hono, SQLite migrations, Vitest.

**Spec:** `docs/superpowers/specs/2026-11-28-reader-settings-sync-design.md`

## Global Constraints

- No automatic apply; require a preview and a final tap.
- No raw `settings.json`, Wi-Fi credentials, passwords, tokens, device IDs, or arbitrary firmware keys in the server snapshot.
- Reader settings remain available to guests while account save/apply requires sign-in.
- Existing uncommitted changes are unrelated and must be preserved.

## Review Focus

- Target enum options reordered: apply by label, not source index; Task 2 tests it.
- Missing setting or source option on target: skip with reason; Task 2 tests it.
- Stale or disconnected reader during apply: refetch and report failure/partial result; Task 4 tests it.
- Malicious snapshot JSON with unknown or sensitive key: reject at server; Task 1 tests it.
- Older version-1 account archive without snapshot: import as empty; Task 1 tests it.

---

### Task 1: Account snapshot storage and API

**Files:** Create `migrations/0058_reader_settings_snapshot.sql`, `src/models/reader-settings.ts`, `test/reader-settings.test.ts`; modify `src/routes/v1/me.ts`, `src/routes/account.ts`, `src/models/account-data.ts`, `docs/API.md`.

**Interfaces:** `validateSnapshot(input: unknown): ReaderSettingsSnapshot | null` returns a bounded version-1 object or null; `GET /api/v1/account/reader-settings` returns `{snapshot:null}` or `{snapshot,source_device,firmware_family,firmware_version,saved_at}`; `PUT` accepts `{snapshot,source_device,firmware_family,firmware_version}` and replaces one row atomically. Keys are restricted to an explicit portable allowlist and values to finite primitives with enum labels. No-store headers on both routes.

- [ ] Write failing server tests for auth isolation, unknown/sensitive key rejection, valid save/read/replace, size bounds, account data deletion, account export/import, and older archives.
- [ ] Run `npm test -- --run test/reader-settings.test.ts`; confirm failure.
- [ ] Add model, migration, routes, deletion, archive compatibility, and API documentation.
- [ ] Run `npm test -- --run test/reader-settings.test.ts` and `npm run build`; confirm pass.

### Task 2: Firmware adapter and compatibility matcher

**Files:** Modify `app/src/device.js`; create `app/src/readerSettings.js`, `app/src/readerSettings.test.js`.

**Interfaces:** `listReaderSettings(base)` fetches and validates firmware descriptors; `updateReaderSettings(base, patch)` posts JSON and checks status. `makeSnapshot(settings)` returns `{version:1,settings:[{key,type,value,option?}]}` and omitted count. `planSettingsApply(snapshot, target)` returns `{patch,apply,skipped}` with per-key reasons. Preserve source enum labels; compare against target labels, numeric bounds/step, and type. The portable allowlist matches Task 1.

- [ ] Write failing matcher tests for reordered enums, missing options/keys, type mismatch, numeric bounds/step, changed values, and sensitive exclusions; adapter tests for HTTP errors and invalid JSON.
- [ ] Run `npm --prefix app test -- --run src/readerSettings.test.js`; confirm failure.
- [ ] Implement the adapter and matcher.
- [ ] Run `npm --prefix app test -- --run src/readerSettings.test.js`; confirm pass.

### Task 3: Connected reader settings screen

**Files:** Create `app/src/ReaderSettings.jsx`, `app/src/ReaderSettings.test.jsx`; modify `app/src/Send.jsx`, `app/src/App.jsx`, `app/src/Settings.jsx`, `app/src/api.js`.

**Interfaces:** Send's connection state and signed-in `session` reach `ReaderSettings`; `api.readerSettings(s)` and `api.saveReaderSettings(s, payload)` use the new account routes. The screen renders firmware categories and supported controls, single-key changes, read-back, loading/unsupported/offline states, and a signed-in **Sync settings** action.

- [ ] Write failing UI tests for connected settings, guest local edit, unsupported endpoint, save action, and sign-in gating.
- [ ] Run `npm --prefix app test -- --run src/ReaderSettings.test.jsx`; confirm failure.
- [ ] Add navigation, screen, firmware controls, API methods, and updated account export copy.
- [ ] Run the targeted test and `npm --prefix app run build`; confirm pass.

### Task 4: Manual apply preview and result

**Files:** Modify `app/src/ReaderSettings.jsx`, `app/src/ReaderSettings.test.jsx`.

**Interfaces:** Fetch target settings again when opening preview and immediately before applying; show applied/skipped rows, reasons and hardware warning. Apply only `planSettingsApply(...).patch` after final tap; read back and report matches/mismatches, retaining the snapshot.

- [ ] Write failing UI tests for manual preview, skip reasons, no automatic write, connection loss, and partial firmware update.
- [ ] Run the targeted test; confirm failure.
- [ ] Implement preview, confirm, write, and read-back result.
- [ ] Run targeted tests and app build; confirm pass.

### Task 5: Integration and reader software notes

**Files:** Modify `app/README.md`, `docs/API.md`; update earlier files only for defects found in integration.

- [ ] Document File Transfer requirement, unsupported older firmware, guest behavior, compatible settings policy, and optional firmware metadata improvement.
- [ ] Run server tests, app targeted tests, `npm run build`, and `npm --prefix app run build`.
- [ ] Review the diff against the spec, preserve unrelated worktree changes, and report device hardware testing as outstanding if no reader is available.
