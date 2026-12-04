# CrossPaper Clipping Attribution Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Credit uniquely matched CrossPaper clippings to their article or Kagi story across sharing and supported connector highlights, entirely in crosspoint-sync.

**Architecture:** Snapshot the normalized article text and source details for each EPUB actually served, indexed by the reader's sampled binary and filename hashes and deduplicated by full EPUB and source SHA-256 hashes, for 14 days. On clipping ingestion, persist attribution only for a substantial, unique match, then use that stored source in presentation and connector output.

**Tech Stack:** TypeScript, Hono, SQLite migrations, Vitest, React app.

**Spec:** `docs/superpowers/specs/2026-12-01-crosspaper-clipping-attribution-design.md`

## Global Constraints

- No reader firmware or clipping sync protocol changes.
- Match only a known delivered CrossPaper EPUB; never credit by chapter title or spine alone.
- Keep matching snapshots for at most 14 days; preserve a verified source on the clipping afterward.
- Kagi credit is “Kagi News” plus its category, never a linked original publisher.
- Keep the edition as the book in book-based connectors and preserve personal notes.
- Ordinary book clippings must keep the same API shape, card/text, Micro.blog post, and connector payload; no `source` property for them.
- Do not commit or push without the user's explicit approval.

## Review Focus

- A short or repeated quote must fall back to CrossPaper (Task 2 test).
- Two versions of today's edition under one filename hash must not credit the wrong article (Task 1 and 2 tests).
- A normal book with matching quote text or a colliding filename must keep exactly the same API, share, and connector output as before (Tasks 2–4 tests).
- Feed removal or Kagi snapshot pruning before clipping sync must not lose a still-valid delivery snapshot (Task 1 test).
- An edited clipping must not keep an unrelated prior source, while a metadata-only update must preserve it (Task 2 test).

---

### Task 1: Capture served edition source snapshots

**Files:** Create `migrations/0059_crosspaper_attribution.sql`, `src/models/crosspaper-attribution.ts`; modify `src/models/newspaper.ts`, `src/models/newspaper-kagi.ts`, `src/routes/v1/newspaper.ts`; test `test/newspaper.test.ts`, `test/crosspaper-attribution.test.ts`.

**Interfaces:** `recordCrossPaperDelivery(db: DB, userId: number, date: string, filename: string, epub: Buffer, articles: AttributedIssueArticle[], deliveredAt: number): void`; `AttributedIssueArticle` adds stable `sourceKey`, `sourceKind`, feed name and optional Kagi category to `IssueArticle`; `binaryDocumentId(epub: Buffer): string` hashes 1024-byte chunks at offsets `0, 1024, 4096, …, 1073741824`; `filenameDocumentId(filename: string): string` is MD5 of basename.

- [x] Write tests proving the recorded binary hash matches the reader algorithm; direct and OPDS downloads record their exact article order, preserve separate versions, and retain source data after feed deletion.
- [x] Run the new tests and confirm failure.
- [x] Add the indexed delivery table with compressed normalized article snapshots, 14-day pruning, and source keys from `news_articles.id` or `(issue, Kagi snapshot index)`; call `recordCrossPaperDelivery` immediately after EPUB creation in the shared download route.
- [x] Run targeted newspaper and attribution tests.

### Task 2: Match and persist source at clipping ingestion

**Files:** Modify `migrations/0059_crosspaper_attribution.sql`, `src/models/crosspaper-attribution.ts`, `src/routes/v1/clippings.ts`, `src/routes/kosync.ts`, `src/models/merge.ts`, `src/models/account-data.ts`, `src/routes/account.ts`; test `test/clippings.test.ts`, `test/crosspaper-attribution.test.ts`, `test/account-data.test.ts`.

**Interfaces:** `matchCrossPaperSource(db: DB, userId: number, document: string, quote: string, chapter: string, spine: number, at: number): CrossPaperSource | null`; `reconcileCrossPaperClippings(db: DB, userId: number, document: string, at: number): string[]` runs after document metadata arrives; `CrossPaperSource` has `kind`, `title`, `feed`, optional `category` and `url`; `sourceFromClipping(row): CrossPaperSource | null`. The minimum quote is 40 normalized characters and six words. Filename-mode matches require matching CrossPaper edition metadata plus compatible chapter title or spine within a candidate served version, since firmware uploads clippings before metadata on first sync.

- [x] Write failing tests for unique and ambiguous text, changed edition order, filename collisions, metadata arriving after the clipping, an ordinary book with the same quote, unknown or expired hashes, update preservation/clearing, export/import, and data wipe.
- [x] Run targeted tests and confirm failure.
- [x] Add nullable provenance columns to clippings; resolve on PUT using the incoming document before alias resolution, reconcile after `saveDocumentMetadata`, and include `source` only for verified CrossPaper clippings in the hub and per-document responses. Preserve columns through merged clipping views and account data workflows.
- [x] Run targeted clipping, account data, and attribution tests.

### Task 3: Use source in app sharing

**Files:** Create `app/src/crossPaperAttribution.js`, `app/src/crossPaperAttribution.test.js`; modify `app/src/Book.jsx`, `app/src/Clippings.jsx`, `app/src/shareCard.js`; test `app/src/Book.test.jsx`, `app/src/Clippings.test.jsx`.

**Interfaces:** `crossPaperCredit(source): string` formats article title, feed or Kagi category, and “via CrossPaper”; existing `renderCard` accepts optional source credit without changing ordinary book cards.

- [x] Write failing app tests for credited share metadata, Markdown export, Kagi category, and unchanged ordinary book share output.
- [x] Run targeted app tests and confirm failure.
- [x] Render the source under the quote and in share metadata, and use the same formatter for Markdown and copy/share text.
- [x] Run targeted app tests.

### Task 4: Use source in Micro.blog and connector highlights

**Files:** Modify `src/connectors/microblog-clippings.ts`, `src/connectors/fanout.ts`, `src/connectors/types.ts`, `src/connectors/readwise.ts`, `src/connectors/readwise-reader.ts`, `src/connectors/hardcover.ts`, `src/connectors/bookorbit.ts`, `src/connectors/seekquel.ts`, `src/connectors/readest.ts`; test `test/microblog-clippings-post.test.ts`, `test/connectors.test.ts`, `test/connectors-more.test.ts`, `test/readwise-reader.test.ts`, `test/readest.test.ts`, `test/seekquel.test.ts`.

**Interfaces:** Add optional `source?: CrossPaperSource` to highlight events; format per-highlight credit without overwriting notes or changing the edition's book identity.

- [x] Write failing tests for RSS credit in Micro.blog posts and Readwise payloads, plus ordinary book payloads and personal notes.
- [x] Run those tests and confirm failure.
- [x] Include source in live and published Micro.blog passage snapshots and in fan-out/backfill; map credit to chapter, note, or entry fields only where the destination accepts it.
- [x] Run targeted connector and Micro.blog tests.

### Task 5: Final verification and review

**Files:** No new product files; update the plan checkboxes as work completes.

- [x] Run server TypeScript build and the full server tests with Node 24 at the default Vitest settings.
- [x] Run app tests and build; run `git diff --check`.
- [x] Review the full diff against the spec and check source retention, hash matching, and fallback paths. Keep all changes uncommitted and unpushed pending explicit approval.
