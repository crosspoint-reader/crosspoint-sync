import { afterEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { requestTiming, watchEventLoop } from '../src/request-timing.js';

const block = (ms: number) => { const end = Date.now() + ms; while (Date.now() < end); };
const logs = () => (console.warn as unknown as ReturnType<typeof vi.fn>).mock.calls.map(([line]) => JSON.parse(String(line)));
afterEach(() => vi.restoreAllMocks());

describe('request timing', () => {
  it('logs slow requests by route pattern, not URL', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const app = new Hono();
    app.use('*', requestTiming(50));
    app.get('/books/:id', (c) => { if (c.req.param('id') === 'slow') block(80); return c.text('ok'); });
    await app.request('/books/fast?token=x');
    await app.request('/books/slow?token=x');
    expect(logs()).toEqual([{ msg: 'slow request', route: 'GET /books/:id', status: 200, ms: expect.any(Number) }]);
    // Logged only at or over the threshold; the blocked handler's own timer can read a millisecond short of 80.
    expect(logs()[0].ms).toBeGreaterThanOrEqual(50);
  });

  it('names the request that held the event loop', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const stop = watchEventLoop(200);
    const app = new Hono();
    app.use('*', requestTiming(10_000));
    app.post('/stats', (c) => { block(400); return c.text('ok'); });
    await new Promise(r => setTimeout(r, 150));
    await app.request('/stats', { method: 'POST' });
    await new Promise(r => setTimeout(r, 250));
    stop();
    const stall = logs().find(l => l.msg === 'event loop stalled');
    expect(stall).toMatchObject({ finished: [{ route: 'POST /stats' }], running: [] });
    expect(stall.ms).toBeGreaterThanOrEqual(200);
  });
});
