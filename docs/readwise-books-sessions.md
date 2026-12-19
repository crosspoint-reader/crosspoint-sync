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

## Review a held session

Check the Reader card and your Books session history before making corrections. Each queued session retains its original destination and timing. CrossPoint checks for overlapping sessions and accepts a single unclaimed exact match. A lost response triggers further checks only. An ambiguous result, a changed span or an uncertain send with no match stays held. A partial lookup defers delivery until a complete check succeeds. The worker checks up to five pages of 1,000 records per lookup.

Uploads use ebook progress and the Readwise profile time zone. They do not publish to the feed, mark a book complete or attach device information.
