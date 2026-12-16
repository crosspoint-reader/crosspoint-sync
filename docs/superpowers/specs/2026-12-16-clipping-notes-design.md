# Clipping note editing

## Intent
Let readers add, change, and remove the existing note attached to a clipping from the web and mobile app. The note should appear immediately in both clipping views and exports.

## Approaches
- Selected: a dedicated authenticated note update endpoint plus a shared editor in the app. It changes only the note and preserves the clipping's text and position.
- Rejected: reuse the reader's full clipping PUT, because the all-books view lacks required position fields and a full write could overwrite reader data.
- Deferred: external service edits. Their update behavior differs, and an apparent generic resync could create duplicate highlights.

## Behavior
- Show **Add note** for an empty note and **Edit note** for an existing one in the all-books and per-book views. Allow clearing an existing note.
- Save a note of at most 4096 UTF-8 bytes; reject invalid or stale edits. Update the visible clipping and both offline cache views after success so a failed refresh does not revive the old note.
- Explain in the editor that app edits do not appear on the reader. Do not enqueue connector highlights as part of this local edit; service updates need a separate capability-aware flow.
- Keep reader-originated clipping sync behavior intact; a later reader upload with no note preserves the edited note.
