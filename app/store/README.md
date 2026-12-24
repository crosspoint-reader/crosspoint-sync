# Store assets

Makes the Google Play and App Store images from the real app UI:

```sh
cd app/store
npm install
node make-assets.mjs [out-dir]   # default: app/store/out
```

Output:

| Files | Size | For |
|---|---|---|
| `phone-*.png` | 1080x1920 | Play phone screenshots |
| `tablet-7in-*.png` | 1080x1920 | Play 7-inch tablet |
| `tablet-10in-*.png` | 2560x1440 | Play 10-inch tablet |
| `iphone-6.9in-*.png` | 1320x2868 | App Store iPhone 6.9", only with `IPHONE_SHOTS` |
| `iphone-6.3in-*.png` | 1206x2622 | App Store iPhone 6.1" and 6.3", only with `IPHONE_SHOTS` |
| `ipad-13in-*.png` | 2064x2752 | App Store iPad 13" |
| `iphone-duo-*.png` | 1398x2034 | App Store iPhone Duo (outer display), only with `DUO_SHOTS` |
| `feature-graphic.jpg` | 1024x500 | Play feature graphic |
| `appstore-header.png` | 3840x1646 | App Store product page header (iOS 27+) |
| `appstore-search.png` | 3840x2560 | App Store search result card (iOS 27+) |
| `appstore-*-logos.png` | same | The same two placements with the services it syncs to |
| `icon-512.png` | 512x512 | Play app icon |
| `og.jpg` | 1200x630 | Link preview image, also written to `assets/og.jpg`, only with `IPHONE_SHOTS` |
| `landing-*.png` | 1.5x | Landing page art, also written to `assets/landing/*.webp`, only with `IPHONE_SHOTS` |

It needs Google Chrome, ImageMagick (`magick`), `npm install` already run in the repo root and in `app/`, and ports 1430, 8798 and 8799 free. A run takes about two minutes.

## How it works

1. It starts a throwaway sync server on an empty database and seeds it with ten public-domain books: progress, statuses, reading dates, highlights, a device stats snapshot, a few weeks of reading history, and Hardcover and Readwise Reader links. Covers are Project Gutenberg's scans, fetched and upscaled on each run.
2. It starts a stand-in for a CrossPoint X3's Wi-Fi file server, so the Send screen shows a connected reader.
3. It serves `app/` with Vite and opens it in Chrome as the native app would look. Requests to sync.crosspointreader.com and crosspoint.local are rerouted to the stand-ins, so the screens show the hosted server name.
4. It captures each screen at phone and tablet sizes, then frames the captures with `frame.html`: a caption, a device bezel, and sometimes an enlarged callout cropped from the same capture.

Everything shown is the real UI with sample data. Spotify is filtered out of the connectors list, since it's in beta and kept out of store materials.

## iPhone Duo

The Duo set uses screenshots of the real app in the iPhone Duo simulator, folded. `DUO_SHOTS=<dir> node make-assets.mjs` places `duo-library.png`, `duo-book.png`, `duo-stats.png`, `duo-clippings.png`, `duo-send.png` (the Reader tab) and `duo-settings.png` (Settings, Connected services) from that folder. Without `DUO_SHOTS` the set is skipped.

Each one is a 1398x2034 simulator screenshot put in Sim Screener's "iPhone Duo (Outer Closed)" portrait frame on a transparent background, then trimmed to the device with `magick in.png -trim +repage out.png` (1531x2138). The enlarged cards are measured in those pixels: `DUO_CARDS`.

## iPhone and website

The App Store iPhone sets and the website show the real app on real iPhones, never the web version. `IPHONE_SHOTS=<dir> node make-assets.mjs` makes only those, from screenshots of the app in the simulator with this sample data: `library.png`, `book.png`, `clippings.png`, `stats.png`, `send.png` (the Reader tab, with Sync books on) and `settings.png` (Settings, Connected services) on iPhone 18 Pro Max, and `read.png`, a book open to two pages on an unfolded iPhone Duo.

The script closes its sample server when it ends, so keep one running with the same seeding code and sign the simulator's app in to it.

Frame and trim them like the Duo's, in Black and Night Sky. The enlarged cards are measured in those pixels: `IPHONE_CARDS`.

## Changing things

- Captions and which screen uses which layout: `CAPTIONS`, `SETS` and `IPHONE_FRAMES` in `make-assets.mjs`.
- Layouts: `layouts` in `frame.html`.
- Enlarged cards: `CARDS` names each one by its screen and a text on it, and the script finds the card on the page. It stops with an error if a card is missing or runs off the screen. `DUO_CARDS` and `IPHONE_CARDS` are measured by hand. `KEEP_RAW=1` keeps the raw captures.
- Sample data: `BOOKS` and `CLIPPINGS`.
