# CrossPaper clipping attribution

## Intent

Credit the article or Kagi News story behind a CrossPaper clipping while retaining “via CrossPaper.” Do this entirely in crosspoint-sync; the reader firmware and clipping sync payload stay unchanged. CrossPaper is primarily a daily edition, so matching within 14 days is sufficient.

## Goals and limits

- Attribute a clipping from a saved page or RSS item to its article and feed, or a Kagi summary to Kagi News and its category.
- Show verified attribution in the clipping UI, share cards and share text, Markdown export, and Micro.blog posts. Carry it into connector highlight fields where the destination can represent it while keeping the CrossPaper edition as the book.
- Keep the CrossPaper edition as the book for book-based services; put article credit on the highlight when their API permits it.
- Fall back to “CrossPaper” for an unknown edition, a short or altered quote, multiple possible articles, or a clipping synced after the matching window. Never assign credit from a shortened chapter title or mutable spine position alone.
- For Kagi summaries, credit “Kagi News” and its category, not any linked original publisher.
- Keep ordinary book clippings unchanged. Do not rewrite already-published social posts solely to backfill old clippings.
- Ordinary books must keep their current labels, share cards, Micro.blog content, and connector payloads even when their quote text resembles a CrossPaper article. Omit the optional `source` field entirely for them.
- Do not retain article bodies beyond the existing 14-day window for this feature.

## Constraints found in the code

Today’s EPUB can change as articles are added. The reader sends a document hash, quote text, spine index, and chapter title, but no article ID; the chapter title is shortened to 48 bytes. The server blanks old article content and removes Kagi issue snapshots after 14 days. Removing a feed can delete article rows sooner. A downloaded EPUB can therefore differ from the current edition, and current article tables alone are not a safe source for delayed matching.

## Approaches

1. **Selected: server-only quote matching against the served edition.** When crosspoint-sync delivers an EPUB, retain a 14-day, per-user record of the document identity and each included article’s normalized text and source details. On clipping sync, credit only a unique, sufficiently substantial match within that known edition. This needs no firmware change; some clippings fall back to “CrossPaper.”
2. **Rejected: article ID in reader clipping data.** This would be more reliable for every quote and arbitrarily late sync, but requires a reader firmware and local clipping format change, which the user wants to avoid.
3. **Rejected: current issue title/spine lookup.** A shortened title or changed article order can silently credit the wrong source.

## Design

1. **Capture each delivered EPUB.** At the existing direct-download and OPDS routes, record a 14-day, per-user snapshot of the articles that actually went into that EPUB: normalized readable text, article/story title, feed name or Kagi category, original URL when applicable, and issue date. Keep a stable source key for duplicate detection: `news_articles.id` for saved pages and RSS, and issue date plus snapshot index for Kagi (whose stories all carry the same generic URL). Associate the snapshot with the reader’s sampled content hash and filename hash; use full hashes of both EPUB bytes and source details internally, so distinct versions remain even when the EPUB bytes are identical but article URLs differ. Prune at startup, hourly, and on new deliveries. Do not retain whole EPUB files.
2. **Match on ingestion.** Only try attribution when a clipping’s authenticated user and document hash identify a recorded CrossPaper delivery. Normalize the quote and article text consistently (Unicode and whitespace, including soft hyphens) and require a substantial exact substring, with a conservative minimum length. Dedupe repeated versions by stable source key and accept attribution only when one distinct source matches across all candidate versions; conflicting source details for one key also fall back. Check ambiguity before using chapter or spine as corroboration. A filename-based hash is weaker: require metadata with the exact edition title, author `CrossPoint`, and the served filename, the companion app’s `CrossPaper Mon D YYYY - CrossPoint.epub` rename, or the served file size. An unchanged filename hash needs a compatible chapter-title prefix or spine position. A renamed or optimized EPUB whose hash differs needs both. Reader clipping sync may precede metadata upload, so defer filename-mode attribution and reconcile after metadata arrives; until then the clipping keeps the CrossPaper fallback. If metadata is never sent, leave it unattributed. A missing match, several matches, failed corroboration, an unknown hash, or an expired snapshot leaves provenance empty. Neither chapter title nor spine position decides a match alone.
3. **Persist the result.** Copy the verified source details into the clipping row at ingestion so it remains attributed after the 14-day snapshot expires. On a later update with unchanged quote, keep the source; if the quote changes, rematch or clear it. Deferred matching advances clipping revision and update time so app delta requests see the result. Preserve provenance through merged aliases and account export/import. Expose it as a structured optional `source` object in clipping API responses; omit it from reader-format responses. Account deletion and data wipe remove both clipping provenance and temporary snapshots.
4. **Present and sync it.** Use a CrossPaper-specific attribution formatter only when the clipping has a verified source. Ordinary book formatting and payload construction must take their existing path unchanged. Use the formatter for the app’s share card/text and Markdown export and for Micro.blog content. Attribute Kagi summaries to Kagi News and category, never to linked original publishers. Put article credit in each connector’s supported per-highlight field, preserving personal notes and the edition’s book identity. When deferred matching occurs, update only pending or never-sent connector highlights; do not resend completed highlights or update an existing Micro.blog post solely for credit. If a destination has no suitable field, keep its current payload rather than inventing book-level metadata.
5. **Compatibility.** Older clippings and EPUBs with no recorded delivery continue to show CrossPaper. No reader protocol or firmware change is needed. The presence of a source object never changes clipping identity or syncing behavior.

## Verification

- Generate two versions of one day’s EPUB and verify a quote from the first still matches the correct article after the second adds or reorders articles.
- Verify binary and filename document IDs, OPDS and direct downloads, metadata arriving after clipping sync, filename collisions and version changes, short or duplicated quotes, Unicode/whitespace variations, and ordinary book hashes.
- Verify Kagi category credit, feed removal, 14-day pruning and late-sync fallback, clipping updates and merges, export/import, and data wipe.
- Verify share cards/text, Markdown, Micro.blog, and supported connector highlight fields; compare ordinary book clipping output before/after with an exact unchanged-output assertion.

## Remaining implementation calls

Choose the exact conservative quote-length threshold and field mapping per connector from tests and destination contracts. These choices do not change the fallback rule or require firmware work.
