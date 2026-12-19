# crosspoint-sync

A free KOReader sync server with highlights, reading stats and a phone app. Sync reading progress,
highlights and stats from [KOReader](https://koreader.rocks) on Kobo, Kindle, PocketBook, Boox and Android,
or from [CrossPoint / CrossInk](https://github.com/crosspoint-reader) and Xteink stock (Licorice) readers, to your phone, the web, and
services such as Hardcover, Readwise, Audiobookshelf, BookFusion, Readest and Spotify. Use the hosted
service at [sync.crosspointreader.com](https://sync.crosspointreader.com) or self-host it with one Docker image.

Point your reader at it by changing only the sync server URL. The [companion app](app/README.md) (iOS, Android
and web) shows your library, stats and clippings, and browses OPDS catalogs. On CrossPoint and CrossInk readers
it also sends books, fonts, sleep screens and plugins over Wi-Fi.

- **100% KOSync-compatible.** Point stock KOReader or current CrossPoint firmware at it by changing
  only the sync-server URL. Same accounts, same auth, same endpoints as `sync.koreader.rocks`.
- **Not progress-only: highlights and stats from KOReader too.** The
  [CrossPoint Sync KOReader plugin](#koreader-reading-statistics-plugin) uploads highlights, notes,
  bookmarks and your full reading history after each progress sync. They show up in the app
  (pages per week, streaks, searchable highlights) and in linked services like Readwise.
- **Better multi-device sync.** Progress is stored per device and the newest position wins, fixing
  the ping-pong you get with stock kosync servers.
- **Server-side service connectors.** Link services such as Hardcover, Micro.blog, Audiobookshelf, Jellyfin, BookOrbit, Readwise Reader, Seekquel, Screvi, and Readest once; readers continue speaking standard KOSync while the server updates external reading state.
- **Readwise Reader progress.** Link **Readwise Reader** in Settings, sync a book from your device, and check its match under the book’s **Connected services** (you can select the matching Reader document manually; only EPUB documents in Reader are matched). Reading percentages sync both ways; finishing on your device also archives the Reader document. Clippings are added as highlights on the matched Reader document, so they land in the same Readwise book as highlights made in Reader. Clippings on a book with no Reader match still reach Readwise, as a separate book; choose **Don't sync this book** to keep them out. **Sync now** queues eligible local books, not your entire Reader library. Library files and Reader highlights are not imported. Position matching across readers is approximate, and Reader’s API cannot update PDF reading positions. Newer Reader updates are preserved; use the book’s **Sync now** to pull them.
- **BookOrbit on demand.** Reader progress requests fetch the matched book’s latest progress and highlights. On a book’s page, **Connected services → BookOrbit → Sync now** pulls before queueing outbound updates and refreshes that book’s reading history. BookOrbit has no periodic polling; reading-session uploads trigger delivery directly.
- **Lossless CrossPoint sync.** An extended API carries the full CrossPoint position (spine,
  paragraph, anchor, page hints), not just a lossy xpath + percentage.
- **Bookmarks, clippings, and reading stats.** Delta sync with tombstones for bookmarks and
  clippings; per-device reading-stats snapshots with a server-side combined view (streaks included).
- **KOReader stats plugin.** Reading history uploads after normal KOSync progress pushes.
  See [installation and setup](#koreader-reading-statistics-plugin).
- **One codebase, one runtime.** A single Node + SQLite server in one Docker image. The hosted
  service and self-hosted installs run the exact same thing. No native dependencies (uses Node's
  built-in `node:sqlite`).

The full wire contract is in [docs/API.md](docs/API.md). Step-by-step guides for KOReader users
(phone sync, highlights, stats, Hardcover, Readwise, Audiobookshelf, Raspberry Pi) are at
[sync.crosspointreader.com/guides](https://sync.crosspointreader.com/guides).

Not to be confused with the "CrossPoint Sync" Wi-Fi file-transfer app for Xteink readers
(crosspointsync.com), which is a separate project.

## Run it

### Docker

Published images support `linux/amd64` and `linux/arm64` (including Raspberry Pi
running a 64-bit OS). Docker automatically selects the matching architecture.

```sh
docker run -d --name crosspoint-sync \
  -p 8080:8080 \
  -v crosspoint-data:/data \
  -e TOKEN_ENC_KEY=<output of openssl rand -hex 32> \
  ghcr.io/crosspoint-reader/crosspoint-sync:main
```

`TOKEN_ENC_KEY` is optional. Without it, sync works but linking services (Hardcover,
Micro.blog, etc.) is disabled. Generate it once with `openssl rand -hex 32` and keep it:
changing it later makes saved service logins unreadable, and they must be linked again.

Or from a checkout: `docker compose up -d` uses the published image from
`docker-compose.yml`.

For local image builds from the checkout, use:

```sh
docker compose -f docker-compose.dev.yml up -d --build
```

For localhost testing with connector credentials, Docker can forward requests
from a bridge address instead of a loopback address. Put your persistent
`TOKEN_ENC_KEY` in `.env`, then run:

```sh
HOST_BIND=127.0.0.1 HOST_PORT=8081 ALLOW_HTTP_LOCALHOST=true \
  docker compose -f docker-compose.dev.yml up -d --build
```

Open `http://localhost:8081/app/`. This opt-in allows credential entry over HTTP
only for localhost URLs; keep the host port bound to `127.0.0.1`. For `docker run`,
use `-p 127.0.0.1:8081:8080 -e ALLOW_HTTP_LOCALHOST=true` and your existing encryption
key and data volume. Public/self-hosted network deployments should use HTTPS.

To serve under a subpath, pass `-e BASE_PATH=/crosspoint-sync` to `docker run`,
or run `BASE_PATH=/crosspoint-sync docker compose up -d`. The same image works
at any prefix; no frontend rebuild is needed.

### HTTPS reverse proxy (Caddy, nginx, etc.)

When the proxy handles HTTPS and forwards HTTP to Sync, set `TRUST_PROXY=true`
**on the Sync server**. Without it, linking BookOrbit or another connector fails
with "Connector credentials require HTTPS", even when the browser uses HTTPS.
This check concerns the connection to Sync, regardless of the BookOrbit server URL.

For Caddy running directly on the Docker host, replace the existing published port
in `docker-compose.yml` and add `TRUST_PROXY` to the service's existing environment:

```yaml
services:
  crosspoint-sync:
    ports:
      - "127.0.0.1:8080:8080"
    environment:
      TRUST_PROXY: "true"
```

Keep the service's other settings, including `TOKEN_ENC_KEY` for connector storage.
Apply the changes with `docker compose up -d` so the container is recreated with
the new environment. Adding `TRUST_PROXY=true` to a Compose `.env` file alone
does not pass it into the container; it must appear in the service's `environment`.
For bare Node, set it in the server process's environment and restart the process.

A minimal Caddyfile for that host setup is:

```caddyfile
sync.example.com {
    reverse_proxy 127.0.0.1:8080
}
```

[Caddy sets `X-Forwarded-Proto` automatically](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy#defaults).
Other proxies must also overwrite it with the original request's scheme. Only enable
proxy trust when clients cannot bypass the proxy and reach Sync directly. If Caddy
runs in Docker, use a shared private Docker network and proxy to `crosspoint-sync:8080`
without publishing Sync's port, instead of using the host loopback example above.

### Railway (hosted-style deploy)

1. New project → Deploy from this repo (Railway detects the Dockerfile).
2. Attach a **volume** mounted at `/data`.
3. That's it: the server listens on Railway's `PORT` automatically.

### NixOS
Add this repository as a flake input and add the module to your configuration:
```nix
{
    crosspoint-sync.url = "github:rogierknoester/crosspoint-sync";
    crosspoint-sync.inputs.nixpkgs.follows = "nixpkgs";
    ...
}: {
  nixosConfigurations = {
    myServer = nixpkgs.lib.nixosSystem {
      ...
      modules = [
        ./configuration.nix
        crosspoint-sync.nixosModules.crosspoint-sync
      ];
    };
  };
}
```

Now you can enable it in your `configuration.nix`:
```nix
services.crosspoint-sync = {
  enable = true;
  port = 8080;
  registration = true;
  # Optional: serve at /crosspoint-sync/ instead of /.
  basePath = "/crosspoint-sync";
};
```

### Bare Node (≥ 22.13)

```sh
npm ci && npm run build && npm run build:frontend
DATABASE_PATH=./data/crosspoint.db PORT=8080 node dist/index.js
```

## Configuration

For noncommercial use, add Kagi News under **CrossPaper → Feeds** and select the categories you want in your paper. The server fetches the public Kagi News API without an API key, and CrossPaper includes attributed summaries in the same EPUB as saved pages and RSS articles. Contact Kagi for commercial licensing. [Kagi News API terms](https://news.kagi.com/api-docs)


| Env var | Default | Meaning |
|---------|---------|---------|
| `PORT` | `8080` | Listen port |
| `LISTEN_ADDRESS` | `localhost` (`::` in the Docker image) | Interface to listen on. `::` listens on all of them, which a container needs to be reachable. |
| `BASE_PATH` | _(empty)_ | URL prefix, e.g. `/crosspoint-sync`. Empty or `/` serves at the domain root; trailing slashes are normalized. Applies to the website, API, and health endpoint (`/crosspoint-sync/healthz` in this example). Set at runtime; no frontend rebuild needed. Reverse proxies must preserve the prefix, not strip it. |
| `DATABASE_PATH` | `/data/crosspoint.db` | SQLite file (parent dirs auto-created) |
| `REGISTRATION_DISABLED` | `false` | Set `true` to lock down a private instance |
| `AUTH_RATE_LIMIT_PER_MINUTE` | `30` | Per-IP limit on registration (0 disables) |
| `SLOW_REQUEST_MS` | `1000` | Logs a `slow request` warning, with the route pattern and status, for any request that takes at least this long. `0` logs every request. |
| `EVENT_LOOP_STALL_MS` | `500` | Logs an `event loop stalled` warning, with the requests behind it, whenever the server is blocked for at least this long, plus a one-minute `event loop delay` summary when the delay reached it. |
| `TOKEN_ENC_KEY` | _(unset)_ | Enables external-service connectors. 64 hex chars, a base64 32-byte key, or a ≥32-char passphrase. Encrypts stored connector credentials at rest; unset = connectors disabled. |
| `ALLOW_HTTP_LOCALHOST` | `false` | Local Docker testing only: allow connector credentials over HTTP at `localhost`, `127.0.0.1`, or `[::1]` when Docker forwards from a bridge peer. Bind the published port to `127.0.0.1`; leave disabled on network-facing deployments. |
| `TRUST_PROXY` | `false` (`true` on Railway) | Set `true` only when direct access is blocked and a trusted reverse proxy overwrites any client-supplied `X-Forwarded-Proto`; permits connector linking through an HTTPS-terminating proxy. Defaults to `true` when `RAILWAY_ENVIRONMENT` is present, since Railway always fronts the service with its TLS-terminating edge; set `TRUST_PROXY=false` to override. |
| `GOOGLE_BOOKS_API_KEY` | _(unset)_ | Optional. Fallback source for print page counts when Open Library has none (keyless Google Books has no quota). |
| `METADATA_API` | `true` | Book details, covers and page counts come from [metadata.dev](https://metadata.dev), so a server needs no catalog keys of its own: one request per distinct book, cached for all users. This sends each book's title and author (nothing else) to that service; set `false` to turn it off. With `HARDCOVER_API_KEY` also set, both are asked: the description, genres, cover and release year come from the metadata API, and Hardcover adds what only it has (its link, the series and "next in series", moods, content warnings, rating) and the print page count. Without a Hardcover key, books have no Hardcover link or "next in series". The free cover and page sources below still fill anything left blank. |
| `METADATA_API_URL` | _(unset)_ | Optional. The base URL of a different book-metadata API to use in place of metadata.dev. Ignored when `METADATA_API` is `false`. |
| `METADATA_API_KEY` | _(unset)_ | Optional. An API key for `METADATA_API_URL`, sent as a bearer token with each lookup so that API can tell this server's requests apart. Lookups work without one. |
| `LIBRARY_OPDS_URL` | _(unset)_ | Optional. Your own library's OPDS catalog (Calibre's content server, Calibre-Web, Calibre-Web-Automated, Kavita, Komga …), e.g. `http://calibre:8083/opds`. It is asked first for every book: a book found there with the same title and author gets the library's cover, description, tags, series and year, and the other sources only fill what it lacks (and only when they found the same book). The cover is fetched once with the library's login and served by this server (only from the library's own address; a cover the catalog links on another host is shown as it is), and replaces covers the other sources found (not one picked by hand). Books the library doesn't have are looked up as before, and asked for again a day later. |
| `LIBRARY_OPDS_USERNAME` / `LIBRARY_OPDS_PASSWORD` | _(unset)_ | Optional. HTTP Basic login for `LIBRARY_OPDS_URL`. A read-only account is enough. |
| `OPDS_ALLOW_PRIVATE` | `true` (`false` on Railway) | A user who turns on **CrossPoint OPDS** in Settings has their OPDS catalogs kept on their account: added in the app's Browse tab or in Settings on the web, they show in the app on every device and can all be browsed from the reader at `/opds`, signed in with the sync username and password; the server fetches the catalogs with their own saved logins (a login needs `TOKEN_ENC_KEY`). Catalogs may be on the server's own network (`localhost`, `192.168.x.x`, a Docker service name …), e.g. Calibre-Web beside it. Set `false` on a server strangers can register on: otherwise any account can read HTTP services on the server's network through `/opds`. |
| `CATALOG_EXPORT_TOKEN` | _(unset)_ | Optional. Enables `GET /api/catalog/books`, a bearer-token export of the published books this server knows (catalog fields only, no user data) for a book-metadata API to pull from. |
| `HARDCOVER_API_KEY` | _(unset)_ | Optional. A Hardcover API key (`read:catalog` is enough) for book details from Hardcover's catalog: moods, genres, content warnings, rating, series, release year, and page counts/covers where other sources miss. One lookup per distinct book, cached for all users, throttled under Hardcover's free-plan limits. |
| `ISBNDB_API_KEY` | _(unset)_ | Optional, paid ([isbndb.com](https://isbndb.com)). Page counts, covers, descriptions, genres and release years from ISBNdb: one title and author search per distinct book, cached for all users, only the title and author are sent. Fills whatever Hardcover or `METADATA_API_URL` lacks, or works alone without them (ISBNdb has no moods, content warnings, ratings or series). |
| `LEGACY_WEB` | _(unset)_ | The website is the CrossPoint Sync app at `/app/` (the old account pages redirect there; Kindle setup keeps its pages). Set `1` to keep the old server-rendered website instead. |
| `HARDCOVER_CLIENT_ID` | CrossPoint Sync's app | Optional. Hardcover OAuth client id for "Connect Hardcover" sign-in. The built-in id is CrossPoint Sync's public Hardcover app and works for self-hosted servers too; set this only to use your own Hardcover developer app. |
| `SEEKQUEL_URL` | `https://api.seekquel.app` | Optional. The Seekquel API the Seekquel connector links to and syncs with. Only for testing against a local Seekquel. |
| `SCREVI_URL` | `https://api.screvi.com` | Optional. The Screvi API the Screvi connector links to and sends highlights to. Only for testing against a local Screvi. |
| `READEST_URL` | `https://web.readest.com` | Optional. The Readest web origin the Readest connector links to and syncs with. Only for testing against a local Readest. |
| `READEST_SUPABASE_URL` / `READEST_SUPABASE_ANON_KEY` | Readest's hosted values | Optional. The Supabase project the Readest connector refreshes its sign-in with. Only for testing against a local Readest. |
| `CORS_ORIGINS` | `*` | Origins allowed to call the sync API from browsers (comma-separated). The default wildcard is safe: the API authenticates with headers, not cookies, and the web UI's cookie routes never get CORS headers. |
| `ASR_URL` | _(unset)_ | Self-hosted OpenAI-compatible Whisper endpoint for word-level Audiobookshelf sync. Base URL, `/v1` URL, or full `/v1/audio/transcriptions` endpoint (for example `http://whisper:8000/v1`). Unset = alignments stay queued. |
| `ASR_API_KEY` | _(unset)_ | Optional bearer token for the Whisper endpoint. |
| `ASR_MODEL` | `whisper-1` | Model name sent to the Whisper endpoint. It must support `verbose_json` word timestamps. |
| `ASR_MAX_BYTES` | `104857600` | Largest audio chunk uploaded to the Whisper endpoint. Files over it are re-encoded and split with ffmpeg (needs `ffmpeg` on the host, included in the Docker image). |

With `BASE_PATH=/crosspoint-sync`, open `https://your-host/crosspoint-sync/`
and configure readers with `https://your-host/crosspoint-sync` as their server
URL. OAuth providers must allow the prefixed callback URL shown in Settings.
Native app association files, when enabled, remain at domain-root `/.well-known/`.

### Link Micro.blog

1. Sign in to [Micro.blog](https://micro.blog/).
2. Open [Account → App tokens](https://micro.blog/account/apps).
3. Create a separate app token for **CrossPoint Sync**.
4. In CrossPoint Sync, open your account, choose **Micro.blog**, and paste the new token.

Treat the token like a password: Micro.blog app tokens have full account access. CrossPoint Sync
encrypts the token at rest using `TOKEN_ENC_KEY`.

With Micro.blog linked, each clipping on the **Clippings** page has an
**Add clipping to Micro.blog** action. Selected clippings are collected into
one post per book, titled **📚 Clippings from {book title}**, with a link to the
matched Micro.blog book page. Later clippings update the same post. CrossPoint
Sync manages its generated content, so later updates replace edits made directly
to that content on Micro.blog.

Choose **Post clippings to** in Micro.blog settings when the token accesses
multiple blogs. A sole available blog is selected automatically. The choice
applies to new collections: existing posts and new clippings for those books stay
on the book's original blog. Revoked access pauses posting to that blog; selecting
a different one never moves existing collections automatically.

**Automatically sync clippings** is off by default. Enabling it includes existing
and future clippings. Unmatched books wait without interrupting reader sync;
after matching, eligible clippings are sent on the next reader sync or **Sync now**.
Turning automatic sync off stops automatic additions while retaining published
passages and manually selected clippings.

Deleting a post on Micro.blog pauses publication for that book while preserving
its clippings locally. After the missing post is detected on an update, the
**Micro.blog publishing paused** section on the Clippings page offers **Recreate
clippings post**, even if the book has no live local clippings. This explicitly
republishes the collected clippings to either the previous blog (the default) or
the current clippings blog selected in Settings. Future updates for this book
follow the replacement post. If the previous blog is accessible, Sync rechecks
that the old post is still missing; a restored post can be resumed on the previous
blog instead. A previously confirmed deletion can also be recreated on the current
blog after access to the previous blog is lost. Network or permission errors do
not trigger automatic recreation.

Merging books that both have Micro.blog publication history pauses their combined
collection. Settings shows the conflict as a sync error so you can review the
existing posts before publishing further clippings.

For local testing, use Node 22.13 or newer, build the frontend with
`npm run build:frontend`, and copy `.env.example` to `.env`. Set a separate
`DATABASE_PATH` (such as `./data/microblog-test.db`), `PORT=8081`, and a persistent
`TOKEN_ENC_KEY` generated with `openssl rand -hex 32`. Run `npm run dev` and open
[the local app](http://localhost:8081/app/). Create a local account, sync a book
and its clippings from a reader, link Micro.blog, and match the book before trying
the clipping action or automatic sync. These actions publish to the linked blog.

## Word-level audiobook sync

For Audiobookshelf items that have **both audio files and an EPUB**, sync stops
being percentage-based. Once a book is matched, a background job transcribes the
audio, matches the spoken words against the EPUB text, and stores a
word-level offset ↔ audio-time map. After that:

- a position pushed from a reader seeks the audiobook to the exact word last read
- a position pulled from Audiobookshelf (its `currentTime`) resolves to the exact
  EPUB xpath, so the reader opens on the sentence being narrated

Books without an alignment keep the old percentage behaviour, so nothing breaks
while a job is still running. Jobs run one at a time and take about as long as
the audio, depending on the Whisper endpoint's hardware.

Transcription goes to a Whisper endpoint you host yourself. Point `ASR_URL` at
any OpenAI-compatible server that returns word timestamps with
`response_format=verbose_json` (for example Speaches or faster-whisper-server),
and set `ASR_MODEL` to a model it serves if it does not accept `whisper-1`;
`ASR_API_KEY` is optional. The endpoint can run anywhere the service can reach:
another container, another host, or a separate compose stack. Without
`ASR_URL`, alignment jobs stay queued instead of failing.

The service downloads audio from your Audiobookshelf and uploads it to the
endpoint. Files over `ASR_MAX_BYTES` (100 MiB by default) are re-encoded to a
48 kbps mono mp3 and split into chunks with ffmpeg, then stitched back together
by shifting each chunk's word times, so a single-file m4b works too.

Alignment quality is stored per book (`coverage`: the share of book words that
matched the transcript) and a very noisy transcript degrades to a rough map
rather than a wrong one.

## Point your reader at it

- **KOReader:** Tools → Progress sync → Custom sync server → `http://your-host:8080`
- **CrossPoint / CrossInk:** Settings → KOReader Sync → Sync Server URL
- **Xteink stock firmware (Licorice):** enter the server in its sync settings, then CrossPoint extras → Server type → CrossPoint Sync to also sync stats, clippings and bookmarks ([guide](https://sync.crosspointreader.com/guides/xteink-stock-firmware-sync))

Create an account from the device (register via the sync settings), or:

```sh
curl -X POST http://localhost:8080/users/create \
  -H 'content-type: application/json' \
  -d '{"username":"justin","password":"'"$(printf '%s' 'my-password' | md5sum | cut -d' ' -f1)"'"}'
```

(The `password` field is the MD5 of your password (that's the kosync protocol); the server stores
a salted PBKDF2 of it, never the raw value.)

## Development

```sh
npm ci
npm run dev        # tsx watch, http://localhost:8080 (set DATABASE_PATH=./data/dev.db)
npm test           # vitest: kosync compat suite + v1 API suite
scripts/curl-smoke.sh http://localhost:8080   # end-to-end smoke against a running server
```

## License

MIT

### Merged-book clipping compatibility

Clipping uploads to a merged book's old hash are stored under its canonical
hash, matching progress sync. Reads by either hash include clipping data left
under aliases by older server versions; no database rows are deleted or rewritten
during reads. Clipping IDs appear once, with any deletion marker taking precedence;
live duplicates use the newest revision and retain existing canonical annotations
when an old alias upload omitted them. The clipping hub returns canonical hashes.

Clients that cached separate alias clipping cursors should reread merged books
with `cursor=0` once after upgrading to recover older records they have not seen.
New delta reads use the family's highest revision for each clipping ID.

Per-book stats retain the existing selective merge policy: uploads remain under
the original document hash, and only aliases merged with stats contribute to the
canonical book's totals. Unmerging restores the original independent stats.


### Daily reading duration

`PUT /api/v1/stats/global` accepts an optional `daily` array (up to 20 unique
local dates per request), e.g. `[{"date":"2026-10-01","seconds":61}]`, alongside
the existing global snapshot. Seconds are whole cumulative **device-local**
reading seconds for that calendar date; minutes are derived as seconds / 60.
Valid dates are 2000–2099; durations are integers from 0 through 4294967295.
The response includes `accepted_daily`, including 0 for legacy payloads.

Migration `0014_daily_reading.sql` adds `stats_device_day` without modifying old
snapshots or generating historical days. Each counter identity stores its maximum received counter per date;
the per-device view adds independent counter lifetimes. Repeats, stale requests, and missing dates in partial
batches cannot add time twice or erase it. Devices must send only their own local
counters with a stable ID; copying a device's history to another identity would
count it twice. Concurrent reading on two devices counts each device's active
time. Counters are monotonic history, independent of local global-total resets.
Reset-aware CrossInk firmware assigns fresh counter IDs after a reset or card
replacement, so new reading adds to previous cloud history. Repeated uploads
cannot duplicate or decrease a counter set's history. Update the server before
the firmware; newer firmware retains pending stats when an older server lacks
the protected write endpoints. Older firmware's smaller totals are preserved
at their previous values because a reset cannot be distinguished from a stale
retry. See [the stats API](docs/API.md#reading-stats) for migration details.

`GET /api/v1/stats/global` includes `stats.daily` for each device.
`GET /api/v1/stats/summary` includes date-sorted `daily` rows with `date`, summed
`seconds`, and fractional `minutes`. The reader has already applied its timezone;
these dates are never converted using the server or browser timezone. Absent daily
history means unknown, not historical zero. The reading calendar preserves
progress-derived page estimates alongside recorded daily time, including when
CrossInk uploads only read-day flags. One calendar shows both measurements
together in each day's tooltip. Shading uses page counts when available, otherwise
recorded time; days without either metric retain a generic read marker.
Share cards keep page and time totals separate. Durations are never inferred
from read-day flags.
Account data deletion removes the new data; book merges/unmerges/deletion do not change device/day counters.


Regression checks: `npm test`, `npm run build`; after building the CrossInk
simulator, `node test/daily-firmware-smoke.mjs /absolute/path/to/crossink/.pio/build/simulator/program`
checks manual upload, shared sender/retries/increments, and an old server without
a daily acknowledgment using only disposable loopback fixtures.

## KOReader reading statistics plugin

The plugin uploads reading time, daily activity and page history **automatically
after a successful normal KOSync progress upload**. Configure it once; there is no
need to open its menu for everyday syncing. Duplicate uploads are counted once.

### Install and configure

1. Update your CrossPoint Sync server to a version with the
   `/api/v1/stats/koreader` endpoint. Installing the plugin does not update the server.
2. Download [`crosspoint-koreader.zip`](https://github.com/crosspoint-reader/crosspoint-koreader-plugin/releases/latest/download/crosspoint-koreader.zip),
   the latest release of the plugin. Its source, older releases and build
   instructions are in the
   [crosspoint-koreader-plugin](https://github.com/crosspoint-reader/crosspoint-koreader-plugin) repository.
3. Extract the ZIP into KOReader's `plugins` folder so the resulting path is
   `koreader/plugins/crosspoint.koplugin/main.lua`. Restart KOReader and enable
   **CrossPoint Sync** in plugin management if needed.
4. Configure KOReader's built-in **Progress sync** with your CrossPoint server
   URL and sync credentials. Use binary/content checksum matching so statistics
   and reading positions refer to the same books.
5. Open KOReader's menu and tap the first tab on the left. Open
   **NEW: CrossPoint Sync → Set up server and account** once. Enter the
   **same HTTPS server URL, sync username and password**, plus your reading time
   zone, such as `America/New_York`, `Europe/London`, or `UTC`.
6. Use normal **Progress sync → Push progress**. After it succeeds, the plugin
   uploads stats in the background. KOSync's automatic pushes trigger stats too.

The first automatic upload includes historical reading for all books. Later
uploads skip books whose history has already been acknowledged. **Pull progress**
alone does not trigger stats. The plugin does not reconnect Wi-Fi after a suspend
or disconnect; unsent records retry on the next successful progress push while
online. A stats failure does not turn a successful progress push into a failure.

Use **CrossPoint Sync → Last sync result** to check the outcome, or
**Sync all reading history now** to force a full backfill/retry. Stats failures
also show a brief notice. Reading positions stay under normal KOSync.

The plugin also uploads **highlights/clippings, their notes, and bookmarks** from
the currently opened book after the same successful progress push. Use **Sync all
highlights and bookmarks** to backfill saved annotations from books retained in
KOReader reading history, without opening each book. Missing or unreadable metadata
is skipped and reported. The backfill uploads additions and edits only. Edits and deletions of previously
uploaded annotations follow on later pushes; missing or unopened books are not
treated as deleted. This is upload-only: server annotations are not downloaded into
KOReader. Highlights appear in the app and use any configured highlight connectors.
Bookmark locations are available through the authenticated server API for future
firmware support; firmware integration is not included here.

Annotation sync needs plugin 0.2.9 or newer, with server **v0.2.0** or newer.
Books marked Finished in KOReader carry over from plugin 0.2.13 with a server newer than v0.4.0.

See the [plugin guide](https://github.com/crosspoint-reader/crosspoint-koreader-plugin/blob/main/crosspoint.koplugin/README.md) for history-import
migration, limits, HTTPS, and credential storage. Manual database imports remain
available under app Settings → Import reading history.

### Plugin releases

Plugin releases are published from the
[crosspoint-koreader-plugin](https://github.com/crosspoint-reader/crosspoint-koreader-plugin)
repository. Versions up to 0.2.12 were previously released here as `koreader-v*`
and are mirrored there with identical ZIPs.
