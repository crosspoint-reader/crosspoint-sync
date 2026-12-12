import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HttpTransport } from '../src/connectors/types.js';
import { DOC, makeTestApp, registerUser } from './helpers.js';

const json = (body: unknown) => ({ status: 200, text: async () => JSON.stringify(body), json: async () => body });

afterEach(() => vi.useRealTimers());

describe('page count lookups during stats', () => {
  it('answers without waiting for a slow catalog and does not start the same lookups twice', async () => {
    const calls: string[] = [];
    const answers: (() => void)[] = [];
    // A catalog that answers only when told to.
    const http: HttpTransport = (url) => new Promise((resolve) => {
      calls.push(url);
      answers.push(() => resolve(json(url.includes('itunes') ? { results: [] } : { docs: [{ title: 'Foundryside', author_name: ['Robert Jackson Bennett'], number_of_pages_median: 500 }] }) as never));
    });
    const { app } = makeTestApp({}, { connectorTransport: http });
    const { headers } = await registerUser(app);
    await app.request('/syncs/progress', {
      method: 'PUT', headers,
      body: JSON.stringify({ document: DOC, progress: '/p[1]', percentage: 0.5, device: 'X4', device_id: 'D', metadata: { title: 'Foundryside', authors: 'Robert Jackson Bennett' } }),
    });

    vi.useFakeTimers();
    const first = app.request('/api/v1/stats/activity', { headers });
    await vi.advanceTimersByTimeAsync(3000);
    const res = await first;
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.books[0].page_count).toBeNull();
    expect(body.page_counts_pending).toBe(1);
    const started = calls.length;
    expect(started).toBeGreaterThan(0);

    // A reload while the lookup still runs does not ask the catalog again.
    const again = app.request('/api/v1/stats/activity', { headers });
    await vi.advanceTimersByTimeAsync(0);
    expect((await again).status).toBe(200);
    expect(calls.length).toBe(started);
    // The overview digest says its page total is still missing a book too.
    const overview = app.request('/api/v1/stats/overview', { headers });
    await vi.advanceTimersByTimeAsync(0);
    expect((await (await overview).json()).page_counts_pending).toBe(1);
    vi.useRealTimers();

    // The catalog answers: the page count is there on the next load.
    while (answers.length) answers.shift()!();
    await vi.waitFor(async () => {
      const body = await (await app.request('/api/v1/stats/activity', { headers })).json();
      expect(body.books[0].page_count).toBe(500);
      expect(body.page_counts_pending).toBe(0);
    });
  });

  it('does not search for a book that already has a cover and a page count', async () => {
    const calls: string[] = [];
    const http: HttpTransport = async (url) => { calls.push(url); return json({ results: [], docs: [] }) as never; };
    const { app, db } = makeTestApp({}, { connectorTransport: http });
    const { headers } = await registerUser(app);
    await app.request('/syncs/progress', {
      method: 'PUT', headers,
      body: JSON.stringify({ document: DOC, progress: '/p[1]', percentage: 0.5, device: 'X4', device_id: 'D', metadata: { title: 'Foundryside', authors: 'Robert Jackson Bennett' } }),
    });
    // Filled in by Hardcover, never by the catalog search: cover_checked_at stays empty.
    db.prepare('UPDATE documents SET cover_url = ?, page_count = 500, cover_checked_at = NULL WHERE document = ?').run('https://example.com/c.jpg', DOC);
    const body = await (await app.request('/api/v1/stats/activity', { headers })).json();
    expect(body.page_counts_pending).toBe(0);
    expect(body.books[0].page_count).toBe(500);
    expect(calls).toHaveLength(0);
  });
});
