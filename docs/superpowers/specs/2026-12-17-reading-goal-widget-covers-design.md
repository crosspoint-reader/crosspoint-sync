# Reading goal widget covers

## Intent
Bring the smaller upstream reading goal tile's recent book cover treatment to the iOS and Android yearly goal widgets. Make progress readable at a glance while showing recently finished books where space permits.

## Design
Use the existing yearly goal response's `recent_finished` list, ordered newest first, and match its document IDs to book cover URLs. Publish at most three small, compressed cover images with the widget snapshot. Both native providers refresh those images from the server and retain the last snapshot while offline. On compact widgets, show one cover; on larger widgets, show up to three. Missing covers leave the existing goal text and progress usable. Do not change the ordinary reading or streak widget layout.

## Approaches
Considered adding cover URLs to the goal API, storing separate native image files, and embedding small goal images in the existing widget snapshot. The embedded approach uses the current app to native bridge and snapshot locking, while limiting image size to fit widget transport. The user approved this approach in conversation.

## Constraints
The current reading cover cache and session boundary remain intact. A sign out must remove goal images. A changed book or cover URL must not show an old image. The goal widget remains usable without network or cover data.
