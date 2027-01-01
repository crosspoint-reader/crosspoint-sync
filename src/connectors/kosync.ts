import crypto from 'node:crypto';
import {
  ConnectorOperationError,
  type Connector,
  type ConnectorContext,
  type Credential,
  type DocumentMeta,
  type HttpTransport,
  type InboundChange,
  type Match,
  type OutboundEvent,
  type PushResult,
  type ValidateResult,
} from './types.js';
import { documentMeta } from './store.js';

/**
 * External kosync mirror connector. Keeps reading progress in step with ANOTHER
 * kosync server (e.g. sync.koreader.rocks, a friend's server, or a second
 * CrossPoint Sync instance), both ways, so other KOReader devices stay in sync.
 *
 * This is the simplest connector: kosync keys progress by the same 32-hex
 * document hash we already have, so there is NO book matching. It also speaks
 * the exact protocol we store, so mirroring is lossless (we can forward the rich
 * position + metadata superset; a plain kosync target ignores the extras).
 *
 * Fan-in is per book, when a device asks for progress or on "Sync now": the
 * target's newest place wins if it is newer than ours and is not our own push.
 */

/** device_id on everything we push, so a pull can tell our own echo apart. */
export const MIRROR_DEVICE_ID = 'crosspoint-sync-mirror';

// One per running server, so an account with the same id on another instance never matches.
const INSTANCE = crypto.randomUUID();
/** Sent with a push: tells this server when the push lands on the account it came from. */
export const mirrorOrigin = (userId: number): string => `${INSTANCE}:${userId}`;

interface KosyncCred extends Credential {
  server: string;
  username: string;
  password: string;
}

function parseCred(cred: Credential): KosyncCred | null {
  const server = typeof cred.server === 'string' ? cred.server.trim() : '';
  const username = typeof cred.username === 'string' ? cred.username.trim() : '';
  const password = typeof cred.password === 'string' ? cred.password : '';
  if (!server || !username || !password) return null;
  return { server, username, password };
}

function md5(s: string): string {
  return crypto.createHash('md5').update(s).digest('hex');
}

/** Normalize a server URL: add scheme if missing, strip trailing slashes. */
export function baseUrl(server: string): string {
  let url = server.includes('://') ? server : `https://${server}`;
  while (url.endsWith('/')) url = url.slice(0, -1);
  return url;
}

const BAD_LOGIN = 'invalid sync credentials';

/** Same server and user, however the URL is typed. */
export function kosyncAccountKey(cred: Credential): string {
  return `${new URL(baseUrl(String(cred.server).trim())).href} ${String(cred.username).trim()}`;
}

function authHeaders(c: KosyncCred): Record<string, string> {
  // Calibre-Web (Automated) serves kosync under /kosync and only accepts Basic auth.
  // Only send the plaintext password there; stock kosync servers get the md5 key alone.
  const basic: Record<string, string> = baseUrl(c.server).endsWith('/kosync')
    ? { authorization: `Basic ${Buffer.from(`${c.username}:${c.password}`).toString('base64')}` }
    : {};
  return {
    ...basic,
    'x-auth-user': c.username,
    'x-auth-key': md5(c.password),
    accept: 'application/vnd.koreader.v1+json',
    'content-type': 'application/json',
  };
}

async function validate(cred: Credential, http: HttpTransport): Promise<ValidateResult> {
  const c = parseCred(cred);
  if (!c) return { ok: false, error: 'server, username and password are required' };
  try {
    const res = await http(`${baseUrl(c.server)}/users/auth`, {
      method: 'GET',
      headers: authHeaders(c),
    });
    // Not the username: for Komga that is an API key.
    if (res.status === 200) return { ok: true, accountLabel: c.server.replace(/^https?:\/\//i, '') };
    // Komga answers 403 for a wrong API key.
    if (res.status === 401 || res.status === 403) return { ok: false, error: BAD_LOGIN };
    return { ok: false, error: `unexpected status ${res.status}` };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** 403 is a refused book on KOReader's server, but a refused API key on Komga. */
async function loginRefused(status: number, cred: Credential, http: HttpTransport): Promise<boolean> {
  return status === 401 || (status === 403 && (await validate(cred, http)).error === BAD_LOGIN);
}

// The document hash is the kosync document id: matching is identity, no network.
async function match(_cred: Credential, doc: DocumentMeta, _http: HttpTransport): Promise<Match | null> {
  return { externalId: doc.document, confidence: 1 };
}

async function push(
  cred: Credential,
  m: Match,
  ev: OutboundEvent,
  http: HttpTransport,
  ctx?: ConnectorContext
): Promise<PushResult> {
  const c = parseCred(cred);
  if (!c) return { ok: false, retryable: false, needsReauth: true, error: 'bad credential' };

  const percentage = Math.max(0, Math.min(1, ev.percentage ?? 0));
  const body: Record<string, unknown> = {
    document: m.externalId,
    // kosync servers reject an empty progress string; fall back to the percentage.
    progress: ev.progress && ev.progress.length > 0 ? ev.progress : String(percentage),
    percentage,
    device: 'CrossPoint Sync',
    device_id: MIRROR_DEVICE_ID,
  };
  // Forward the rich position superset (a plain kosync target ignores it).
  if (ev.position) body.position = ev.position;
  // Book metadata in the KOReader progress format, so a CrossPoint Sync target can
  // show the book (a plain kosync target ignores it).
  if (ctx) {
    const meta = documentMeta(ctx.db, ctx.userId, ev.document);
    const metadata = Object.fromEntries(
      Object.entries({ title: meta.title, authors: meta.author, filename: meta.filename }).filter(([, v]) => v)
    );
    if (Object.keys(metadata).length) body.metadata = metadata;
  }

  try {
    const res = await http(`${baseUrl(c.server)}/syncs/progress`, {
      method: 'PUT',
      headers: { ...authHeaders(c), ...(ctx && { 'x-crosspoint-origin': mirrorOrigin(ctx.userId) }) },
      body: JSON.stringify(body),
    });
    if (res.status === 200 || res.status === 202) return { ok: true };
    // Komga answers 404 for a book it doesn't have: normal when each server holds different books.
    if (res.status === 404) return { ok: true, note: 'This server does not have this book.' };
    if (await loginRefused(res.status, cred, http)) return { ok: false, retryable: false, needsReauth: true, error: 'unauthorized' };
    if (res.status === 429) return { ok: false, retryable: true, error: 'rate limited' };
    if (res.status >= 500) return { ok: false, retryable: true, error: `server ${res.status}` };
    return { ok: false, retryable: false, error: `unexpected status ${res.status}` };
  } catch (err) {
    return { ok: false, retryable: true, error: err instanceof Error ? err.message : String(err) };
  }
}

async function pullProgress(cred: Credential, m: Match, http: HttpTransport): Promise<InboundChange | null> {
  const c = parseCred(cred);
  if (!c) return null;
  const res = await http(`${baseUrl(c.server)}/syncs/progress/${encodeURIComponent(m.externalId)}`, {
    method: 'GET',
    // Tells a CrossPoint Sync target not to pull from its own mirrors while answering
    // (two instances mirroring each other would otherwise wait on one another).
    headers: { ...authHeaders(c), 'x-crosspoint-mirror': '1' },
  });
  if (await loginRefused(res.status, cred, http)) throw new ConnectorOperationError('unauthorized', false, true);
  if (res.status >= 500 || res.status === 429) throw new ConnectorOperationError(`server ${res.status}`, true);
  if (res.status !== 200) return null;
  // A book the target has never seen is 200 with an empty object.
  const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || typeof body.progress !== 'string' || !body.progress || typeof body.percentage !== 'number' ||
      body.device_id === MIRROR_DEVICE_ID) return null;
  // Some servers send no time (Komga): their position only counts when further ahead.
  const undated = body.timestamp === undefined;
  if (!undated && typeof body.timestamp !== 'number') return null;
  const percentage = Math.max(0, Math.min(1, body.percentage));
  return {
    externalId: m.externalId, percentage, progress: body.progress,
    finished: percentage >= 0.999, updatedAtMs: undated ? Date.now() : Number(body.timestamp) * 1000,
    furthestReadOnly: undated,
  };
}

export const kosyncConnector: Connector = {
  id: 'kosync',
  displayName: 'Another KOSync server',
  tier: 1,
  capabilities: { read: true, write: true },
  carries: ['progress', 'finished'],
  credentialKind: 'kosync',
  beta: false,
  // Keyed by our document hash, not book metadata: always mirror.
  matchBy: 'document',
  validate,
  match,
  push,
  pullProgress,
};
