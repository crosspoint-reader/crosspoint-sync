# Reading Goal Widget Covers Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Show recent finished book covers on iOS and Android yearly goal widgets.

**Architecture:** Match recent finished IDs to book cover URLs. Place up to three small base64 cover images in the existing widget JSON. Native refreshes update that list and native views render it according to available size.

**Tech Stack:** React/Vitest, SwiftUI/WidgetKit, Kotlin/RemoteViews.

**Spec:** `docs/superpowers/specs/2026-12-17-reading-goal-widget-covers-design.md`

## Global Constraints

- Preserve the current reading and streak widget behavior.
- Never show an image from a different account, book, or URL.
- Keep goal progress readable when covers cannot load.

## Review Focus

- A missing or failed cover download leaves goal text visible.
- A year change discards prior year covers.
- Sign out removes all goal images.
- Cover images arrive newest first and are capped at three.
- The snapshot stays small enough for the native bridge.

---

### Task 1: App snapshot

**Files:** Modify `app/src/widget.js`; test `app/src/widget.test.js`.

**Interfaces:** Produce `goal_covers: [{document, cover_url, image}]` in newest-first order, with `image` a small base64 PNG.

- [x] Write a failing test for matching, order, cap, year, and clearing.
- [x] Run the widget test and observe the expected failure.
- [x] Implement cover selection and image conversion in `widget.js`.
- [x] Run the widget tests and confirm passing.

### Task 2: Native refresh and views

**Files:** Modify `ReadingMetrics.swift`, `CrossPointWidget.swift`, `ReadingWidget.kt`, and Android widget layout.

**Interfaces:** Read and update `goal_covers` while retaining per-image identity and graceful missing-cover fallback.

- [x] Add a Rust snapshot identity test; native toolchains cannot run it here.
- [x] Implement iOS and Android refresh of goal images.
- [x] Render one cover in compact size and up to three in larger sizes.
- [x] Attempt platform builds and inspect the result: Xcode stops at missing `cargo`, Gradle at unsupported Java 27.

### Task 3: Verify

**Files:** No additional production files.

- [x] Run focused tests, the available app test suite, and platform build checks.
- [x] Review the diff for unrelated changes and report any unverified platform behavior.
