import { limitedCrossPaperCredit } from '../models/crosspaper-attribution.js';
import { documentMeta } from './store.js';
import type {
  Connector,
  ConnectorContext,
  Credential,
  DeviceLinkPoll,
  DeviceLinkStart,
  DocumentMeta,
  HttpTransport,
  Match,
  OutboundEvent,
  PushResult,
  ValidateResult,
} from './types.js';

/**
 * Screvi connector (Tier 1). Sends highlights to a Screvi library (screvi.com),
 * a place to keep, search and review what you highlight.
 *
 * There is no book matching here. Each highlight is sent with our document id
 * and the title, author and filename we know, and Screvi places it:
 *
 *  - by file, when the reader identifies books by content ("binary" document
 *    matching) and the book was downloaded from Screvi's own OPDS catalog.
 *    The document id is then the hash Screvi stored for that EPUB, and the
 *    highlight lands on exactly that book;
 *  - otherwise by title and author, creating the book if the library has none.
 *
 * Linking is Screvi's device pairing: the user approves a code at
 * app.screvi.com/pair and the poll returns an API key made for this link. The
 * key can only add highlights; it cannot read the library. It shows up in
 * Screvi under Settings, API as "CrossPoint Sync", and revoking it there ends
 * the link.
 *
 * Screvi drops a highlight whose text the book already has, so sending one
 * again never makes a second copy. It also never updates one: a note edited on
 * the device after the highlight was delivered stays as it was in Screvi.
 */

const DEFAULT_BASE = 'https://api.screvi.com';
const CLIENT = 'crosspoint';
const DEVICE_NAME = 'CrossPoint Sync';
const CONNECTOR_ID = 'screvi';
const ACCOUNT_LABEL = 'Screvi';
const PAIR_PAGE = 'https://app.screvi.com/pair';
const MAX_TEXT = 500;
const IN_TRASH_ERROR = 'this book is in the Screvi trash; restore it in Screvi, then Sync now';
const NO_TITLE_ERROR = 'no title or filename for this book yet';

interface ScreviCred extends Credential {
  key: string;
}

/** Screvi's API origin. SCREVI_URL points a test install at a local Screvi. */
export function screviBase(env: NodeJS.ProcessEnv = process.env): string {
  return (env.SCREVI_URL?.trim() || DEFAULT_BASE).replace(/\/+$/, '');
}

function parseCred(cred: Credential): ScreviCred | null {
  const key = typeof cred.key === 'string' ? cred.key.trim() : '';
  return key ? { key } : null;
}

function headers(c: ScreviCred): Record<string, string> {
  return { 'x-api-key': c.key, accept: 'application/json', 'content-type': 'application/json' };
}

const JSON_HEADERS = { accept: 'application/json', 'content-type': 'application/json' };

function clip(value: string | null | undefined, max = MAX_TEXT): string | null {
  if (!value) return null;
  const chars = Array.from(value.trim());
  return chars.length === 0 ? null : chars.slice(0, max).join('');
}

async function readJson(res: { json(): Promise<unknown> }): Promise<Record<string, any>> {
  try {
    const body = await res.json();
    return body && typeof body === 'object' ? (body as Record<string, any>) : {};
  } catch {
    return {};
  }
}

/**
 * Only a 401 means Screvi refused the key. The key being checked was issued by
 * the pairing poll a moment ago, so a rate limit, a server error or a dropped
 * connection here is no reason to throw away a link the reader just approved:
 * the code is spent, and they would have to start again.
 */
async function validate(cred: Credential, http: HttpTransport): Promise<ValidateResult> {
  const c = parseCred(cred);
  if (!c) return { ok: false, error: 'key is required' };
  try {
    const res = await http(`${screviBase()}/api/crosspoint/status`, { method: 'GET', headers: headers(c) });
    if (res.status === 401) return { ok: false, error: 'Screvi no longer accepts this link. Link it again.' };
    if (res.status === 200 && (await readJson(res)).can_write === false) {
      return { ok: false, error: 'This Screvi key cannot add highlights. Link it again.' };
    }
    return { ok: true, accountLabel: ACCOUNT_LABEL };
  } catch {
    return { ok: true, accountLabel: ACCOUNT_LABEL };
  }
}

// Screvi places the book itself, from our document id and what we know of it: no lookup here.
async function match(_cred: Credential, doc: DocumentMeta): Promise<Match | null> {
  return { externalId: doc.document, confidence: 1, title: doc.title, author: doc.author };
}

/**
 * The freshest metadata we hold: a document's title often arrives after its first sync.
 * A queued event keeps the document id it was made with, so after a merge the context's id is the one to read.
 */
function bookFor(m: Match, ev: OutboundEvent, ctx?: ConnectorContext): Record<string, string> {
  const meta = ctx ? documentMeta(ctx.db, ctx.userId, ctx.document ?? ev.document) : null;
  const fields: Record<string, string | null> = {
    // Each candidate is trimmed first, so a blank title from a later sync does not hide a real one.
    title: clip(meta?.title) ?? clip(m.title) ?? clip(ev.highlight?.title),
    author: clip(meta?.author) ?? clip(m.author) ?? clip(ev.highlight?.author),
    filename: clip(meta?.filename),
  };
  return Object.fromEntries(Object.entries(fields).filter((entry): entry is [string, string] => entry[1] !== null));
}

function failure(status: number, message: string | null): PushResult {
  if (status === 401) return { ok: false, retryable: false, needsReauth: true, error: 'unauthorized' };
  // A key without the write scope, or a Screvi account whose subscription has lapsed.
  if (status === 403) return { ok: false, retryable: false, error: `highlight: ${message ?? 'forbidden'}` };
  if (status === 429) return { ok: false, retryable: true, error: 'rate limited' };
  if (status >= 500) return { ok: false, retryable: true, error: `server ${status}` };
  return { ok: false, retryable: false, error: `highlight: ${message ?? `unexpected status ${status}`}` };
}

async function pushHighlight(
  c: ScreviCred,
  m: Match,
  ev: OutboundEvent,
  http: HttpTransport,
  ctx?: ConnectorContext
): Promise<PushResult> {
  const h = ev.highlight;
  if (!h || !h.text.trim()) return { ok: false, retryable: false, error: 'empty highlight' };

  const book = bookFor(m, ev, ctx);
  // Screvi needs something to call the book. The title usually follows the first sync, so wait for it.
  if (!book.title && !book.filename) return { ok: false, retryable: true, error: NO_TITLE_ERROR };

  const clipping: Record<string, unknown> = { text: h.text, created_at: h.highlightedAt ?? ev.timestamp };
  if (h.note) clipping.note = h.note;
  const chapter = h.source ? limitedCrossPaperCredit(h.source, MAX_TEXT) : clip(h.chapter);
  if (chapter) clipping.chapter = chapter;
  if (h.spine != null) clipping.spine = h.spine;
  if (h.startOffset != null) clipping.start_offset = h.startOffset;
  if (h.endOffset != null) clipping.end_offset = h.endOffset;

  const res = await http(`${screviBase()}/api/crosspoint/clippings`, {
    method: 'POST',
    headers: headers(c),
    body: JSON.stringify({ books: [{ document: m.externalId, ...book, clippings: [clipping] }] }),
  });
  if (res.status < 200 || res.status >= 300) {
    const refusal = await readJson(res);
    return failure(res.status, typeof refusal.message === 'string' ? refusal.message : typeof refusal.error === 'string' ? refusal.error : null);
  }
  // Only an answer we can read counts: a cut-off body could be hiding a book that sits in the trash.
  let body: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = await res.json();
    if (parsed && typeof parsed === 'object' && Array.isArray((parsed as Record<string, unknown>).results)) {
      body = parsed as Record<string, unknown>;
    }
  } catch { /* handled below */ }
  if (!body) return { ok: false, retryable: true, error: 'could not read the answer from Screvi' };
  // A book the reader deleted in Screvi stays deleted: nothing was added. Not
  // marked done, so "Sync now" sends it again once the book is restored.
  if (Array.isArray(body.skipped_deleted_books) && body.skipped_deleted_books.length > 0) {
    return { ok: false, retryable: false, error: IN_TRASH_ERROR };
  }
  return { ok: true };
}

async function push(
  cred: Credential,
  m: Match,
  ev: OutboundEvent,
  http: HttpTransport,
  ctx?: ConnectorContext
): Promise<PushResult> {
  // Highlights only: anything else is acknowledged and dropped.
  if (ev.kind !== 'highlight') return { ok: true };
  const c = parseCred(cred);
  if (!c) return { ok: false, retryable: false, needsReauth: true, error: 'bad credential' };
  try {
    return await pushHighlight(c, m, ev, http, ctx);
  } catch (err) {
    return { ok: false, retryable: true, error: err instanceof Error ? err.message : String(err) };
  }
}

// --- Device-code linking flow -------------------------------------------------

async function beginLink(http: HttpTransport): Promise<DeviceLinkStart> {
  const res = await http(`${screviBase()}/api/device-pairing/start`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ client: CLIENT, device_name: DEVICE_NAME }),
  });
  const body = await readJson(res);
  if (res.status !== 201 || typeof body.poll_token !== 'string' || typeof body.code !== 'string') {
    const message = typeof body.error === 'string' ? body.error : `status ${res.status}`;
    throw new Error(`Screvi did not start the link: ${message}`);
  }
  return {
    deviceCode: body.poll_token,
    userCode: body.code,
    verificationUri: typeof body.verification_url === 'string' ? body.verification_url : PAIR_PAGE,
    verificationUriComplete: typeof body.verification_url_complete === 'string' ? body.verification_url_complete : undefined,
    interval: Number(body.interval) || 5,
    expiresIn: Number(body.expires_in) || 600,
  };
}

async function pollLink(deviceCode: string, http: HttpTransport): Promise<DeviceLinkPoll> {
  let res: Awaited<ReturnType<HttpTransport>>;
  try {
    res = await http(`${screviBase()}/api/device-pairing/poll`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ poll_token: deviceCode }),
    });
  } catch {
    // A dropped connection says nothing about the code: keep it on screen and ask again.
    return { status: 'pending' };
  }
  const body = await readJson(res);
  if (res.status === 200) {
    switch (body.status) {
      case 'approved':
        return typeof body.api_key === 'string' && body.api_key
          ? { status: 'ok', credential: { key: body.api_key }, accountLabel: ACCOUNT_LABEL }
          : { status: 'error', error: 'Screvi approved the link without a key. Start again.' };
      case 'pending':
        return { status: 'pending' };
      case 'denied':
        return { status: 'denied', error: 'The request was declined in Screvi.' };
      case 'expired':
        return { status: 'expired', error: 'The code expired. Start again.' };
    }
    // An answer cut off before its body arrived: nothing was decided, so ask again.
    return { status: 'pending' };
  }
  return res.status >= 500 || res.status === 429
    ? { status: 'pending' }
    : { status: 'error', error: typeof body.error === 'string' ? body.error : `status ${res.status}` };
}

export const screviConnector: Connector = {
  id: CONNECTOR_ID,
  displayName: 'Screvi',
  tier: 1,
  capabilities: { read: false, write: true },
  carries: ['highlight'],
  credentialKind: 'device_code',
  beta: true,
  // Screvi places the book from our document id, or from its title and author: always send.
  matchBy: 'document',
  validate,
  match,
  push,
  beginLink,
  pollLink,
};
