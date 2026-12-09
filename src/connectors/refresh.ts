import type { DB } from '../db/db.js';
import { pollConnector } from './fanin.js';
import { fetchTransport, getConnector } from './registry.js';
import { resolveMatch } from './runner.js';
import { getAccount, getMatch } from './store.js';
import type { HttpTransport } from './types.js';
import { importBookorbitStats } from './bookorbit-stats.js';
import { scheduleMicroblogClippings } from './microblog-clippings.js';
import { hasReadingData } from '../models/document.js';

export type ProgressRefresh = (userId: number, document: string) => Promise<void>;

/**
 * Per-book fan-in pullers consulted when a device asks for progress. This
 * runs alongside Jellyfin's and Spotify's hourly polls. BookOrbit also supports manual per-book
 * sync; it does not poll in the background.
 *
 * strict:        a puller whose failure fails the progress GET (BookFusion: its
 *                sidecar matches are treated as authoritative for the position).
 *                Non-strict pullers (Kindle) are best-effort: a sick Amazon session
 *                must never break a device's sync, so errors are logged and skipped.
 * sidecarOnly:   only poll when the match came from the book's plugin sidecar.
 * matchOnDemand: when no match exists yet, resolve one right here, so a read-only
 *                connector still gets auto-matching without fan-out ever running.
 *                Kindle's match searches the uploaded library snapshot plus the
 *                cached purchased-book list; a cold cache costs one network fetch
 *                inside the progress GET, bounded by the refresh deadline. A stale
 *                'not found' is retried only when the credential (which carries
 *                the library) was re-uploaded since.
 *
 * A book with no reading data here (a client asking about every book it holds)
 * has no title or author to search by, so only connectors keyed by our document
 * hash look it up. Their match is dropped again unless the pull brings the book
 * in, so these requests leave no rows behind.
 */
const PER_BOOK_PULLERS: { id: string; strict: boolean; sidecarOnly: boolean; matchOnDemand?: boolean }[] = [
  { id: 'bookfusion', strict: true, sidecarOnly: true },
  { id: 'kindle', strict: false, sidecarOnly: false, matchOnDemand: true },
  { id: 'bookorbit', strict: false, sidecarOnly: false, matchOnDemand: true },
  { id: 'jellyfin', strict: false, sidecarOnly: false, matchOnDemand: true },
  { id: 'spotify', strict: false, sidecarOnly: false, matchOnDemand: true },
  { id: 'audiobookshelf', strict: false, sidecarOnly: false, matchOnDemand: true },
  { id: 'seekquel', strict: false, sidecarOnly: false, matchOnDemand: true },
  { id: 'readest', strict: false, sidecarOnly: false, matchOnDemand: true },
  { id: 'kosync', strict: false, sidecarOnly: false, matchOnDemand: true },
  // Matching lists the whole Reader library, too slow for a progress request; pull matched books only.
  { id: 'readwise-reader', strict: false, sidecarOnly: false },
];

/** Shared by both progress endpoints; only overlapping requests share a refresh. */
export function createProgressRefresh(db: DB, http: HttpTransport = fetchTransport): ProgressRefresh {
  const pending = new Map<string, Promise<void>>();
  return async (userId, document) => {
    try {
      scheduleMicroblogClippings(db, userId, document);
    } catch (err) {
      console.error(JSON.stringify({ msg: 'microblog schedule failed', user_id: userId, document,
        error: err instanceof Error ? err.message : String(err) }));
    }
    const pullers: typeof PER_BOOK_PULLERS = [];
    const firstContact = new Set<string>();
    const known = hasReadingData(db, userId, document);
    // Matches of an unread book, by connector: kept only if the pull brings the book in.
    const tentative = new Map<string, string>();
    for (const p of PER_BOOK_PULLERS) {
      const account = getAccount(db, userId, p.id);
      if (!account?.enabled) continue;
      const byDocument = getConnector(p.id)?.matchBy === 'document';
      let match = getMatch(db, userId, p.id, document);
      if (!match?.external_id && p.matchOnDemand && match?.source !== 'manual' &&
          (!match || match.updated_at < account.updated_at)) {
        if (!known && !byDocument) continue;
        await resolveMatch(db, p.id, userId, document, http).catch(() => null);
        match = getMatch(db, userId, p.id, document);
        if (match?.external_id) firstContact.add(p.id);
      }
      if (!match?.external_id) continue;
      if (p.sidecarOnly && match.source !== 'sidecar') continue;
      if (!known && byDocument && match.source === 'auto') tentative.set(p.id, match.external_id);
      pullers.push(p);
    }
    if (pullers.length === 0) return;
    const forgetTentative = () => {
      if (tentative.size === 0 || hasReadingData(db, userId, document)) return;
      const drop = db.prepare(
        `DELETE FROM connector_matches
         WHERE user_id = ? AND connector_id = ? AND document = ? AND source = 'auto' AND external_id = ?`
      );
      for (const [connectorId, externalId] of tentative) drop.run(userId, connectorId, document, externalId);
    };
    for (const p of pullers) {
      if (!p.strict) continue;
      const account = getAccount(db, userId, p.id);
      if (account && account.status !== 'ok') {
        forgetTentative();
        throw new Error(`${p.id} account needs attention`);
      }
    }
    const key = JSON.stringify([userId, document]);
    const existing = pending.get(key);
    if (existing) return existing;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const error = new DOMException('Progress refresh timed out', 'TimeoutError');
        controller.abort(error);
        reject(error);
      }, 10_000);
    });
    const bounded: HttpTransport = (url, init) => {
      controller.signal.throwIfAborted();
      return http(url, {
        ...init, signal: init.signal ? AbortSignal.any([controller.signal, init.signal]) : controller.signal,
      });
    };
    const refresh = Promise.race([
      Promise.all(
        pullers.map((p) =>
          pollConnector(db, userId, p.id, bounded, {
            document,
            signal: controller.signal,
            throwOnError: p.strict,
            firstContact: firstContact.has(p.id),
          })
        )
      ),
      deadline,
    ]).then(() => {
      if (pullers.some((p) => p.id === 'bookorbit')) {
        void importBookorbitStats(db, userId, http, { document }).catch(() => {});
      }
    }, (error) => {
      // Best-effort pullers must never fail the GET, not even by running out the clock.
      if (pullers.some((p) => p.strict)) throw error;
    }).finally(() => {
      clearTimeout(timer);
      pending.delete(key);
      forgetTentative();
    });
    pending.set(key, refresh);
    return refresh;
  };
}
