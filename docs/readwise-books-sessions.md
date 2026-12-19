# Upload KOReader sessions to Readwise Books

Uploads start off. Keep the CrossPoint KOReader add-on installed.

1. Finish reading and sync your old session uploader one last time. Disable its session uploads.
2. In Settings, open Readwise Reader. Link it if needed. Use a token with Reader and Books access. Replace tokens only for the same Readwise account. Relinking preserves the export history and Books IDs and requires fresh opt-in.
3. While no session is open, choose a local date and time at or after the last uploaded session ended. Turn on **Upload reading sessions to Readwise Books**. Both APIs are checked.
4. Read a matched book, sync KOReader and wait more than five minutes after the last page timer ends. Allow another background poll, normally every five minutes. Check Books for one session, then sync again and check for duplicates.

Only sessions starting strictly after the cutover qualify. A session crossing it is skipped. The first queued export locks the cutover. Switching uploads off pauses delivery. When resumed, eligible sessions recorded during the pause can still upload. Books access errors pause uploads independently of Reader progress and highlights.

## Resolve a missing match

The worker looks for a unique title and author in your Books library, first using the Reader match, then KOReader metadata. Deleted Books entries are ignored. Unresolved documents appear on the Reader card. No Books entries are created.

Using the same authentication as other connector routes, send
`PUT /api/v1/connectors/readwise-reader/books-matches/<document>`
with a JSON body such as `{"book_id":12345}`. Use the document hash shown on the card and the numeric ID from the [Books API](https://readwise.io/books_api). CrossPoint verifies access. Send `{"book_id":null}` to clear the mapping and allow automatic matching again. Reader matches are independent. Changing a mapping affects only future export rows.

The card lists up to ten Books issues. For books with synced progress, request `GET /api/v1/connectors/readwise-reader/review` with the same authentication. Find the title in `books` and use its `document` value. Pass the URL-encoded `next` value as `?cursor=...` until there are no more pages. For a history-only book, use its KOReader MD5 from the history export.

## Review a held session

Check the Reader card and your Books session history before making corrections. Each queued session retains its original destination and timing. CrossPoint checks for overlapping sessions and accepts a single unclaimed exact match. A lost response triggers further checks only. An ambiguous result, a changed span or an uncertain send with no match stays held. A partial lookup defers delivery until a complete check succeeds. The worker checks up to five pages of 1,000 records per lookup.

Uploads use ebook progress and the Readwise profile time zone. They do not publish to the feed, mark a book complete or attach device information.

## Replace or roll back a library

Importing an account archive turns off Books uploads and clears destination matches and unsent work. The server keeps evidence of possible remote writes to prevent duplicates. Verify your cutover before opting back in.

Before rolling back to a server without Books support, disable uploads. Defer **Replace existing data** until you upgrade again. If you already replaced the library on an older server, export the current library and repeat Replace on a Books-aware server before re-enabling uploads. This clears stale mappings and pending deliveries.

If you need to erase local account data, use **Clear reading data** on a Books-aware version before downgrading. Older servers leave Books session times, progress, mappings and settings behind when clearing data while keeping the account. If you already cleared data on an older server, upgrade and repeat the clear before restoring any data. Clearing local data cannot remove sessions already sent to Readwise.
