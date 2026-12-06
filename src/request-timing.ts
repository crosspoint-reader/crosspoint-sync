import { monitorEventLoopDelay } from 'node:perf_hooks';
import type { MiddlewareHandler } from 'hono';
import { routePath } from 'hono/route';

type Request = { route: string; started: number; finished?: number };

// Requests in progress and those just finished, so a stall can be traced to the request behind it.
const active = new Set<Request>();
let finished: Request[] = [];
let watching = false;

/** A threshold from the environment: unset or invalid takes the default, and 0 logs everything. */
export function threshold(value: string | undefined, fallback: number): number {
  const n = value === undefined || value.trim() === '' ? NaN : Number(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/** Logs requests that took at least `slowMs`, by route pattern rather than URL. A request that
 *  waited behind a stall is slow too, so read these with the stall logs below. */
export function requestTiming(slowMs: number): MiddlewareHandler {
  return async (c, next) => {
    const request: Request = { route: `${c.req.method} ${routePath(c, -1) || c.req.path}`, started: performance.now() };
    active.add(request);
    try {
      await next();
    } finally {
      active.delete(request);
      request.finished = performance.now();
      if (watching) finished.push(request);
      const ms = Math.round(request.finished - request.started);
      if (ms >= slowMs) console.warn(JSON.stringify({ msg: 'slow request', route: request.route, status: c.res.status, ms }));
    }
  };
}

/** Logs each time the event loop is held for at least `stallMs`, with the requests that finished
 *  during the stall (the work that held it runs to completion before timers fire) and those still
 *  running, plus a summary of loop delay every `summaryMs` when it reached the threshold. */
export function watchEventLoop(stallMs: number, summaryMs = 60_000) {
  const TICK = 100;
  watching = true;
  let last = performance.now();
  const tick = setInterval(() => {
    const now = performance.now();
    const stalled = now - last - TICK;
    if (stalled >= stallMs) {
      const during = finished.filter(r => r.finished! > last).map(r => ({ route: r.route, ms: Math.round(r.finished! - r.started) }));
      const running = [...active].map(r => ({ route: r.route, ms: Math.round(now - r.started) }));
      console.warn(JSON.stringify({ msg: 'event loop stalled', ms: Math.round(stalled), finished: during, running }));
    }
    finished = [];
    last = now;
  }, TICK);
  const histogram = monitorEventLoopDelay({ resolution: 20 });
  histogram.enable();
  const summary = setInterval(() => {
    const ms = (ns: number) => Math.round(ns / 1e6);
    if (ms(histogram.max) >= stallMs) {
      console.warn(JSON.stringify({ msg: 'event loop delay', max_ms: ms(histogram.max), p99_ms: ms(histogram.percentile(99)),
        mean_ms: ms(histogram.mean), window_s: summaryMs / 1000 }));
    }
    histogram.reset();
  }, summaryMs);
  tick.unref();
  summary.unref();
  return () => { clearInterval(tick); clearInterval(summary); histogram.disable(); watching = false; finished = []; };
}
