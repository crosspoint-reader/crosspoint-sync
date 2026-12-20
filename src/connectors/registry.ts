import type { Connector, HttpTransport } from './types.js';
import { hardcoverConnector } from './hardcover.js';
import { readwiseConnector } from './readwise.js';
import { readwiseReaderConnector } from './readwise-reader.js';
import { readwiseBooksConnector } from './readwise-books.js';
import { kosyncConnector } from './kosync.js';
import { bookfusionConnector } from './bookfusion.js';
import { audiobookshelfConnector } from './audiobookshelf.js';
import { jellyfinConnector } from './jellyfin.js';
import { microblogConnector } from './microblog.js';
import { kindleConnector } from './kindle.js';
import { bookorbitConnector } from './bookorbit.js';
import { spotifyConnector } from './spotify.js';
import { seekquelConnector } from './seekquel.js';
import { screviConnector } from './screvi.js';
import { elevenReaderConnector } from './elevenreader.js';
import { readestConnector } from './readest.js';

/** Up to three KOSync servers: the same connector under its own id, so each has its own account, queue and matches. */
export const KOSYNC_IDS = ['kosync', 'kosync-2', 'kosync-3'];

/** Readwise's services: separate libraries and matches, one account and token. */
export const READWISE_IDS = ['readwise-reader', 'readwise-books'];

let byId: Map<string, Connector> | undefined;

/** Storage and connectors can import each other; resolve exports on first use. */
function connectorRegistry(): Map<string, Connector> {
  if (!byId) {
    const connectors: Connector[] = [
      kosyncConnector,
      ...KOSYNC_IDS.slice(1).map((id, i) => ({ ...kosyncConnector, id, displayName: `KOSync server ${i + 2}` })),
      hardcoverConnector,
      readwiseConnector,
      readwiseReaderConnector,
      readwiseBooksConnector,
      bookfusionConnector,
      audiobookshelfConnector,
      jellyfinConnector,
      bookorbitConnector,
      spotifyConnector,
      seekquelConnector,
      screviConnector,
      readestConnector,
      elevenReaderConnector,
      microblogConnector,
      kindleConnector,
    ];
    byId = new Map(connectors.map((c) => [c.id, c]));
  }
  return byId;
}

/** Connectors shown in the UI/API (excludes hidden ones). */
export function listConnectors(): Connector[] {
  return [...connectorRegistry().values()].filter((c) => !c.hidden);
}

export function getConnector(id: string): Connector | undefined {
  return connectorRegistry().get(id);
}

/** How long a service gets to start answering. Node's own limit is 300s, and a server that never answers holds a queue worker that long. */
export const RESPONSE_TIMEOUT_MS = 20_000;

/** Default transport: the platform fetch, adapted to HttpTransport. */
export const fetchTransport: HttpTransport = async (url, init) => {
  // Only the wait for headers is capped: a large EPUB body may take longer to arrive.
  const waiting = new AbortController();
  const timer = setTimeout(() => waiting.abort(new Error(`no response within ${RESPONSE_TIMEOUT_MS / 1000}s`)), RESPONSE_TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetch(url, { ...init, signal: init.signal ? AbortSignal.any([init.signal, waiting.signal]) : waiting.signal });
  } catch (err) {
    // Node says only "fetch failed"; the reason (ECONNRESET, a TLS or parse error) is in the cause.
    const cause = (err as { cause?: { code?: string; message?: string } }).cause;
    if (err instanceof TypeError && cause) err.message += ` (${cause.code ?? cause.message} from ${new URL(url).host})`;
    throw err;
  } finally {
    clearTimeout(timer);
  }
  return {
    status: res.status,
    headers: res.headers,
    body: res.body,
    text: () => res.text(),
    json: () => res.json(),
  };
};
