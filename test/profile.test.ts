import { describe, expect, it } from 'vitest';
import { DOC, makeTestApp, registerUser } from './helpers.js';
import { acceptsJson, syncStreak } from '../src/routes/profile.js';

describe('public profile', () => {
  it('shows reconciled measured hours in both public representations, with or without snapshots', async () => {
    const { app } = makeTestApp();
    const { headers } = await registerUser(app);
    const { slug } = await (await app.request('/api/v1/profile', { method: 'PUT', headers,
      body: JSON.stringify({ enabled: true }) })).json();
    const yesterday = new Date(Date.now() - 86400000);
    const started_at = yesterday.setUTCHours(12, 0, 0, 0) / 1000;
    const put = async (path: string, body: unknown) => {
      const res = await app.request('/api/v1/stats/' + path, { method: 'PUT', headers, body: JSON.stringify(body) });
      expect(res.status).toBe(200);
    };
    const verify = async (seconds: number) => {
      const summary = await (await app.request('/api/v1/stats/summary', { headers })).json();
      expect(summary.seconds).toBe(seconds);
      const hours = Math.round(seconds / 3600);
      const json = await (await app.request('/u/' + slug, { headers: { accept: 'application/json' } })).json();
      expect(json.stats.hours).toBe(hours);
      expect(await (await app.request('/u/' + slug)).text()).toContain('<b>' + hours + '</b><span>hours read</span>');
    };
    await put('sessions', { device_id: 'stock', items: [{ session_id: 'measured', document: DOC,
      started_at, ended_at: started_at + 7200, seconds: 7200, utc_offset_minutes: 0 }] });
    await verify(7200);
    await put('global', { device_id: 'stock', device: 'Reader', v: 5, seconds: 3600, sessions: 1,
      daily: [{ date: new Date(started_at * 1000).toISOString().slice(0, 10), seconds: 3600 }],
      pages: 0, completed: 0, tod: [0, 0, 0, 0], dow: [0, 0, 0, 0, 0, 0, 0],
      anchor_day: 0, history_b64: '', streak: 0 });
    await verify(7200);
    const other = await registerUser(app);
    const otherProfile = await (await app.request('/api/v1/profile', { method: 'PUT', headers: other.headers,
      body: JSON.stringify({ enabled: true }) })).json();
    const otherJson = await (await app.request('/u/' + otherProfile.slug, { headers: { accept: 'application/json' } })).json();
    expect(otherJson.stats.hours).toBe(0);
    expect(await (await app.request('/u/' + otherProfile.slug)).text()).not.toContain('hours read');
  });

  it('keeps CrossPaper on the shelf while excluding it from the finished count by default', async () => {
    const { app } = makeTestApp();
    const { headers } = await registerUser(app);
    for (const [document, title] of [[DOC, 'A novel'], ['p'.repeat(32), 'CrossPaper Nov 16 2026']] as const) {
      await app.request('/syncs/progress', { method: 'PUT', headers, body: JSON.stringify({ document, progress: 'end', percentage: 1, device: 'X4', device_id: 'x4' }) });
      await app.request('/api/v1/documents', { method: 'PUT', headers, body: JSON.stringify({ items: [{ document, title }] }) });
    }
    const { slug } = (await (await app.request('/api/v1/profile', { method: 'PUT', headers, body: JSON.stringify({ enabled: true }) })).json()) as { slug: string };
    const page = await (await app.request(`/u/${slug}`)).text();
    expect(page).toContain('CrossPaper Nov 16 2026');
    expect(page).toContain('<b>1</b><span>books finished</span>');
    expect(page).not.toContain('Finished <small>2</small>');
    await app.request('/api/v1/account/crosspaper-counts', { method: 'PUT', headers, body: JSON.stringify({ include_finished: true }) });
    expect(await (await app.request(`/u/${slug}`)).text()).toContain('<b>2</b><span>books finished</span>');
  });
  it('is off by default, shows reading and finished books when on, and 404s once off', async () => {
    const { app } = makeTestApp();
    const { headers } = await registerUser(app);
    const other = 'b'.repeat(32);
    for (const [document, title, percentage] of [[DOC, 'Foundryside <b>', 0.4], [other, 'Piranesi', 1]] as const) {
      await app.request('/syncs/progress', { method: 'PUT', headers, body: JSON.stringify({ document, progress: 'x', percentage, device: 'X4', device_id: 'x4' }) });
      await app.request('/api/v1/documents', { method: 'PUT', headers, body: JSON.stringify({ items: [{ document, title }] }) });
      await app.request(`/api/v1/documents/${document}/info`, { method: 'PUT', headers, body: JSON.stringify({ page_count: document === DOC ? 250 : 0 }) });
    }
    expect(await (await app.request('/api/v1/profile', { headers })).json()).toEqual({ slug: null, display_name: null });

    const { slug } = (await (await app.request('/api/v1/profile', { method: 'PUT', headers, body: JSON.stringify({ enabled: true }) })).json()) as { slug: string };
    const page = await app.request(`/u/${slug}`);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('Foundryside &lt;b&gt;');
    expect(html.indexOf('Reading now')).toBeLessThan(html.indexOf('Foundryside'));
    expect(html.indexOf('Finished')).toBeLessThan(html.indexOf('Piranesi'));
    // No device stats uploaded: no reading time, but pages come from the sync history.
    expect(html).not.toContain('hours read');
    expect(html).toContain('<b>100</b><span>pages read</span>');

    await app.request('/api/v1/profile', { method: 'PUT', headers, body: JSON.stringify({ enabled: false }) });
    expect((await app.request(`/u/${slug}`)).status).toBe(404);
  });
  it('serves the same data as JSON on Accept: application/json, newest reading book first, unescaped', async () => {
    const { app } = makeTestApp();
    const { headers, username } = await registerUser(app);
    const other = 'b'.repeat(32);
    // Foundryside is mid-book (reading, 40%), Piranesi is finished (100%).
    for (const [document, title, percentage] of [[DOC, 'Foundryside <b>', 0.4], [other, 'Piranesi', 1]] as const) {
      await app.request('/syncs/progress', { method: 'PUT', headers, body: JSON.stringify({ document, progress: 'x', percentage, device: 'X4', device_id: 'x4' }) });
      await app.request('/api/v1/documents', { method: 'PUT', headers, body: JSON.stringify({ items: [{ document, title }] }) });
    }
    const { slug } = (await (await app.request('/api/v1/profile', { method: 'PUT', headers, body: JSON.stringify({ enabled: true }) })).json()) as { slug: string };

    const res = await app.request(`/u/${slug}`, { headers: { accept: 'application/json' } });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/json');
    const body = (await res.json()) as {
      name: string; slug: string;
      stats: { hours: number; pages: number; finished: number; streak: number };
      reading: Array<{ title: string | null; percentage: number; status: string; last_read_at: number }>;
      finished: Array<{ title: string | null; status: string }>;
    };
    expect(body.name).toBe(username);
    expect(body.slug).toBe(slug);
    // Raw title, not HTML-escaped (the HTML page escapes it).
    expect(body.reading).toEqual([{ title: 'Foundryside <b>', author: null, cover_url: null, status: 'reading', percentage: 0.4, last_read_at: expect.any(Number) }]);
    expect(body.finished.map((b) => b.title)).toEqual(['Piranesi']);
    expect(body.stats.finished).toBe(1);
    // Two representations, one URL: shared caches must vary on Accept.
    expect(res.headers.get('vary')).toContain('Accept');
    // Media type matching is case-insensitive.
    expect((await app.request(`/u/${slug}`, { headers: { accept: 'Application/JSON' } })).status).toBe(200);
    // q=0 explicitly excludes JSON even when the type is named.
    expect(await (await app.request(`/u/${slug}`, { headers: { accept: 'text/html, application/json;q=0' } })).text()).toContain('<!doctype html>');
    // Off-site widgets read the JSON cross-origin: CORS is allowed on the public profile.
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
    // No Accept header (or non-JSON) still returns the HTML page.
    expect(await (await app.request(`/u/${slug}`)).text()).toContain('<!doctype html>');
  });
  it('falls back to the filename when a book has no title', async () => {
    const { app } = makeTestApp();
    const { headers } = await registerUser(app);
    const doc = 'c'.repeat(32);
    await app.request('/syncs/progress', { method: 'PUT', headers, body: JSON.stringify({ document: doc, progress: 'x', percentage: 0.1, device: 'X4', device_id: 'x4' }) });
    await app.request('/api/v1/documents', { method: 'PUT', headers, body: JSON.stringify({ items: [{ document: doc, filename: 'Untitled Book.epub' }] }) });
    const { slug } = (await (await app.request('/api/v1/profile', { method: 'PUT', headers, body: JSON.stringify({ enabled: true }) })).json()) as { slug: string };
    const body = (await (await app.request(`/u/${slug}`, { headers: { accept: 'application/json' } })).json()) as { reading: Array<{ title: string | null }> };
    expect(body.reading[0].title).toBe('Untitled Book');
  });
});

describe('display name', () => {
  it('keeps case and inner spaces, trims, clears when blank, and titles the public page', async () => {
    const { app } = makeTestApp();
    const { headers, username } = await registerUser(app);
    const put = (body: unknown) => app.request('/api/v1/profile', { method: 'PUT', headers, body: JSON.stringify(body) });
    const { slug } = (await (await put({ enabled: true })).json()) as { slug: string };
    expect(await (await app.request(`/u/${slug}`)).text()).toContain(`<h1>${username}'s reading</h1>`);

    expect(await (await put({ display_name: '  Jane  Q. <Reader> ' })).json()).toEqual({ slug, display_name: 'Jane  Q. <Reader>' });
    expect(await (await app.request(`/u/${slug}`)).text()).toContain("<h1>Jane  Q. &lt;Reader&gt;'s reading</h1>");

    expect((await put({ display_name: 'x'.repeat(65) })).status).toBe(400);
    expect((await put({ display_name: 'a\nb' })).status).toBe(400);
    expect((await put({ display_name: 5 })).status).toBe(400);
    expect((await put({})).status).toBe(400);

    expect(await (await put({ display_name: '   ' })).json()).toEqual({ slug, display_name: null });
  });
});

describe('acceptsJson', () => {
  it('selects JSON for plain and mixed-case, rejects q=0 and non-JSON', () => {
    expect(acceptsJson('application/json')).toBe(true);
    expect(acceptsJson('Application/JSON')).toBe(true);
    expect(acceptsJson('text/html, application/json')).toBe(true);
    expect(acceptsJson('application/json;q=0')).toBe(false);
    expect(acceptsJson('application/json;Q=0')).toBe(false);
    expect(acceptsJson('text/html, application/json;q=0')).toBe(false);
    expect(acceptsJson('text/html')).toBe(false);
    expect(acceptsJson(undefined)).toBe(false);
  });
});

describe('syncStreak', () => {
  const now = Date.parse('2026-10-25T12:00:00Z');
  it('counts back from today, or from yesterday when today has no reading', () => {
    expect(syncStreak(['2026-10-23', '2026-10-24', '2026-10-25'], now)).toBe(3);
    expect(syncStreak(['2026-10-22', '2026-10-23', '2026-10-24'], now)).toBe(3);
    expect(syncStreak(['2026-10-21', '2026-10-23'], now)).toBe(0);
  });
});
