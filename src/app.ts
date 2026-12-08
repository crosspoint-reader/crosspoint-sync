import { readFileSync } from 'node:fs';
import { serveStatic } from '@hono/node-server/serve-static';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import type { DB } from './db/db.js';
import type { Config } from './config.js';
import { sessionOrKeyAuth, type AppEnv } from './auth/middleware.js';
import { kosyncRoutes } from './routes/kosync.js';
import { meRoutes } from './routes/v1/me.js';
import { authRoutes } from './routes/auth.js';
import { accountRoutes } from './routes/account.js';
import { webRoutes, appLinkRoutes } from './routes/web.js';
import { progressRoutes } from './routes/v1/progress.js';
import { bookmarkRoutes } from './routes/v1/bookmarks.js';
import { clippingRoutes } from './routes/v1/clippings.js';
import { koreaderRoutes } from './routes/v1/koreader.js';
import { statsRoutes } from './routes/v1/stats.js';
import { sleepImageRoutes } from './routes/v1/sleep-image.js';
import { documentRoutes } from './routes/v1/documents.js';
import { connectorRoutes, oauthCallbackRoutes } from './routes/v1/connectors.js';
import { profileSettingsRoutes, publicProfileRoutes } from './routes/profile.js';
import { kindleRegisterRoutes } from './routes/v1/kindle-register.js';
import { newspaperOpdsRoutes, newspaperRoutes } from './routes/v1/newspaper.js';
import { catalogRoutes } from './routes/catalog.js';
import { opdsRoutes } from './routes/opds.js';
import { mcpRoutes, mcpTokenRoutes } from './routes/mcp.js';
import { safeFetch, streamingGet } from './safe-fetch.js';
import { createProgressRefresh } from './connectors/refresh.js';
import type { HttpTransport } from './connectors/types.js';
import { libraryCover } from './models/library.js';
import { storeCrossPaperCover } from './models/cover.js';
import { requestTiming, threshold } from './request-timing.js';

// Injected at build time via package.json; read lazily to keep this file dependency-free.
// package.json sits beside src/ and dist/ (and in the image); npm only sets npm_package_version under `npm run`.
export const VERSION = (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version;

export interface AppOptions {
  /** Override the connector HTTP transport (tests inject a fake). */
  connectorTransport?: HttpTransport;
}

export function createApp(db: DB, config: Config, opts: AppOptions = {}): Hono<AppEnv> {
  const { basePath } = config;
  const app = new Hono<AppEnv>();
  app.use('*', requestTiming(threshold(process.env.SLOW_REQUEST_MS, 1000)));
  const refreshProgress = createProgressRefresh(db, opts.connectorTransport);

  // CORS for browser-based kosync clients (PWAs, WebView readers). Applied only
  // to the header-authenticated API surfaces - never to the cookie-based web UI
  // routes (/auth, /account) - so a wildcard origin stays safe: without
  // Access-Control-Allow-Credentials, browsers never attach session cookies.
  const apiCors = cors({
    origin: config.corsOrigins === '*' ? '*' : config.corsOrigins,
    allowMethods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowHeaders: ['Content-Type', 'Accept', 'x-auth-user', 'x-auth-key', 'X-Sleep-Percent'],
    maxAge: 86400,
  });
  app.use('/users/*', apiCors);
  app.use('/syncs/*', apiCors);
  app.use('/api/v1/*', apiCors);
  // Public profile is keyless (no cookie auth), so the same no-credentials CORS is safe.
  app.use('/u/*', apiCors);
  app.use('/healthz', apiCors);

  app.get('/healthz', (c) => c.json({ status: 'ok', version: VERSION }));

  // The full CrossPoint Sync app (same build as the phone/desktop app) at /app/.
  // WEB_APP_DIR is set in the Docker image; locally it falls back to app/dist.
  const webApp = process.env.WEB_APP_DIR ?? 'app/dist';
  app.get('/app', (c) => c.redirect(`${basePath}/app/`));
  app.use(
    '/app/*',
    serveStatic({
      root: webApp,
      rewriteRequestPath: (p) => p.slice(`${basePath}/app`.length),
      onFound: (path, c) => {
        // Vite fingerprints assets; index.html must always be fresh.
        c.header('Cache-Control', path.endsWith('.html') ? 'no-cache' : 'public, max-age=31536000, immutable');
      },
    })
  );

  // Web UI (landing / account pages).
  app.route('/', webRoutes(undefined, basePath));
  app.route('/', oauthCallbackRoutes(db, opts.connectorTransport, basePath));
  // Opt-in public reading profiles (linkable and iframe-embeddable).
  app.route('/', publicProfileRoutes(db, basePath));

  // kosync-compatible API at the root - stock KOReader and current CrossPoint
  // firmware work by changing only the server URL.
  app.route('/', kosyncRoutes(db, config, refreshProgress));

  // Web account session auth (browser signup/login) + kosync link management.
  app.route('/auth', authRoutes(db, config));
  app.route('/account', accountRoutes(db, config));

  // Extended CrossPoint API; accepts either the web session cookie or the
  // device x-auth headers.
  // Library covers have random, unlisted URLs because <img> cannot send library credentials.
  // CrossPaper covers contain only the date and are the same for every account.
  app.get('/api/v1/library/covers/:id', (c) => {
    const id = c.req.param('id');
    const paper = /^crosspaper-(\d{4}-\d{2}-\d{2})$/.exec(id);
    if (paper) {
      const date = paper[1];
      const parsed = new Date(`${date}T00:00:00Z`);
      if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) return c.notFound();
      // Existing installations may hold URLs saved before covers were persisted.
      // Render at most once for such a known edition, then serve its stored bytes.
      const path = `/api/v1/library/covers/${id}`;
      if (!db.prepare('SELECT 1 FROM library_covers WHERE id = ?').get(id)) {
        if (!db.prepare('SELECT 1 FROM documents WHERE cover_url = ? LIMIT 1').get(path)) return c.notFound();
        storeCrossPaperCover(db, date);
      }
      const cover = db.prepare('SELECT data FROM library_covers WHERE id = ?').get(id) as { data: Uint8Array } | undefined;
      if (!cover) return c.notFound();
      return c.body(new Uint8Array(cover.data), 200, {
        'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=31536000, immutable',
      });
    }
    const cover = libraryCover(db, id);
    if (!cover) return c.notFound();
    return c.body(new Uint8Array(cover.data), 200, {
      'Content-Type': cover.content_type,
      'Cache-Control': 'public, max-age=31536000, immutable',
    });
  });

  const v1 = new Hono<AppEnv>();
  v1.use('*', sessionOrKeyAuth(db));
  v1.route('/', progressRoutes(db, refreshProgress));
  v1.route('/', bookmarkRoutes(db));
  v1.route('/', clippingRoutes(db));
  v1.route('/', statsRoutes(db, opts.connectorTransport));
  v1.route('/', koreaderRoutes(db));
  v1.route('/', sleepImageRoutes(db));
  v1.route('/', documentRoutes(db, opts.connectorTransport));
  v1.route('/', connectorRoutes(db, opts.connectorTransport, config.trustProxy, basePath, config.allowHttpLocalhost));
  v1.route('/', meRoutes(db));
  v1.route('/', profileSettingsRoutes(db));
  v1.route('/', newspaperRoutes(db, opts.connectorTransport ?? safeFetch, opts.connectorTransport ?? fetch));
  // The user's OPDS catalogs, served as one at /opds.
  const opds = opdsRoutes(db, config, opts.connectorTransport ?? streamingGet(!!config.opdsAllowPrivate));
  v1.route('/', opds.api);
  // Self-host-only Amazon device registration (off unless explicitly enabled).
  if (config.kindleServerRegistration) {
    v1.route('/', kindleRegisterRoutes(db, opts.connectorTransport, config.trustProxy));
  }
  if (config.mcpEnabled) {
    v1.route('/', mcpTokenRoutes(db));
    app.use('/mcp', cors({
      origin: config.corsOrigins === '*' ? '*' : config.corsOrigins,
      allowMethods: ['POST', 'OPTIONS'],
      allowHeaders: ['Content-Type', 'Accept', 'Authorization', 'Mcp-Protocol-Version', 'Mcp-Session-Id'],
      exposeHeaders: ['WWW-Authenticate'],
      maxAge: 86400,
    }));
    app.route('/', mcpRoutes(db, v1, VERSION));
  }
  app.route('/api/v1', v1);
  // Operator export for an external metadata catalog (off unless a token is set).
  if (config.catalogExportToken) app.route('/api/catalog', catalogRoutes(db, config.catalogExportToken));
  // The daily paper as an OPDS catalog (HTTP Basic), for readers to fetch directly.
  app.route('/', newspaperOpdsRoutes(v1, basePath));
  app.route('/', opds.feeds);

  const root = new Hono<AppEnv>();
  // OS app-link discovery always happens at the domain root.
  root.route('/', appLinkRoutes(basePath));
  if (basePath) root.get(basePath, (c) => c.redirect(`${basePath}/${new URL(c.req.url).search}`, 308));
  root.route(`${basePath}/`, app);
  return root;
}
