import { setDefaultAutoSelectFamilyAttemptTimeout } from 'node:net';
import { serve } from '@hono/node-server';
import { createApp } from './app.js';
import { fromEnv } from './config.js';
import { migrate, openDatabase } from './db/db.js';
import { secretsEnabled } from './crypto/secrets.js';
import { loadSessionSecret } from './auth/session.js';
import { backfillMasterAccounts } from './routes/auth.js';
import { startQueueWorker } from './connectors/runner.js';
import { startAlignWorker } from './connectors/abs-align.js';
import { asrConfigFromEnv } from './connectors/asr.js';
import { pollMatched, pollSpotify, startFanInWorker } from './connectors/fanin.js';
import { autoPause } from './models/pause.js';
import { pruneCrossPaperDeliveries } from './models/crosspaper-attribution.js';
import { backfillCrossPaperAttribution } from './routes/kosync.js';
import { threshold, watchEventLoop } from './request-timing.js';

// Node gives each address of a host 250ms to connect before trying the next. One lost packet or a
// busy moment here exceeds that, and where IPv6 is unroutable the request then fails (ETIMEDOUT).
setDefaultAutoSelectFamilyAttemptTimeout(2000);

const DATABASE_PATH = process.env.DATABASE_PATH ?? '/data/crosspoint.db';
const PORT = Number(process.env.PORT ?? 8080);
const ADDRESS = process.env.LISTEN_ADDRESS ?? 'localhost';

const db = openDatabase(DATABASE_PATH);
migrate(db);
for (const [name, work] of [
  ['crosspaper delivery pruning', () => pruneCrossPaperDeliveries(db)],
  ['crosspaper attribution backfill', () => backfillCrossPaperAttribution(db)],
] as const) {
  try { work(); }
  catch (err) {
    console.error(JSON.stringify({ msg: `${name} failed`, error: err instanceof Error ? err.message : String(err) }));
  }
}
loadSessionSecret(db);
// Every database call blocks the one process: log what holds it.
watchEventLoop(threshold(process.env.EVENT_LOOP_STALL_MS, 500));

const app = createApp(db, fromEnv());

// Connector fan-out queue worker (only meaningful when encryption - hence
// connectors - is configured).
const connectorsEnabled = secretsEnabled();
if (connectorsEnabled) {
  startQueueWorker(db);
  // Fan-in: pull position changes back from bidirectional connectors (e.g.
  // Audiobookshelf audiobook -> ebook).
  startFanInWorker(db, Number(process.env.FANIN_INTERVAL_MS ?? 5 * 60_000));
  // Jellyfin and Spotify per-match pulls (hourly); Audiobookshelf every 15 minutes.
  startFanInWorker(db, 60 * 60_000, (d) => pollMatched(d, 'jellyfin'));
  startFanInWorker(db, 15 * 60_000, (d) => pollMatched(d, 'audiobookshelf'));
  startFanInWorker(db, 60 * 60_000, pollSpotify);
  // Word-level Audiobookshelf alignment (transcribe audio, match it to the EPUB).
  // Jobs only fail with a clear message when no transcriber is reachable.
  startAlignWorker(db, asrConfigFromEnv());
}
// Daily: pause books with no progress for each user's auto-pause days (reads also check lazily).
startFanInWorker(db, 24 * 60 * 60_000, async (d) => autoPause(d));
startFanInWorker(db, 60 * 60_000, async (d) => { pruneCrossPaperDeliveries(d); return 0; });

serve({ fetch: app.fetch, port: PORT, hostname: ADDRESS }, (info) => {
  console.log(
    JSON.stringify({
      msg: 'crosspoint-sync listening',
      port: info.port,
      address: info.address,
      db: DATABASE_PATH,
      connectors: connectorsEnabled ? 'enabled' : 'disabled (no TOKEN_ENC_KEY)',
    })
  );
  // After listening, in batches: the first run hashes a token per old sync account.
  backfillMasterAccounts(db).then((claimed) => {
    if (claimed) console.log(JSON.stringify({ msg: 'created master accounts for sync accounts', count: claimed }));
  });
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    db.close();
    process.exit(0);
  });
}
