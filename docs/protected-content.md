# Protected Content: fetching `.acsm` files

How the app turns an `.acsm` into a book on a CrossPoint reader. For the
user-facing summary, see [the app README](../app/README.md#acsm-files).

An `.acsm` is a fulfillment token, not a book. The reader's **Protected Content**
SD plugin (Plugin Hub: `protected-content`, firmware 2.0.0+) registers the job-queue 
action `fulfill {path}`, which:

1. reads the `.acsm` through `/download`,
2. fetches the book with the account signed in from the plugin's own UI,
3. writes the protected EPUB next to the `.acsm` and stores its key,
4. deletes the `.acsm` and returns `{title, dest, bytes}`.

The book stays protected on the card, and access to the book still expires if appropriate.

## Flow

```mermaid
sequenceDiagram
    participant App as CrossPoint Sync
    participant Host as Plugin host<br/>(sandboxed frame in the app)
    participant Reader as Reader
    App->>Reader: Upload .acsm
    App->>Reader: Queue fulfill job
    App->>Host: Start plugin host
    Host->>App: Plugin requests
    App->>Reader: Forward through Rust HTTP
    Note over Reader: Fetches the book,<br/>deletes the .acsm
    App->>Reader: Poll job status
    Reader-->>App: Done: title
    App->>Host: Stop plugin host
```

`src/protectedContent.js` drives the job:

- `GET /api/plugins` checks that the plugin is installed. A reader with plugins
  turned off lists none.
- `POST /api/plugin-jobs {plugin, action, args}` queues the job. It returns 403
  when plugins are off. Args must be under 192 bytes of JSON.
- `GET /api/plugin-jobs/status?id=` is polled every 2 s. Pending jobs time out
  after 45 s and running jobs after 6 min. 5xx and network errors are retried,
  because the reader can't answer while it writes the book.

## Plugin host

The firmware runs a queued job only while a page hosting the plugin is open. The
reader serves one at `/plugins-run`, but that page is `http://` on the LAN, and
the app's own page can block it as mixed content.

So `src/pluginRunner.js` runs the same host inside the app:

- **What runs:** the firmware's own `/js/plugin-host.js` and SD plugins, unchanged.
- **Where:** a sandboxed `srcdoc` frame with an opaque origin and no access to the
  app or Tauri.
- **Network:** the frame's `fetch` and plugin `<script>` loads are relayed over
  `postMessage`. The app sends them through its Rust HTTP client, like every
  other reader request. Only relative paths on that reader are allowed.
- **No other way out:** the frame's Content Security Policy blocks its own
  network requests (fetch, XHR, WebSocket, beacons, images, CSS, external
  scripts). If the frame navigates, the app removes it and its relay. The
  firmware's runner page reloads itself to retry; here the frame asks the app to
  replace it instead.
- **One host per reader:** switching readers starts a second host and leaves the
  first one running until its own job is done.

If the app stops waiting while the reader still reports the job pending or
running, the host stays open until the job ends, for at most the firmware's
10-minute claim lease. Closing it earlier would interrupt the fetch, or strand a
job whose plugin is still loading (the host loads plugins one at a time, 30 s
each).

## Failures and retries

- **Older firmware, no plugin, or plugins off:** the `.acsm` is saved to the card,
  and a notification says what is missing.
- **Fetch fails:** the `.acsm` stays queued in the app. Uploads never overwrite,
  so sending it again gets "Already on your reader". The app then fetches the
  copy already on the card, but only if its bytes match the queued `.acsm`. A
  different file with the same name is an error, and the import stays queued.
- **Fetch times out:** sending again picks up the same job instead of queueing a
  second one, even after the app relaunches or the reader gets a new IP address
  (jobs are tracked by the reader address you entered). If that job has
  finished, the app reports its result. If the reader no longer knows the
  job and still has the `.acsm`, the app queues a new job. If the `.acsm` is gone
  too, nothing confirms the book arrived, so the import stays queued with a note
  to check the reader's library. Another send uploads the `.acsm` and fetches the
  book anew.
- **Slow fetches:** the six-minute fetch window starts when the reader starts the
  job, so time spent waiting for Protected Content to load doesn't count. A job
  still pending or running when the 10-minute background watch ends stays
  resumable: the next send checks on it again rather than queueing a second one.
  So does a job the background watch sees vanish: only the next send can check
  whether its `.acsm` is still on the card.
- **Two queued copies of one `.acsm`:** while the first copy's job may still run,
  sending the second fails with a note to send it again once the first finishes.
  Otherwise both would fetch the same book.
- **Removed while its job may still run:** removing the import doesn't stop the
  reader's job, so the app keeps watching it. If that `.acsm` is imported and
  sent again while the job is still waiting for the reader to start it, the new
  import takes over the job instead of queueing a second one. While it is
  running, the plugin may already have deleted the old `.acsm`, so the new
  import waits, with a note to send it again later. A job that already finished
  fetched a file that is gone, so the new import gets a job of its own. A job the reader never
  reports on is forgotten after a day.
- **Reply to the job request lost:** if the app never learns whether the reader
  queued the job (the connection dropped, or the app was closed), it remembers
  that before sending. The next send checks the card: if the `.acsm` is gone, an
  unseen job may have fetched the book, so the app asks you to check the
  library instead of fetching it again. If a replacement job fails and the
  `.acsm` is gone, the app says the same thing.
- **Removed while the app was closing:** when the Send list loads, jobs of
  imports no longer in the queue are released as if those imports had just
  been removed, so they can't block a later import of that `.acsm`.
- **Switching readers mid-fetch:** while one reader may still be fetching an
  import, or has fetched it, sending that import to another reader fails with a
  note to reconnect to the first. Removing the import gives up on that fetch.
- **Finished, but the import wasn't removed:** the result is kept until the queued
  import is removed, so a resend reports the book instead of fetching it again.
- **Plugin not signed in:** the error is "device not activated". The app asks
  the user to sign in once from the reader's web page.

### Known limits

The reader's job API has no client-supplied job key and no way to look up a job
by its plugin or arguments. Once the app loses a job's id, it can't find that
job again. The app tracks what it can, and these windows remain:

- A job request whose reply was lost, then the import removed and the same
  `.acsm` imported again: the new import may queue a second job. If the unseen
  first job runs first, it redeems the loan, and the second job fails with an
  error even though the book is on the reader. The loan is not fetched twice.
- A running job whose plugin deleted the `.acsm` but never reported back: after
  the reader's 10-minute claim lease, the job goes back to pending. A later
  import of the same file could take it over and be marked done without its own
  `.acsm` being fetched.

A job key in `POST /api/plugin-jobs`, with status lookup by that key, would close
both and let the app drop its orphan and lost-submission tracking.

## Testing

- `npx vitest run src/protectedContent.test.js src/Send.acsm.test.jsx` (in `app`).
- Checked in a browser against the firmware's `RunnerPage.html` and
  `plugin-host.js` at `crosspoint-reader` `develop` `79ae14f`, with a stand-in
  `fulfill` plugin.
- Not yet verified: the real plugin with an appropriate account, and phone, desktop
  or physical-reader runs.

Firmware reference: `docs/sd-plugins.md` ("Surface 2: the plugin job queue") in
`crosspoint-reader`.
