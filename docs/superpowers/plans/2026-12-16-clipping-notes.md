# Clipping Notes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add and edit clipping notes in the web and mobile app.

**Architecture:** A note-only API mutation updates a clipping with revision checks. A shared sheet drives both clipping views, and the API client updates saved offline copies.

**Tech Stack:** Hono, SQLite, React, Vitest.

**Spec:** `docs/superpowers/specs/2026-12-16-clipping-notes-design.md`

## Global Constraints

- Note limit: 4096 UTF-8 bytes.
- Do not fan out a generic highlight event for a local note edit.

## Review Focus

- Empty note clears an existing note.
- Old revision rejects a conflicting edit.
- A merged alias clipping remains editable.
- A successful edit updates both cached clipping views.
- A failed edit leaves the sheet open with its text intact.

---

### Task 1: Note mutation

**Files:** `src/routes/v1/clippings.ts`, `test/clippings.test.ts`

**Interfaces:** `PATCH /api/v1/clippings/:document/:id` with `{ note: string | null, revision: number }`, returning `{ note, revision }`.

- [x] Add tests for create, edit, clear, stale revision, oversized note, merged alias, and no connector queue change.
- [x] Run the focused test to see the failure.
- [x] Implement the note-only update and revision bump.
- [x] Run the focused test to see it pass.

### Task 2: App API and editor

**Files:** `app/src/api.js`, `app/src/ClippingNoteEditor.jsx`, `app/src/Book.jsx`, `app/src/Clippings.jsx`, app tests.

**Interfaces:** `api.saveClippingNote(session, document, id, note, revision)`; shared editor accepts a clipping and onDone callback.

- [x] Add tests for the app API cache behavior and both clipping views.
- [x] Run the focused tests to see the failure.
- [x] Implement the shared sheet, action labels, and cache updates.
- [x] Run focused tests and builds, then inspect the diff.
