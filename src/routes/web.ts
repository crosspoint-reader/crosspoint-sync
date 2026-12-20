import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import { getCookie } from 'hono/cookie';
import { sessionAccount, type AppEnv } from '../auth/middleware.js';
import type { DB } from '../db/db.js';
import { SESSION_COOKIE, verifySession } from '../auth/session.js';
import { extensionZip } from '../kindle-zip.js';
import { HARDCOVER_NEW_KEY_URL, HARDCOVER_SCOPES } from '../connectors/hardcover.js';
import { KOSYNC_IDS } from '../connectors/registry.js';
import { landingPage, metaTags } from './landing.js';
import { GUIDES, SITE, guidePage, guidesIndex, llmsTxt, sitemapXml } from './guides.js';

/**
 * Minimal server-rendered web UI (no framework, no build step, no deps). Styled
 * to match the CrossPoint Reader site: Inter (UI) + Lora (display) + Geist Mono,
 * stone neutrals with the forest-green brand accent, white cards on stone-50.
 * Pages are static HTML calling the JSON /auth and /api/v1 endpoints via fetch;
 * the session cookie authenticates automatically (same-origin).
 */

const ASSETS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'assets');
const LOGO = fs.readFileSync(path.join(ASSETS_DIR, 'logo.png'));
const FAVICON = fs.readFileSync(path.join(ASSETS_DIR, 'favicon.png'));
const OG_IMAGE = fs.readFileSync(path.join(ASSETS_DIR, 'og.jpg'));

// Service app icons, served at /icons/:id.png. Loaded once at boot; a missing
// file just means no icon for that service (the UI falls back gracefully).
const SERVICE_ICONS = new Map<string, Buffer>();
for (const id of ['kosync', 'hardcover', 'audiobookshelf', 'jellyfin', 'bookfusion', 'readwise', 'readwise-books', 'microblog', 'bookorbit', 'seekquel', 'screvi', 'readest', 'elevenreader', 'spotify', 'kindle']) {
  try {
    SERVICE_ICONS.set(id, fs.readFileSync(path.join(ASSETS_DIR, 'icons', `${id}.png`)));
  } catch {
    /* icon optional */
  }
}
// Web fonts, self-hosted (Latin subsets copied from the app's @fontsource
// packages) so pages make no third-party requests. Served at /fonts/:file.
const FONTS = new Map<string, Buffer>();
for (const f of fs.readdirSync(path.join(ASSETS_DIR, 'fonts'))) {
  if (f.endsWith('.woff2')) FONTS.set(f, fs.readFileSync(path.join(ASSETS_DIR, 'fonts', f)));
}
export function fontFaces(basePath: string): string {
  const face = (family: string, file: string, weight: string) =>
    `@font-face{font-family:"${family}";src:url(${basePath}/fonts/${file}) format("woff2");font-weight:${weight};font-style:normal;font-display:swap}`;
  return [
    face('InterVariable', 'inter-latin-wght-normal.woff2', '100 900'),
    face('Lora', 'lora-latin-400-normal.woff2', '400'),
    face('Lora', 'lora-latin-500-normal.woff2', '500'),
    face('Lora', 'lora-latin-600-normal.woff2', '600'),
    face('Lora', 'lora-latin-700-normal.woff2', '700'),
    face('Geist Mono', 'geist-mono-latin-400-normal.woff2', '400'),
    face('Geist Mono', 'geist-mono-latin-500-normal.woff2', '500'),
    face('Caveat', 'caveat-latin-500-normal.woff2', '500'),
    face('Caveat', 'caveat-latin-600-normal.woff2', '600'),
  ].join('');
}

// Landing page screenshots (the real app with a demo account), served at /landing/:file.
const LANDING_IMAGES = new Map<string, Buffer>();
for (const f of fs.readdirSync(path.join(ASSETS_DIR, 'landing'))) {
  if (f.endsWith('.webp')) LANDING_IMAGES.set(f, fs.readFileSync(path.join(ASSETS_DIR, 'landing', f)));
}

// Readwise Reader shares the Readwise icon.
if (SERVICE_ICONS.has('readwise')) SERVICE_ICONS.set('readwise-reader', SERVICE_ICONS.get('readwise')!);
for (const id of KOSYNC_IDS.slice(1)) if (SERVICE_ICONS.has('kosync')) SERVICE_ICONS.set(id, SERVICE_ICONS.get('kosync')!);

const STYLE = `
  :root {
    color-scheme: light;
    --stone-50:#fafaf9; --stone-100:#f5f5f4; --stone-200:#e7e5e4; --stone-300:#d6d3d1;
    --stone-400:#a8a29e; --stone-500:#78716c; --stone-600:#57534e; --stone-700:#44403c;
    --stone-900:#1c1917; --stone-950:#0c0a09;
    --brand-50:#f0f5f3; --brand-100:#d6e5de; --brand-400:#69917d; --brand-500:#4a7a62;
    --brand-600:#3d6652; --brand-700:#315243;
    --ring:rgba(12,10,9,0.05);
  }
  * { box-sizing:border-box; }
  html { -webkit-text-size-adjust:100%; }
  body {
    margin:0; background:var(--stone-50); color:var(--stone-900);
    font-family:"InterVariable","Inter",ui-sans-serif,system-ui,sans-serif;
    font-feature-settings:"cv02","cv03","cv04","cv11";
    -webkit-font-smoothing:antialiased;
  }
  .display { font-family:"Lora",ui-serif,serif; }
  .mono { font-family:"Geist Mono",ui-monospace,monospace; }

  header.site {
    position:sticky; top:0; z-index:40;
    border-bottom:1px solid rgba(231,229,228,0.8);
    background:rgba(250,250,249,0.8); backdrop-filter:blur(12px);
  }
  header.site .bar { max-width:64rem; margin:0 auto; padding:14px 20px; position:relative;
    display:flex; align-items:center; justify-content:center; gap:16px; }
  header.site .bar #logout { position:absolute; right:20px; top:50%; transform:translateY(-50%); }
  .wordmark { display:flex; align-items:center; gap:10px; text-decoration:none; }
  .wordmark img { width:28px; height:28px; border-radius:6px; display:block; }
  .wordmark span { font-family:"Lora",serif; font-weight:600; font-size:16px;
    letter-spacing:-0.01em; color:var(--stone-900); }
  .wordmark .accent { color:var(--brand-600); }

  .wrap { max-width:32rem; margin:0 auto; padding:44px 20px 96px; }
  .center { text-align:center; }
  .eyebrow { display:inline-flex; align-items:center; gap:7px; font-size:12px; font-weight:600;
    letter-spacing:0.08em; text-transform:uppercase; color:var(--brand-600); }
  .eyebrow::before { content:""; width:16px; height:1px; background:var(--brand-400); display:inline-block; }
  h1 { font-family:"Lora",serif; font-weight:600; font-size:30px; line-height:1.15;
    letter-spacing:-0.015em; margin:14px 0 0; color:var(--stone-900); }
  .sub { color:var(--stone-600); margin:12px 0 0; line-height:1.6; }

  .card { background:#fff; border-radius:12px; box-shadow:0 0 0 1px var(--ring); padding:24px; }
  .card + .card { margin-top:16px; }
  .card h2 { font-size:13px; font-weight:600; text-transform:uppercase; letter-spacing:0.05em;
    color:var(--stone-500); margin:0 0 14px; }

  label { display:block; font-size:14px; font-weight:500; color:var(--stone-700); margin:0 0 6px; }
  input { width:100%; padding:10px 14px; border:1px solid var(--stone-200); border-radius:8px;
    background:var(--stone-50); color:var(--stone-900); font-size:14px; }
  input::placeholder { color:var(--stone-400); }
  input:focus { outline:none; border-color:var(--brand-400); box-shadow:0 0 0 3px rgba(74,122,98,0.15); }

  button { appearance:none; border:0; border-radius:8px; padding:10px 16px; font-size:14px;
    font-weight:600; cursor:pointer; font-family:inherit; }
  button.primary { background:var(--brand-500); color:#fff; box-shadow:0 1px 2px rgba(0,0,0,0.06); }
  button.primary:hover { background:var(--brand-600); }
  a.primary { display:block; text-align:center; border-radius:8px; padding:10px 16px; font-size:14px; font-weight:600;
    background:var(--brand-500); color:#fff; text-decoration:none; }
  a.primary:hover { background:var(--brand-600); }
  button.ghost { background:#fff; color:var(--stone-700); box-shadow:0 0 0 1px var(--stone-200); }
  button.ghost:hover { background:var(--stone-50); }
  button.danger { background:#fff; color:#b91c1c; box-shadow:0 0 0 1px #f0cccc; }
  button.danger:hover { background:#fef2f2; }
  button.copied { color:var(--brand-700); box-shadow:0 0 0 1px var(--brand-100); background:var(--brand-50); opacity:1; }
  button:disabled { opacity:.5; cursor:default; }
  button.copied:disabled { opacity:1; }
  button.full { width:100%; }
  .mt { margin-top:14px; }

  .row { display:flex; align-items:center; justify-content:space-between; gap:14px; }
  .muted { color:var(--stone-500); font-size:13px; line-height:1.55; }
  .pill { font-size:11px; font-weight:600; padding:2px 9px; border-radius:999px;
    box-shadow:0 0 0 1px var(--stone-200); color:var(--stone-500); text-transform:uppercase; letter-spacing:0.03em; }
  .pill.ok { color:var(--brand-700); box-shadow:0 0 0 1px var(--brand-100); background:var(--brand-50); }
  .pill.warn { color:#9a7a2e; box-shadow:0 0 0 1px #ecdcae; background:#faf5e6; }
  .unlink-link { font-size:12px; font-weight:600; color:var(--stone-400); text-decoration:none; margin-left:2px; }
  .unlink-link:hover { color:#b91c1c; text-decoration:underline; }
  .grp { font-size:12px; text-transform:uppercase; letter-spacing:0.04em; color:var(--stone-400); margin:12px 0 4px; }

  code.token { display:block; margin:12px 0; padding:12px 14px; background:var(--stone-50);
    box-shadow:0 0 0 1px var(--stone-200); border-radius:8px; font-family:"Geist Mono",monospace;
    font-size:13px; word-break:break-all; color:var(--stone-900); }
  .notice { margin-top:16px; padding:14px 16px; background:var(--brand-50); border-radius:8px; }
  .notice b { color:var(--brand-700); }
  .err { color:#b91c1c; font-size:13px; min-height:18px; margin-top:8px; }
  .foot { text-align:center; color:var(--stone-400); font-size:12px; margin-top:28px; }
  .foot a { color:var(--stone-500); }
  a { color:var(--brand-600); text-decoration:none; }
  a:hover { text-decoration:underline; }

  /* Faint Free-Ink paper grain across the whole page (behind content). */
  body::before { content:""; position:fixed; inset:0; z-index:0; pointer-events:none; opacity:0.045;
    background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='160' height='160'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='0.9' numOctaves='2' stitchTiles='stitch'/%3E%3C/filter%3E%3Crect width='100%25' height='100%25' filter='url(%23n)'/%3E%3C/svg%3E");
    background-size:160px 160px; }
  header.site, .wrap { position:relative; z-index:1; }

  .wrap.wide { max-width:48rem; }
  .narrow { max-width:24rem; margin:0 auto; }
  /* hand-lettered "or" divider between the auth cards */
  .or { display:flex; align-items:center; gap:14px; margin:14px 2px; }
  .or::before, .or::after { content:""; flex:1; height:0;
    border-top:2px solid var(--stone-200); border-radius:2px;
    -webkit-mask-image:linear-gradient(90deg,transparent,#000 20%,#000 80%,transparent);
            mask-image:linear-gradient(90deg,transparent,#000 20%,#000 80%,transparent); }
  .or span { font-family:"Caveat",cursive; font-weight:600; font-size:24px; color:var(--stone-500);
    transform:rotate(-6deg); line-height:1; }
  /* soft brand wash behind the hero */
  .hero { text-align:center; padding:24px 20px 8px; position:relative; border-radius:16px;
    background:linear-gradient(160deg, var(--stone-50), #fff 55%, var(--brand-50) 130%); }
  .hero h1 { font-size:38px; }
  .hero h1 .mark { position:relative; white-space:nowrap; }
  /* hand-drawn underline under the emphasized word */
  .hero h1 .mark::after { content:""; position:absolute; left:-2%; right:-2%; bottom:-2px; height:12px;
    background:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 200 12' preserveAspectRatio='none'%3E%3Cpath d='M2 8 C 45 2, 80 11, 120 6 S 188 3, 198 7' stroke='%234a7a62' stroke-width='3' fill='none' stroke-linecap='round'/%3E%3C/svg%3E") bottom/100% 100% no-repeat; }
  .hero .sub { max-width:34rem; margin-left:auto; margin-right:auto; font-size:17px; }
  /* Caveat hand-lettered eyebrow + annotations */
  .eyebrow-hand { font-family:"Caveat",cursive; font-weight:600; font-size:22px; color:var(--brand-600);
    display:inline-block; transform:rotate(-1.5deg); margin:0; }
  .annotate { display:inline-flex; align-items:center; gap:6px; font-family:"Caveat",cursive;
    font-weight:600; font-size:19px; color:var(--stone-500); transform:rotate(-2deg); }
  .annotate svg { width:38px; height:22px; color:var(--stone-400); flex:0 0 auto; }
  .cta { display:flex; gap:10px; justify-content:center; align-items:center; margin-top:24px; flex-wrap:wrap; }
  .cta a { text-decoration:none; }
  .step { display:flex; gap:16px; padding:16px 0; border-top:1px solid var(--stone-200); }
  .step:first-child { border-top:0; padding-top:4px; }
  .step .n { flex:0 0 30px; height:30px; border-radius:999px; background:var(--brand-50);
    color:var(--brand-700); box-shadow:0 0 0 1px var(--brand-100); display:flex;
    align-items:center; justify-content:center; font-weight:700; font-size:14px; }
  .step h3 { margin:3px 0 4px; font-size:15px; }
  .step p { margin:0; color:var(--stone-600); line-height:1.55; }
  .svc { display:flex; justify-content:space-between; align-items:flex-start; gap:14px;
    padding:14px 0; border-top:1px solid var(--stone-200); }
  .svc:first-child { border-top:0; }
  .svc .name { font-weight:600; }
  .svc .desc { color:var(--stone-600); font-size:13px; margin-top:2px; line-height:1.5; }
  .lead { display:flex; gap:12px; align-items:flex-start; min-width:0; }
  .svc-icon { width:34px; height:34px; border-radius:8px; flex:0 0 auto; object-fit:cover;
    box-shadow:0 1px 2px rgba(0,0,0,0.12); }
  .sync-book { padding:14px 0; border-top:1px solid var(--stone-200); }
  .sync-book:first-child { border-top:0; padding-top:0; }
  .sync-book:last-child { padding-bottom:0; }
  .sync-book .title { font-weight:600; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .sync-book .meta { color:var(--stone-500); font-size:12px; margin-top:3px; }
  .sync-book .actions { display:flex; align-items:center; gap:10px; flex:0 0 auto; }
  button.sm { padding:6px 11px; font-size:13px; }
  .progress-track { height:6px; border-radius:999px; background:var(--stone-100); overflow:hidden; margin-top:10px; }
  .progress-fill { height:100%; border-radius:inherit; background:var(--brand-500); }
`;

function shell(basePath: string, title: string, body: string, wide = false): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} · CrossPoint Sync</title>
${metaTags(`${title} · CrossPoint Sync`)}
<link rel="icon" type="image/png" href="${basePath}/favicon.png">
<link rel="preload" href="${basePath}/fonts/inter-latin-wght-normal.woff2" as="font" type="font/woff2" crossorigin>
<style>${fontFaces(basePath)}${STYLE}</style></head>
<body>
<header class="site"><div class="bar">
  <a class="wordmark" href="https://crosspointreader.com"><img src="${basePath}/logo.png" alt=""><span>CrossPoint <span class="accent">Sync</span></span></a>
  ${title === 'Account' ? '<button class="ghost" id="logout">Sign out</button>' : ''}
</div></header>
<div class="wrap${wide ? ' wide' : ''}">${body}</div>
</body></html>`;
}

const SECTION = 'font-size:13px;text-transform:uppercase;letter-spacing:0.05em;color:var(--stone-500);margin:32px 0 12px;';

const LANDING = (basePath: string) => shell(basePath,
  'Sync your reading',
  `<div class="hero">
     <p class="eyebrow-hand">read on every device</p>
     <h1>Your reading, in sync <span class="mark">everywhere</span></h1>
     <p class="sub">A KOReader-compatible sync server for your e-reader. It keeps your reading progress in sync across devices, and pushes it out to the reading services you already use.</p>
     <div class="cta">
       <a href="#get-started"><button class="primary">Get started</button></a>
       <span class="annotate">
         <svg viewBox="0 0 40 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M38 20 C 30 22, 18 20, 5 8"/><path d="M5 8 l 0.5 7"/><path d="M5 8 l 7.5 0.5"/></svg>
         free &amp; open source
       </span>
     </div>
   </div>

   <h2 id="how" style="${SECTION}margin-top:44px">How it works</h2>
   <div class="card">
     <div class="step"><div class="n">1</div><div>
       <h3>Point your reader at CrossPoint Sync</h3>
       <p>In your reader's KOReader Sync settings, use this server with your sync account. It is standard KOSync, so there is nothing extra to install.</p></div></div>
     <div class="step"><div class="n">2</div><div>
       <h3>Just read</h3>
       <p>Your reading progress and finished books sync to your account automatically, and stay in sync across all your devices.</p></div></div>
     <div class="step"><div class="n">3</div><div>
       <h3>Link your services</h3>
       <p>Connect services like Hardcover and other sync servers. Your reading flows out to them as you go, and "Sync now" backfills the books you have already read.</p></div></div>
   </div>

   <h2 style="${SECTION}">Services you can link</h2>
   <div class="card">
     <div class="svc"><div class="lead"><img class="svc-icon" src="${basePath}/icons/bookfusion.png" alt="" width="34" height="34"><div><div class="name">BookFusion</div>
       <div class="desc">Sync reading positions both ways for books downloaded from BookFusion.</div></div></div>
       <span class="pill">ready</span></div>
     <div class="svc"><div class="lead"><img class="svc-icon" src="${basePath}/icons/kosync.png" alt="" width="34" height="34"><div><div class="name">Another KOSync server</div>
       <div class="desc">Sync your progress both ways with sync.koreader.rocks or your own server, so your other KOReader devices stay in sync too.</div></div></div>
       <span class="pill">ready</span></div>
     <div class="svc"><div class="lead"><img class="svc-icon" src="${basePath}/icons/hardcover.png" alt="" width="34" height="34"><div><div class="name">Hardcover</div>
       <div class="desc">Keep your Hardcover shelf and reading progress up to date automatically.</div></div></div>
       <span class="pill">ready</span></div>
     <div class="svc"><div class="lead"><img class="svc-icon" src="${basePath}/icons/microblog.png" alt="" width="34" height="34"><div><div class="name">Micro.blog</div>
       <div class="desc">Keep your Currently reading and Finished reading bookshelves up to date automatically.</div></div></div>
       <span class="pill">ready</span></div>
     <div class="svc"><div class="lead"><img class="svc-icon" src="${basePath}/icons/readwise.png" alt="" width="34" height="34"><div><div class="name">Readwise</div>
       <div class="desc">Send the passages you highlight on your reader to Readwise.</div></div></div>
       <span class="pill">ready</span></div>
     <div class="svc"><div class="lead"><img class="svc-icon" src="${basePath}/icons/readwise.png" alt="" width="34" height="34"><div><div class="name">Readwise Reader</div>
       <div class="desc">Archive books in Reader when you finish them, and bring your Reader progress back.</div></div></div>
       <span class="pill">ready</span></div>
     <div class="svc"><div class="lead"><img class="svc-icon" src="${basePath}/icons/audiobookshelf.png" alt="" width="34" height="34"><div><div class="name">Audiobookshelf</div>
       <div class="desc">Keep your place between the ebook and the audiobook, both ways. Read some, then pick up listening right where you left off.</div></div></div>
       <span class="pill">ready</span></div>
     <div class="svc"><div class="lead"><img class="svc-icon" src="${basePath}/icons/jellyfin.png" alt="" width="34" height="34"><div><div class="name">Jellyfin</div>
       <div class="desc">Sync reading progress with books on your Jellyfin server (12.0+).</div></div></div>
       <span class="pill warn">beta</span></div>
     <div class="svc"><div class="lead"><img class="svc-icon" src="${basePath}/icons/bookorbit.png" alt="" width="34" height="34"><div><div class="name">BookOrbit</div>
       <div class="desc">Keep your place in sync, both ways, with your own BookOrbit library. Import reading time and session history for matched books. Clippings show up as highlights, and finished books are marked Read.</div></div></div>
       <span class="pill warn">beta</span></div>
     <div class="svc"><div class="lead"><img class="svc-icon" src="${basePath}/icons/seekquel.png" alt="" width="34" height="34"><div><div class="name">Seekquel</div>
       <div class="desc">Log your reading in Seekquel, a book tracker: where you are in each book, the books you finish, your reading time, and your highlights.</div></div></div>
       <span class="pill warn">beta</span></div>
     <div class="svc"><div class="lead"><img class="svc-icon" src="${basePath}/icons/screvi.png" alt="" width="34" height="34"><div><div class="name">Screvi</div>
       <div class="desc">Send your clippings to Screvi, where you keep, search and review your highlights. They land on the matching book in your library.</div></div></div>
       <span class="pill warn">beta</span></div>
     <div class="svc"><div class="lead"><img class="svc-icon" src="${basePath}/icons/readest.png" alt="" width="34" height="34"><div><div class="name">Readest</div>
       <div class="desc">Keep your place in sync, both ways, with the Readest reading app. Clippings show up as highlights.</div></div></div>
       <span class="pill warn">beta</span></div>
     <p style="font-family:'Caveat',cursive;font-weight:600;font-size:19px;color:var(--brand-600);margin:16px 0 0;transform:rotate(-1deg)">more on the way, and it's all open source</p>
   </div>

   <div class="narrow">
     <h2 id="get-started" style="${SECTION}text-align:center">Get started</h2>
     <div class="card">
       <h2>Create account</h2>
       <label for="su">Choose a handle</label>
       <input id="su" autocomplete="username" placeholder="e.g. julia" />
       <button class="primary full mt" id="signup">Create account</button>
       <div class="err" id="suErr"></div>
       <div id="tokenBox" hidden>
         <div class="notice">
           <p style="margin:0 0 4px"><b>Save your login token now.</b> It won't be shown again.</p>
           <p class="muted" style="margin:0">This is how you sign into this website. It is not your reader password. You set up your reader sync separately, inside.</p>
         </div>
         <code class="token" id="tokenVal"></code>
         <div class="row">
           <button class="ghost" id="copyTok">Copy token</button>
           <a href="${basePath}/account">Continue &rarr;</a>
         </div>
       </div>
     </div>

     <div class="or"><span>or</span></div>

     <div class="card">
       <h2>Sign in</h2>
       <label for="ksu">Sync username</label>
       <input id="ksu" autocomplete="username" placeholder="your reader sync username" />
       <label for="ksp" style="margin-top:10px">Sync password</label>
       <input id="ksp" type="password" autocomplete="current-password" />
       <button class="primary full mt" id="ksLogin">Sign in</button>
       <div class="err" id="ksLoginErr"></div>
       <p class="muted" style="margin-top:14px"><a href="#" id="tokToggle">Have a login token instead?</a></p>
       <div id="tokBox" hidden style="margin-top:6px">
         <label for="li">Login token</label>
         <input id="li" class="mono" placeholder="xp1_…" autocomplete="off" />
         <button class="ghost full mt" id="login">Sign in with token</button>
         <div class="err" id="liErr"></div>
       </div>
     </div>
   </div>

   <p class="foot"><a href="https://github.com/crosspoint-reader/crosspoint-sync">Want to self host this?</a></p>

<script>
const $ = (id) => document.getElementById(id);
async function post(url, body) {
  const r = await fetch(url, { method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify(body) });
  return { ok: r.ok, data: await r.json().catch(()=>({})) };
}
$('signup').onclick = async () => {
  $('suErr').textContent = '';
  const { ok, data } = await post('${basePath}/auth/signup', { handle: $('su').value.trim() });
  if (!ok) { $('suErr').textContent = data.error || 'Something went wrong'; return; }
  $('tokenVal').textContent = data.token;
  $('tokenBox').hidden = false;
  $('signup').disabled = true; $('su').disabled = true;
};
async function copyWithFeedback(btn, text) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    // Clipboard API can fail (insecure context / permissions); fall back.
    const ta = document.createElement('textarea');
    ta.value = text; document.body.appendChild(ta); ta.select();
    try { document.execCommand('copy'); } catch {} document.body.removeChild(ta);
  }
  const original = btn.textContent;
  btn.textContent = 'Copied ✓';
  btn.classList.add('copied');
  btn.disabled = true;
  setTimeout(() => { btn.textContent = original; btn.classList.remove('copied'); btn.disabled = false; }, 1600);
}
// Where to go after signing in: ?next=/kindle (same-site paths only), else the account page.
const NEXT = (() => {
  const n = new URLSearchParams(location.search).get('next') || '';
  if (!n.startsWith('${basePath}/') || n.startsWith('//') || n.includes('\\\\')) return '${basePath}/account';
  const target = new URL(n, location.origin);
  return target.origin === location.origin && target.pathname.startsWith('${basePath}/')
    ? target.pathname + target.search + target.hash : '${basePath}/account';
})();
$('copyTok').onclick = () => copyWithFeedback($('copyTok'), $('tokenVal').textContent);
$('ksLogin').onclick = async () => {
  $('ksLoginErr').textContent = '';
  const { ok, data } = await post('${basePath}/auth/login-kosync', { username: $('ksu').value.trim(), password: $('ksp').value });
  if (!ok) { $('ksLoginErr').textContent = data.error || 'Invalid credentials'; return; }
  location.href = NEXT;
};
$('tokToggle').onclick = (e) => { e.preventDefault(); $('tokBox').hidden = !$('tokBox').hidden; };
$('login').onclick = async () => {
  $('liErr').textContent = '';
  const { ok, data } = await post('${basePath}/auth/login', { token: $('li').value.trim() });
  if (!ok) { $('liErr').textContent = data.error || 'Invalid token'; return; }
  location.href = NEXT;
};
</script>`,
  true
);

const ACCOUNT = (basePath: string) => shell(basePath,
  'Account',
  `<div>
     <span class="eyebrow">Account</span>
     <h1>Signed in as <span id="who">…</span></h1>
   </div>

   <h2 style="${SECTION}">CrossPoint Sync (KOSync)</h2>
   <div id="kosync"><p class="muted">Loading…</p></div>


   <h2 style="${SECTION}">Reading progress</h2>
   <div class="card"><div class="row"><div><div style="font-weight:600">Synced books</div><div class="muted" style="margin-top:3px">View titles, percentages, devices and sync times, or remove a book.</div></div><a href="${basePath}/progress"><button class="ghost">View</button></a></div></div>

   <h2 style="${SECTION}">Linked services</h2>
   <div class="notice" style="margin-bottom:12px">
     <p style="margin:0 0 4px"><b>One-time setup:</b> turn on <b>Send Document Metadata</b> in your reader.</p>
     <p class="muted" style="margin:0">On CrossPoint: Settings &rarr; KOReader Sync &rarr; Send Document Metadata &rarr; On. This lets us match your books to these services by title and author. Without it, new books can't be matched automatically (you can still match them by hand under Matches).</p>
   </div>
   <div id="connectors"><p class="muted">Loading…</p></div>

   <h2 style="${SECTION}">Website login</h2>
   <div class="card">
     <p class="muted" style="margin-top:0">The token you use to sign into this website. Rotating it signs you out on the web and does not affect your reader.</p>
     <div class="row" style="justify-content:flex-start;gap:8px">
       <button class="ghost" id="rotate">Rotate login token</button>
       <button class="danger" id="delAccount">Delete account</button>
     </div>
     <div id="rotBox" hidden>
       <code class="token" id="rotVal"></code>
       <button class="ghost" id="copyRot">Copy token</button>
     </div>
   </div>

   <p class="foot"><a href="https://github.com/crosspoint-reader/crosspoint-sync">Want to self host this?</a></p>

<script>
const ORIGIN = window.location.origin + '${basePath}';
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"]/g, m => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[m]));
async function jget(u){ const r = await fetch(u); return { ok:r.ok, data: await r.json().catch(()=>({})) }; }
async function jsend(u, m='POST', body){ const r = await fetch(u,{method:m,headers:body?{'content-type':'application/json'}:undefined, body: body?JSON.stringify(body):undefined}); return { ok:r.ok, data: await r.json().catch(()=>({})) }; }
async function copyWithFeedback(btn, text) {
  try { await navigator.clipboard.writeText(text); }
  catch { const ta=document.createElement('textarea'); ta.value=text; document.body.appendChild(ta); ta.select(); try{document.execCommand('copy');}catch{} document.body.removeChild(ta); }
  const o=btn.textContent; btn.textContent='Copied ✓'; btn.classList.add('copied'); btn.disabled=true;
  setTimeout(()=>{btn.textContent=o; btn.classList.remove('copied'); btn.disabled=false;}, 1600);
}

(async () => {
  const me = await jget('${basePath}/auth/me');
  if (!me.ok) { location.href='${basePath}/'; return; }
  $('who').textContent = me.data.handle;
  renderKosync();
})();




// Reader-setup panel shown once a sync account exists. The password is the one
// the user chose (we never store or display plaintext), so we only echo server
// + username and remind them to use their chosen password.
function readerSetup(username) {
  return '<div class="notice"><p style="margin:0 0 8px"><b>Enter these in your reader</b> under Settings &rarr; KOReader Sync.</p>'
    + '<dl style="margin:0;font-size:13px">'
    + '<div class="row"><dt class="muted">Server</dt><dd class="mono" style="margin:0">'+esc(ORIGIN)+'</dd></div>'
    + '<div class="row" style="margin-top:6px"><dt class="muted">Username</dt><dd class="mono" style="margin:0">'+esc(username)+'</dd></div>'
    + '<div class="row" style="margin-top:6px"><dt class="muted">Password</dt><dd style="margin:0">the password you just chose</dd></div>'
    + '</dl></div>';
}

async function renderKosync() {
  const { ok, data } = await jget('${basePath}/account/kosync');
  const el = $('kosync');
  if (!ok) { el.innerHTML = '<p class="muted">Could not load.</p>'; return; }
  if (data.linked) {
    el.innerHTML =
      '<div class="card"><div class="row"><div><div style="font-weight:600">'+esc(data.username)+' <span class="pill ok">connected</span></div>'
      + '<div class="muted" style="margin-top:3px">Your reader syncs reading progress to this KOSync account.</div></div>'
      + '<button class="ghost" id="ksPw">Change password</button></div>'
      + '<div id="ksPwBox" style="margin-top:12px"></div>'
      + '<div class="row" style="margin-top:12px;justify-content:flex-start;gap:8px"><button class="ghost" id="ksUnlink">Disconnect</button>'
      + '<button class="danger" id="ksDelete">Delete sync account</button></div></div>';
    $('ksPw').onclick = () => {
      $('ksPwBox').innerHTML = '<label>New password</label><input id="ksNewPw" type="password" autocomplete="new-password">'
        + '<button class="primary mt" id="ksPwSave">Save password</button><div class="err" id="ksPwErr"></div>';
      $('ksPwSave').onclick = async () => {
        $('ksPwErr').textContent = '';
        const r = await jsend('${basePath}/account/kosync/password', 'POST', { password: $('ksNewPw').value });
        if (r.ok) {
          $('ksPwBox').innerHTML = readerSetup(data.username)
            + '<p style="margin:14px 0 4px"><b>Your login token changed.</b> Save the new one now; the old one no longer works.</p>'
            + '<code class="token" id="ksTok"></code><button class="ghost" id="ksCopyTok">Copy token</button>';
          $('ksTok').textContent = r.data.token;
          $('ksCopyTok').onclick = () => copyWithFeedback($('ksCopyTok'), $('ksTok').textContent);
        }
        else { $('ksPwErr').textContent = r.data.error || 'Could not update'; }
      };
    };
    $('ksUnlink').onclick = async () => {
      if (!confirm('Disconnect this sync account from your login? Your reading data is kept.')) return;
      await jsend('${basePath}/account/kosync', 'DELETE'); renderKosync();
    };
    $('ksDelete').onclick = async () => {
      if (!confirm('Permanently delete this sync account and ALL its reading data (progress, bookmarks, clippings, stats, linked services)? This cannot be undone.')) return;
      await jsend('${basePath}/account/kosync/data', 'DELETE'); renderKosync();
    };
    renderConnectors();
    return;
  }
  el.innerHTML =
    '<div class="card"><div style="font-weight:600">Set up reading sync</div>'
    + '<p class="muted" style="margin:6px 0 14px">CrossPoint Sync is a KOReader-compatible (KOSync) progress server. Create a sync account, then enter it in your reader under Settings &rarr; KOReader Sync. Already made one on your device? Connect it below.</p>'
    + '<div><label>Username</label><input id="ksUser" autocomplete="off" placeholder="your sync username"></div>'
    + '<div style="margin-top:10px"><label>Password</label><input id="ksPass" type="password" autocomplete="new-password"></div>'
    + '<div style="margin-top:10px"><label>Confirm password</label><input id="ksPass2" type="password" autocomplete="new-password"></div>'
    + '<button class="primary full mt" id="ksCreate">Create sync account</button>'
    + '<div id="ksCreateBox" style="margin-top:12px"></div>'
    + '<div class="err" id="ksErr"></div>'
    + '<hr style="border:0;border-top:1px solid var(--stone-200);margin:18px 0">'
    + '<div style="font-weight:600;font-size:14px">Connect an existing sync account</div>'
    + '<p class="muted" style="margin:4px 0 10px">Use the username and password you already set on your device.</p>'
    + '<div><label>Username</label><input id="ksLuser" autocomplete="off"></div>'
    + '<div style="margin-top:10px"><label>Password</label><input id="ksLpass" type="password" autocomplete="off"></div>'
    + '<button class="ghost mt" id="ksLink">Connect existing</button>'
    + '<div class="err" id="ksLerr"></div></div>';
  $('ksCreate').onclick = async () => {
    $('ksErr').textContent = '';
    const u = $('ksUser').value.trim(), p = $('ksPass').value, p2 = $('ksPass2').value;
    if (p !== p2) { $('ksErr').textContent = 'Passwords do not match.'; return; }
    const r = await jsend('${basePath}/account/kosync', 'POST', { username: u, password: p });
    if (r.ok) {
      el.querySelector('.card').innerHTML = '<div style="font-weight:600">'+esc(r.data.username)+' <span class="pill ok">connected</span></div>'
        + '<div style="margin-top:12px">'+readerSetup(r.data.username)+'</div>'
        + '<div style="margin-top:12px"><button class="primary" id="ksDone">Done</button></div>';
      $('ksDone').onclick = () => renderKosync();
      // The sync account now exists, so surface the linkable services right away.
      renderConnectors();
    } else { $('ksErr').textContent = r.data.error || 'Could not create'; }
  };
  $('ksLink').onclick = async () => {
    $('ksLerr').textContent = '';
    const r = await jsend('${basePath}/account/kosync', 'PUT', { username: $('ksLuser').value.trim(), password: $('ksLpass').value });
    if (r.ok) { renderKosync(); } else { $('ksLerr').textContent = r.data.error || 'Could not connect'; }
  };
  $('connectors').innerHTML = '<p class="muted">Set up reading sync above to link services.</p>';
}

async function renderConnectors() {
  const { ok, data } = await jget('${basePath}/api/v1/connectors');
  const el = $('connectors');
  if (!ok) { el.innerHTML = '<p class="muted">Set up reading sync above to link services.</p>'; return; }
  if (data.encryption !== 'enabled') {
    el.innerHTML = '<div class="card"><p class="muted" style="margin:0">Service linking is disabled on this server (no <code class="mono">TOKEN_ENC_KEY</code> configured).</p></div>';
    return;
  }
  el.innerHTML = data.connectors.map(c => {
    const badge = c.linked
      ? (c.status==='needs_reauth' ? '<span class="pill warn">needs reauth</span> ' : '') + '<a href="#" class="unlink-link" data-unlink="'+c.id+'">unlink</a>'
      : (c.beta ? '<span class="pill warn">beta</span>' : '');
    const action = c.linked
      ? '<div class="row" style="justify-content:flex-end;gap:8px"><button class="ghost" data-review="'+c.id+'">Matches</button><button class="ghost" data-sync="'+c.id+'">Sync now</button></div>'
      : '<button class="primary" data-link="'+c.id+'">Link</button>';
    return '<div class="card"><div class="row"><div class="lead"><img class="svc-icon" src="${basePath}/icons/'+esc(c.id)+'.png" alt="" width="34" height="34" onerror="this.style.display=\\'none\\'"><div><div style="font-weight:600">'+esc(c.name)+' '+badge+
      '</div><div class="muted" style="margin-top:3px">syncs '+esc(c.carries.join(', '))+(c.account?' · '+esc(c.account):'')+'</div></div></div>'+action+'</div></div>';
  }).join('');
  el.querySelectorAll('[data-unlink]').forEach(b => b.onclick = async (e) => {
    e.preventDefault();
    if (!confirm('Unlink this service? Its saved matches are removed too.')) return;
    await jsend('${basePath}/api/v1/connectors/'+b.dataset.unlink, 'DELETE'); renderConnectors();
  });
  el.querySelectorAll('[data-sync]').forEach(b => b.onclick = async () => {
    const orig = b.textContent; b.disabled = true; b.textContent = 'Syncing…';
    const r = await jsend('${basePath}/api/v1/connectors/'+b.dataset.sync+'/sync');
    b.textContent = r.ok ? (b.dataset.sync === 'readwise-reader' && !r.data.queued
      ? 'No eligible books — check Matches' : ('Queued ' + r.data.queued + ' ✓')) : 'Failed';
    b.classList.toggle('copied', r.ok);
    setTimeout(() => { b.textContent = orig; b.disabled = false; b.classList.remove('copied'); }, 2000);
  });
  el.querySelectorAll('[data-review]').forEach(b => b.onclick = () => { location.href = '${basePath}/review/' + b.dataset.review; });
  el.querySelectorAll('[data-link]').forEach(b => b.onclick = () => { location.href = '${basePath}/link/' + b.dataset.link; });
}

$('logout').onclick = async () => { await jsend('${basePath}/auth/logout'); location.href='${basePath}/'; };
$('rotate').onclick = async () => {
  if (!confirm('Rotate your website login token? You will be signed out on the web and must sign in with the new token.')) return;
  const { ok, data } = await jsend('${basePath}/auth/token/rotate');
  if (ok) { $('rotVal').textContent = data.token; $('rotBox').hidden = false; }
};
$('copyRot').onclick = () => copyWithFeedback($('copyRot'), $('rotVal').textContent);
$('delAccount').onclick = async () => {
  if (!confirm('Permanently delete your account, your sync account, and ALL reading data? This cannot be undone.')) return;
  if (!confirm('Are you absolutely sure? Everything will be erased.')) return;
  await jsend('${basePath}/account', 'DELETE'); location.href = '${basePath}/';
};
</script>`,
  true
);

const LINK = (basePath: string) => shell(basePath,
  'Link service',
  `<div><a class="muted" href="${basePath}/account">&larr; Account</a></div>
   <div style="margin-top:16px"><span class="eyebrow" id="eyebrow">Link service</span>
     <h1 id="title">Link</h1>
     <p class="sub" id="desc"></p></div>
   <div class="card mt" style="margin-top:24px" id="form"><p class="muted">Loading…</p></div>

<script>
const ID = decodeURIComponent(location.pathname.split('/').pop());
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"]/g, m => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[m]));
async function jget(u){ const r = await fetch(u); return { ok:r.ok, status:r.status, data: await r.json().catch(()=>({})) }; }
async function jsend(u, m='POST', body){ const r = await fetch(u,{method:m,headers:body?{'content-type':'application/json'}:undefined, body: body?JSON.stringify(body):undefined}); return { ok:r.ok, status:r.status, data: await r.json().catch(()=>({})) }; }
function secureCredentialConnection() {
  return location.protocol === 'https:' || location.hostname === 'localhost'
    || location.hostname === '127.0.0.1' || location.hostname === '[::1]';
}
async function linkCredential(body) {
  if (!secureCredentialConnection()) {
    return { ok:false, data:{ message:'Use HTTPS to link a service.' } };
  }
  return jsend('${basePath}/api/v1/connectors/' + ID, 'PUT', { credential: body });
}

const HINTS = {
  hardcover: 'Syncs your reading progress and shelf status to Hardcover.',
  microblog: 'Connect an app token to keep your Currently reading and Finished reading bookshelves in sync. Optional clipping sync publishes one post per book and updates its generated content on later syncs, replacing edits made on Micro.blog.',
  elevenreader: 'Unofficial. Syncs forward and backward after the first sync. Use your ElevenReader Firebase refresh token only on a trusted server. It grants account access.',
  readwise: 'Paste your Readwise access token from readwise.io/access_token. Syncs your highlights.',
  'readwise-reader': 'Paste your Readwise access token from readwise.io/access_token. Syncs reading progress both ways for matched books, adds your clippings as highlights on the matched document, and archives finished books. Clippings on a book that is not in Reader go to their own Readwise book. Sync a book from your device, then check Matches. Does not import your Reader library or highlights.',
  'readwise-books': 'Paste your Readwise access token from readwise.io/access_token. Sends your reading sessions to Readwise Books.',
  kosync: 'Mirror your reading progress to another KOReader-compatible (KOSync) server, so your other devices see it too.',
  bookfusion: 'Connect your BookFusion account to sync reading progress. You will approve the request on bookfusion.com.',
  audiobookshelf: 'Sync your reading position to the matching audiobook on your Audiobookshelf server. Create an API key in Audiobookshelf under Settings, Users, API Keys.',
  jellyfin: 'Sync reading progress with books in your Jellyfin library. Requires Jellyfin 12.0 or newer. Sign in with your Jellyfin username and password.',
  bookorbit: 'Sync reading progress both ways with your BookOrbit server. Import reading time and session history for matched books, including Kindle and other BookOrbit reader history alongside your device stats. Repeated sessions are counted once. Finishing a book marks it Read, and clippings appear as highlights. Connect with a BookOrbit API key.',
  seekquel: 'Log your reading in your Seekquel library: where you are in each book, the books you finish, your reading time, and your highlights. You will approve the request in the Seekquel app.',
  screvi: 'Send your clippings to your Screvi library as highlights, on the matching book. Books you downloaded from Screvi over OPDS can match by file when your reader uses binary document matching; everything else matches by title and author. You will approve the request on app.screvi.com.',
  readest: 'Sync reading progress both ways with Readest. Clippings become Readest highlights for books in your Readest cloud library. Use this instead of the Readest plugin\u2019s progress sync, which moves your reader off CrossPoint Sync and stops clipping sync. You will approve the request on readest.com.'
};

const TOKEN_HELP = {
  hardcover: '<div class="muted" style="margin-bottom:18px"><p style="margin-top:0"><b>Create a Hardcover API key:</b></p>'
    + '<ol style="padding-left:20px;margin-bottom:10px">'
    + '<li>Open <a href="${HARDCOVER_NEW_KEY_URL}" target="_blank" rel="noopener noreferrer">Hardcover\u2019s New API Key form</a> (signed in). The permissions CrossPoint Sync needs are already ticked: <code>${HARDCOVER_SCOPES.join('</code>, <code>')}</code>.</li>'
    + '<li>Name it <b>CrossPoint Sync</b>, pick an expiration, and create it.</li>'
    + '<li>Copy the key (it starts with <code>hc_pat_</code>) and paste it below.</li>'
    + '</ol><p style="margin-bottom:0">When the key expires, sync pauses until you link a new one.</p></div>',
  microblog: '<div class="muted" style="margin-bottom:18px"><p style="margin-top:0"><b>Get a Micro.blog app token:</b></p>'
    + '<ol style="padding-left:20px;margin-bottom:10px">'
    + '<li>Sign in to Micro.blog in another tab.</li>'
    + '<li>Open <a href="https://micro.blog/account/apps" target="_blank" rel="noopener noreferrer">Account → App tokens</a>.</li>'
    + '<li>Create a separate token for <b>CrossPoint Sync</b>.</li>'
    + '<li>Copy the new token and paste it below.</li>'
    + '</ol><p>Choose the posting blog and automatic clipping sync in <a href="${basePath}/app/#/settings">app Settings</a>.</p>'
    + '<p style="margin-bottom:0">Treat this token like a password: it has full access to your Micro.blog account. CrossPoint Sync encrypts it before storing it.</p></div>',
  kindle: '<div class="muted" style="margin-bottom:18px">'
    + '<p style="margin-top:0"><b>Set up with the CrossPoint Kindle Link extension (recommended):</b></p>'
    + '<ol style="padding-left:20px;margin-bottom:10px">'
    + '<li><a href="${basePath}/kindle-link.zip"><b>Download crosspoint-kindle-link.zip</b></a> and unzip it.</li>'
    + '<li>Open <code>chrome://extensions</code> and turn on <b>Developer mode</b>.</li>'
    + '<li>Choose <b>Load unpacked</b> and select the unzipped folder.</li>'
    + '<li>Click the extension icon: connect it to this server (the same username and password as this dashboard), then choose <b>Sign in on Amazon</b>. Confirm the code on Amazon\u2019s page, then open the extension again.</li>'
    + '<li>That\u2019s it — reading on your Kindle now syncs here. Purchased books match by title automatically; for Send-to-Kindle docs, paste the ASIN (from Manage Your Content &amp; Devices) on the match page.</li>'
    + '</ol>'
    + '<p><b>Caution: beta and unofficial.</b> This connector uses Amazon\u2019s private device-sync protocol. It is not an official API and is technically against Amazon\u2019s Terms of Service; use it only with your own account and books, at your own risk. You sign in on Amazon\u2019s own page, so the extension never sees your Amazon password and it never reaches this server. The extension registers a new device in your Amazon account named <b>&ldquo;CrossPoint Sync (Kindle)&rdquo;</b>. Deregister it in Manage Your Content &amp; Devices to revoke access instantly.</p>'
    + '<p style="margin-bottom:0">Advanced: if you already hold a device credential JSON, paste it below instead of using the extension.</p></div>'
};

(async () => {
  const { ok, status, data } = await jget('${basePath}/api/v1/connectors');
  if (status === 409) { location.href = '${basePath}/account'; return; }   // no sync account yet
  if (!ok) { $('form').innerHTML = '<p class="muted">Could not load.</p>'; return; }
  const conn = (data.connectors || []).find(c => c.id === ID);
  if (!conn) { location.href = '${basePath}/account'; return; }
  $('title').textContent = 'Link ' + conn.name;
  CONN_NAME = conn.name;
  $('desc').textContent = HINTS[ID] || HINTS[conn.credential_kind] || '';
  if (conn.beta) $('eyebrow').textContent = 'Beta';
  render(conn);
})();

let CONN_NAME = 'the service';
function done() { location.href = '${basePath}/account'; }

function render(conn) {
  const f = $('form');
  if (conn.credential_kind === 'token') {
    const tokLabel = ID === 'kindle' ? 'Device credential JSON' : ID === 'elevenreader' ? 'Firebase refresh token' : 'API token';
    const tokPlaceholder = ID === 'kindle' ? '{"adp_token": "\u2026"}' : 'paste token';
    f.innerHTML = (TOKEN_HELP[ID] || '') + '<label>' + tokLabel + '</label><input id="tok" class="mono" type="password" placeholder="' + tokPlaceholder + '">'
      + '<button class="primary full mt" id="go">Link ' + esc(conn.name) + '</button><div class="err" id="e"></div>';
    $('go').onclick = async () => {
      $('e').textContent = '';
      const r = await linkCredential({ token: $('tok').value.trim() });
      if (r.ok) done(); else $('e').textContent = r.data.message || 'Could not link';
    };
  } else if (ID === 'bookorbit') {
    f.innerHTML = '<p class="muted" style="margin-top:0">In BookOrbit, open <b>Settings \u2192 API keys</b> and create a <b>Read and write</b> key for CrossPoint Sync. Needs BookOrbit 3.8 or newer.</p>'
      + '<label>Server URL</label><input id="srv" class="mono" placeholder="https://books.example.com">'
      + '<div style="margin-top:10px"><label>API key</label><input id="tok" class="mono" type="password" placeholder="bok_\u2026" autocomplete="off"></div>'
      + '<button class="primary full mt" id="go">Connect BookOrbit</button><div class="err" id="e"></div>';
    $('go').onclick = async () => {
      $('e').textContent = '';
      const r = await linkCredential({ server: $('srv').value.trim(), apiKey: $('tok').value.trim() });
      if (r.ok) done(); else $('e').textContent = r.data.message || 'Could not connect';
    };
  } else if (conn.credential_kind === 'kosync' || conn.credential_kind === 'jellyfin') {
    const srvPh = ID === 'jellyfin' ? 'https://jellyfin.example.com' : 'https://sync.koreader.rocks:443';
    f.innerHTML = '<label>Server URL</label><input id="srv" class="mono" placeholder="' + srvPh + '">'
      + '<div style="margin-top:10px"><label>Username</label><input id="u" autocomplete="off"></div>'
      + '<div style="margin-top:10px"><label>Password</label><input id="p" type="password" autocomplete="off"></div>'
      + '<button class="primary full mt" id="go">' + (ID === 'jellyfin' ? 'Connect Jellyfin' : 'Connect server') + '</button><div class="err" id="e"></div>';
    $('go').onclick = async () => {
      $('e').textContent = '';
      const r = await linkCredential({ server: $('srv').value.trim(), username: $('u').value.trim(), password: $('p').value });
      if (r.ok) done(); else $('e').textContent = r.data.message || 'Could not connect';
    };
  } else if (conn.credential_kind === 'abs') {
    f.innerHTML = '<label>Server URL</label><input id="srv" class="mono" placeholder="https://audiobookshelf.example.com">'
      + '<div style="margin-top:10px"><label>API key</label><input id="tok" class="mono" type="password" placeholder="paste API key"></div>'
      + '<button class="primary full mt" id="go">Connect Audiobookshelf</button><div class="err" id="e"></div>';
    $('go').onclick = async () => {
      $('e').textContent = '';
      const r = await linkCredential({ server: $('srv').value.trim(), token: $('tok').value.trim() });
      if (r.ok) done(); else $('e').textContent = r.data.message || 'Could not connect';
    };
  } else if (conn.credential_kind === 'device_code') {
    f.innerHTML = '<p class="muted" style="margin-top:0">Click start, then approve the request on ' + esc(conn.name) + '.</p>'
      + '<button class="primary" id="start">Start</button><div id="dc" style="margin-top:14px"></div><div class="err" id="e"></div>'
      // Hardcover also takes a pasted API key (older links, or if sign-in isn't an option).
      + (ID === 'hardcover' ? '<details style="margin-top:22px"><summary class="muted" style="cursor:pointer">Use an API key instead</summary><div style="margin-top:12px">'
          + (TOKEN_HELP.hardcover || '') + '<label>API key</label><input id="tok" class="mono" type="password" placeholder="hc_pat_…">'
          + '<button class="primary full mt" id="go">Link Hardcover</button><div class="err" id="te"></div></div></details>' : '');
    $('start').onclick = startDeviceFlow;
    if ($('go')) $('go').onclick = async () => {
      $('te').textContent = '';
      const r = await linkCredential({ token: $('tok').value.trim().replace(/^Bearer\s+/i, '') });
      if (r.ok) done(); else $('te').textContent = r.data.message || 'Could not link';
    };
  } else {
    f.innerHTML = '<p class="muted">This connector is not linkable from here yet.</p>';
  }
}

async function startDeviceFlow() {
  $('e').textContent = '';
  $('start').disabled = true;
  const r = await jsend('${basePath}/api/v1/connectors/' + ID + '/link/begin');
  if (!r.ok) { $('e').textContent = r.data.message || 'Could not start'; $('start').disabled = false; return; }
  const { device_code, user_code, verification_uri, verification_uri_complete, interval } = r.data;
  // With a pre-filled link, one tap opens the approval page with the code already entered.
  $('dc').innerHTML = '<div class="notice">'
    + (verification_uri_complete
        ? '<a class="primary" href="' + esc(verification_uri_complete) + '" target="_blank" rel="noopener">Approve on ' + esc(CONN_NAME) + '</a>'
          + '<p class="muted" style="margin:10px 0 8px">Or go to <a href="' + esc(verification_uri) + '" target="_blank" rel="noopener">' + esc(verification_uri) + '</a> and enter this code:</p>'
        : '<p style="margin:0 0 8px">Go to <a href="' + esc(verification_uri) + '" target="_blank" rel="noopener">' + esc(verification_uri) + '</a> and enter this code:</p>')
    + '<code class="token" style="text-align:center;font-size:20px;letter-spacing:3px">' + esc(user_code) + '</code>'
    + '<p class="muted" id="poll" style="margin:8px 0 0">Waiting for approval…</p></div>';
  const deadline = Date.now() + 15 * 60 * 1000;
  const tick = async () => {
    if (Date.now() > deadline) { $('poll').textContent = 'Timed out. Start again.'; return; }
    const p = await jsend('${basePath}/api/v1/connectors/' + ID + '/link/poll', 'POST', { device_code });
    if (p.data.status === 'ok') { done(); return; }
    if (p.data.status === 'pending') { setTimeout(tick, Math.max(2, interval || 5) * 1000); return; }
    $('poll').textContent = p.data.error || 'Linking failed. Start again.';
    $('start').disabled = false;
  };
  setTimeout(tick, Math.max(2, interval || 5) * 1000);
}
</script>`
);

const PROGRESS = (basePath: string) => shell(basePath,
  'Reading progress',
  `<div><a class="muted" href="${basePath}/account">&larr; Account</a></div>
   <div style="margin-top:16px"><span class="eyebrow">Reading progress</span>
     <h1>Synced books</h1>
     <p class="sub">All synced books with their latest progress. Removing a book deletes its synced progress and everything else stored here for it. If the same book shows up twice (two devices can identify one book differently), merge the listings and they will sync as one.</p></div>
   <div class="err" id="err"></div>
   <div id="list" style="margin-top:8px"><p class="muted">Loading…</p></div>

<script>
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, m => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[m]));
async function jget(u){ const r = await fetch(u); return { ok:r.ok, status:r.status, data:await r.json().catch(()=>({})) }; }
async function jsend(u, m='POST', body){ const r = await fetch(u,{method:m,headers:body?{'content-type':'application/json'}:undefined, body: body?JSON.stringify(body):undefined}); return { ok:r.ok, status:r.status, data:await r.json().catch(()=>({})) }; }

let BOOKS = [];

function bookTitle(b) { return b.title || b.filename || b.document; }

function card(b) {
  const title = bookTitle(b);
  const value = Math.max(0, Math.min(1, Number(b.percentage) || 0));
  const percent = (value * 100).toFixed(1).replace(/\\.0$/, '');
  const author = b.author ? '<div class="meta">' + esc(b.author) + '</div>' : '';
  const device = b.device || b.device_id ? 'Device: ' + esc(b.device || b.device_id) : '';
  const page = b.page && b.pages ? ' · Page ' + b.page + ' of ' + b.pages : '';
  const when = b.timestamp ? ' · Last synced: ' + new Date(b.timestamp * 1000).toLocaleString() : '';
  const merged = (b.aliases || []).map(a =>
    '<div class="meta">Merged with <span class="mono">' + esc(a.slice(0, 12)) + '…</span> <a href="#" data-unmerge="' + esc(a) + '">unmerge</a></div>').join('');
  return '<div class="sync-book"><div class="row"><div style="min-width:0"><div class="title" title="' + esc(title) + '">' + esc(title) + '</div>'
    + author + '<div class="meta">' + device + page + when + '</div>' + merged + '</div>'
    + '<div class="actions"><b class="mono" style="font-size:13px">' + percent + '%</b>'
    + '<button class="ghost sm" data-merge="' + esc(b.document) + '">Merge</button>'
    + '<button class="danger sm" data-remove="' + esc(b.document) + '">Remove</button></div></div>'
    + '<div class="progress-track" role="progressbar" aria-valuenow="' + (value * 100) + '" aria-valuemin="0" aria-valuemax="100"><div class="progress-fill" style="width:' + (value * 100) + '%"></div></div>'
    + '<div id="merge-' + esc(b.document) + '" hidden style="margin-top:10px"></div></div>';
}

function render() {
  const el = $('list');
  if (!BOOKS.length) { el.innerHTML = '<div class="card"><p class="muted" style="margin:0">No synced books yet. Read something on your device first.</p></div>'; return; }
  el.innerHTML = BOOKS.map(card).join('');
  el.querySelectorAll('[data-remove]').forEach(btn => btn.onclick = () => removeBook(btn));
  el.querySelectorAll('[data-merge]').forEach(btn => btn.onclick = () => openMerge(btn.dataset.merge));
  el.querySelectorAll('[data-unmerge]').forEach(a => a.onclick = (e) => { e.preventDefault(); unmerge(a.dataset.unmerge); });
}

// Pick which other listing this book is the same as; this listing folds into
// the one picked (the picked one's hash stays canonical).
function openMerge(doc) {
  const box = $('merge-' + doc);
  if (!box.hidden) { box.hidden = true; return; }
  box.hidden = false;
  const others = BOOKS.filter(b => b.document !== doc);
  if (!others.length) { box.innerHTML = '<p class="muted" style="margin:0">No other synced books to merge with.</p>'; return; }
  box.innerHTML = '<label class="meta" style="display:flex;gap:6px;align-items:center;margin-bottom:6px">'
    + '<input type="checkbox" data-stats checked> Combine reading stats (time, pages, sessions)</label>'
    + '<div class="grp">This is the same book as</div>' + others.map(b => {
    const pct = (Math.max(0, Math.min(1, Number(b.percentage) || 0)) * 100).toFixed(1).replace(/\\.0$/, '');
    return '<div class="row" style="padding:6px 0"><div style="min-width:0"><div class="title">' + esc(bookTitle(b)) + '</div>'
      + '<div class="meta">' + pct + '% · ' + esc(b.device || b.device_id || '') + '</div></div>'
      + '<button class="ghost sm" data-into="' + esc(b.document) + '">Merge</button></div>';
  }).join('');
  box.querySelectorAll('[data-into]').forEach(btn => btn.onclick = async () => {
    $('err').textContent = '';
    btn.disabled = true; btn.textContent = 'Merging…';
    let r;
    try { r = await jsend('${basePath}/api/v1/documents/merge', 'POST', { document: doc, into: btn.dataset.into, stats: box.querySelector('[data-stats]').checked }); }
    catch { r = { ok:false, data:{} }; }
    if (!r.ok) {
      $('err').textContent = r.data.message || 'Could not merge.';
      btn.disabled = false; btn.textContent = 'Merge';
      return;
    }
    load();
  });
}

async function unmerge(alias) {
  if (!confirm('Unmerge this listing? The old copy starts syncing separately again and takes its reading stats back; progress already merged stays here.')) return;
  $('err').textContent = '';
  let r;
  try { r = await jsend('${basePath}/api/v1/documents/merge/' + encodeURIComponent(alias), 'DELETE'); }
  catch { r = { ok:false, data:{} }; }
  if (!r.ok) { $('err').textContent = r.data.message || 'Could not unmerge.'; return; }
  load();
}

async function removeBook(btn) {
  const doc = btn.dataset.remove;
  const book = BOOKS.find(b => b.document === doc);
  if (!confirm('Remove "' + (book ? bookTitle(book) : doc) + '"?\\n\\n'
      + 'This permanently deletes its synced progress on every device, plus any highlights, '
      + 'bookmarks, reading stats and service matches stored here for it. Your device keeps the '
      + 'book — opening it again starts syncing from scratch.')) return;
  $('err').textContent = '';
  btn.disabled = true; btn.textContent = 'Removing…';
  // fetch rejects outright when the network is down; treat that as an ordinary
  // failed response so the one error path below re-enables the button.
  let r;
  try { r = await jsend('${basePath}/api/v1/progress/' + encodeURIComponent(doc), 'DELETE'); }
  catch { r = { ok:false, status:0, data:{} }; }
  if (!r.ok && r.status !== 404) {
    $('err').textContent = r.data.message || 'Could not remove this book.';
    btn.disabled = false; btn.textContent = 'Remove';
    return;
  }
  BOOKS = BOOKS.filter(b => b.document !== doc);
  render();
}

async function load() {
  const url = '${basePath}/api/v1/progress?limit=500';
  // A request that fails outright (offline) shows the same error as a failed response.
  const r = await jget(url).catch(() => ({ ok: false }));
  if (r.status === 409) { location.href = '${basePath}/account'; return; }
  if (!r.ok) { $('list').innerHTML = '<p class="muted">Could not load synced books.</p>'; return; }
  const books = r.data.items || [];
  // Later pages, until the server has no more.
  for (let next = r.data.next, seen = new Set(); next; ) {
    const p = seen.has(next) ? { ok: false } : await jget(url + '&cursor=' + encodeURIComponent(next)).catch(() => ({ ok: false }));
    seen.add(next);
    if (!p.ok) { $('list').innerHTML = '<p class="muted">Could not load synced books.</p>'; return; }
    books.push(...(p.data.items || []));
    next = p.data.next;
  }
  BOOKS = books;
  render();
}
load();
</script>`
);


const REVIEW = (basePath: string) => shell(basePath,
  'Matches',
  `<div><a class="muted" href="${basePath}/account">&larr; Account</a></div>
    <div style="margin-top:16px"><span class="eyebrow">Matches</span>
      <h1 id="title">Matches</h1>
      <p class="sub">Which book each of your synced titles maps to. Fix anything that matched wrong, or pick a match for the ones that didn't.</p></div>
    <div id="libtools" style="margin-top:8px"></div>
    <div id="list" style="margin-top:8px"><p class="muted">Loading…</p></div>

<script>
const ID = decodeURIComponent(location.pathname.split('/').pop());
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, m => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[m]));
async function jget(u){ const r = await fetch(u); return { ok:r.ok, status:r.status, data: await r.json().catch(()=>({})) }; }
async function jsend(u, m='PUT', body){ const r = await fetch(u,{method:m,headers:body?{'content-type':'application/json'}:undefined, body: body?JSON.stringify(body):undefined}); return { ok:r.ok, data: await r.json().catch(()=>({})) }; }

let CONN = null, CANDIDATES = [], BOOKS = [];

(async () => {
  const list = await jget('${basePath}/api/v1/connectors');
  if (list.status === 409) { location.href = '${basePath}/account'; return; }
  CONN = (list.data.connectors || []).find(c => c.id === ID);
  if (!CONN) { location.href = '${basePath}/account'; return; }
  $('title').textContent = CONN.name + ' matches';
  if (CONN.library_refresh) {
    $('libtools').innerHTML = '<button class="ghost" id="refr">Refresh library</button> <span class="muted" id="refrNote"></span>';
    $('refr').onclick = async () => {
      $('refr').disabled = true;
      $('refrNote').textContent = 'refreshing…';
      const r = await jsend('${basePath}/api/v1/connectors/' + ID + '/library/refresh', 'POST');
      $('refrNote').textContent = r.ok && r.data.count != null
        ? r.data.count + ' book(s). Send-to-Kindle docs refresh from the extension.'
        : 'failed: ' + (r.data.message || r.status);
      const cand = await jget('${basePath}/api/v1/connectors/' + ID + '/candidates');
      CANDIDATES = cand.data.books || [];
      $('refr').disabled = false;
    };
  }
  // Preload the "currently reading" candidates for quick picking.
  const cand = await jget('${basePath}/api/v1/connectors/' + ID + '/candidates');
  CANDIDATES = cand.data.books || [];
  renderList();
})();

async function renderList() {
  const { ok, data } = await jget('${basePath}/api/v1/connectors/' + ID + '/review');
  const el = $('list');
  if (!ok) { el.innerHTML = '<p class="muted">Could not load.</p>'; return; }
  BOOKS = data.books || [];
  if (!BOOKS.length) { el.innerHTML = '<div class="card"><p class="muted" style="margin:0">No synced books yet. Read something on your device first.</p></div>'; return; }
  el.innerHTML = data.books.map(b => {
    const name = b.title ? esc(b.title) + (b.author ? ' <span class="muted">· ' + esc(b.author) + '</span>' : '') : '<span class="mono">' + esc(b.document.slice(0,12)) + '…</span>';
    const state = b.matched
      ? '<span class="pill ok">' + (b.source === 'manual' ? 'matched (manual)' : 'matched') + '</span>'
      : '<span class="pill warn">not matched</span>';
    const note = b.push_note
      ? '<div class="muted" style="margin-top:6px;color:#b45309">&#9888; ' + esc(b.push_note)
        + (ID === 'hardcover' && b.title
          ? ' <a href="https://hardcover.app/search?q=' + encodeURIComponent(b.title) + '" target="_blank" rel="noopener noreferrer">Open it on Hardcover</a>'
          : '')
        + '</div>'
      : '';
    return '<div class="card"><div class="row"><div><div style="font-weight:600">' + name + ' ' + state + '</div>'
      + (b.matched ? '<div class="muted" style="margin-top:3px">id ' + esc(b.external_id) + '</div>' : '')
      + note
      + '</div><button class="ghost" data-pick="' + esc(b.document) + '">' + (b.matched ? 'Change' : 'Match') + '</button></div>'
      + '<div class="picker" id="pick-' + esc(b.document) + '" hidden style="margin-top:12px"></div></div>';
  }).join('');
  el.querySelectorAll('[data-pick]').forEach(btn => btn.onclick = () => openPicker(btn.dataset.pick));
}

function openPicker(doc) {
  const box = $('pick-' + doc);
  if (!box.hidden) { box.hidden = true; return; }
  box.hidden = false;
  const book = BOOKS.find(b => b.document === doc);
  const opts = CANDIDATES.map(c => optionRow(doc, c)).join('');
  box.innerHTML = (opts ? '<div class="grp">Currently reading</div>' + opts : '')
    + '<div id="results-' + doc + '"><div class="grp">Suggestions</div><p class="muted" style="margin:2px 0 0">Searching…</p></div>'
    + '<div style="display:flex;gap:8px;margin-top:12px"><input placeholder="search ' + esc(CONN.name) + '…" id="q-' + doc + '" style="flex:1"><button class="ghost" data-search="' + doc + '">Search</button></div>'
    + (CONN.asin_lookup
      ? '<div style="display:flex;gap:8px;margin-top:8px"><input class="mono" placeholder="or paste an ASIN (B0…)" id="asin-' + doc + '" style="flex:1"><button class="ghost" data-asin="' + doc + '">Look up</button></div><div id="asinres-' + doc + '"></div>'
      : '')
    + '<button class="ghost mt" data-nomatch="' + doc + '">Don\\'t sync this book</button>';
  box.querySelectorAll('[data-choose]').forEach(bindChoose);
  box.querySelector('[data-search]').onclick = () => runSearch(doc, $('q-' + doc).value.trim());
  box.querySelector('[data-asin]')?.addEventListener('click', async () => {
    const res = $('asinres-' + doc);
    const asin = $('asin-' + doc).value.trim();
    if (!asin) return;
    res.innerHTML = '<p class="muted" style="margin:6px 0 0">Looking up ' + esc(asin) + '…</p>';
    const r = await jsend('${basePath}/api/v1/connectors/' + ID + '/lookup', 'POST', { external_id: asin });
    const b = r.data && r.data.book;
    res.innerHTML = r.ok && r.data.found && b
      ? '<div class="grp">Found in your Kindle account</div>' + optionRow(doc, b)
      : '<p class="muted" style="margin:6px 0 0">Not found in your Kindle account. Check the ASIN, or sync the library from the extension first.</p>';
    res.querySelectorAll('[data-choose]').forEach(bindChoose);
  });
  box.querySelector('[data-nomatch]').onclick = async () => {
    await jsend('${basePath}/api/v1/connectors/' + ID + '/matches/' + doc, 'PUT', { external_id: null });
    renderList();
  };
  // Auto-suggest from the whole library using the book's own title.
  if (book && book.title) { $('q-' + doc).value = book.title; runSearch(doc, book.title, true); }
  else { $('results-' + doc).innerHTML = ''; }
}

async function runSearch(doc, q, isAuto) {
  if (!q) return;
  const res = $('results-' + doc);
  res.innerHTML = '<div class="grp">' + (isAuto ? 'Suggestions' : 'Results') + '</div><p class="muted" style="margin:2px 0 0">Searching…</p>';
  const r = await jget('${basePath}/api/v1/connectors/' + ID + '/search?q=' + encodeURIComponent(q));
  if (!r.ok || r.data.error) {
    res.innerHTML = '<p role="alert">' + esc(r.data.error || r.data.message || 'Search failed. Try again.') + '</p>';
    return;
  }
  const rows = (r.data.books || []).map(c => optionRow(doc, c)).join('');
  res.innerHTML = '<div class="grp">' + (isAuto ? 'Suggestions' : 'Results') + '</div>' + (rows || '<p class="muted" style="margin:2px 0 0">No matches found.</p>');
  res.querySelectorAll('[data-choose]').forEach(bindChoose);
}

function optionRow(doc, c) {
  return '<div class="row" style="padding:6px 0"><div>' + esc(c.title) + (c.author ? ' <span class="muted">· ' + esc(c.author) + '</span>' : '')
    + '</div><button class="ghost" data-choose=\\'' + esc(JSON.stringify({ doc, id: c.externalId, title: c.title, author: c.author, edition: c.edition })) + '\\'>Use</button></div>';
}
function bindChoose(btn) {
  btn.onclick = async () => {
    const p = JSON.parse(btn.dataset.choose);
    await jsend('${basePath}/api/v1/connectors/' + ID + '/matches/' + p.doc, 'PUT', { external_id: p.id, external_edition: p.edition || null, title: p.title, author: p.author });
    renderList();
  };
}
</script>`
);

const KINDLE = (basePath: string) => shell(basePath,
  'Connect your Kindle',
  `<div style="margin-top:16px"><span class="eyebrow">Beta</span>
     <h1>Connect your Kindle</h1>
     <p class="sub">Sync reading progress from a non-jailbroken Kindle (or Kindle app) into CrossPoint Sync — for Send-to-Kindle documents and purchased books.</p></div>
   <div class="card" style="margin-top:18px">
     <h3 style="margin-top:0">Caution: beta and unofficial</h3>
     <p>This connector uses Amazon&rsquo;s private device-sync protocol. It is not an official API and is technically against Amazon&rsquo;s Terms of Service; use it only with your own account and books, at your own risk.</p>
     <p style="margin-bottom:0">You sign in on Amazon&rsquo;s own page, so the extension never sees your Amazon password and it never reaches this server. The setup registers a new device in your Amazon account named <b>&ldquo;CrossPoint Sync (Kindle)&rdquo;</b>. Deregister it in Manage Your Content &amp; Devices to revoke access instantly.</p>
   </div>
   <div class="card">
     <div class="step"><div class="n">1</div><div>
       <h3>Download the Kindle Link extension</h3>
       <p><a href="${basePath}/kindle-link.zip"><b>Download crosspoint-kindle-link.zip</b></a> and unzip it.</p></div></div>
     <div class="step"><div class="n">2</div><div>
       <h3>Load it in Chrome</h3>
       <p>Open <code>chrome://extensions</code>, turn on <b>Developer mode</b>, choose <b>Load unpacked</b> and select the unzipped folder.</p></div></div>
     <div class="step"><div class="n">3</div><div>
       <h3>Connect and register</h3>
       <p>Click the extension icon: connect it to this server (the same username and password as this dashboard), then choose <b>Sign in on Amazon</b>. Confirm the code on Amazon&rsquo;s page, then open the extension again.</p></div></div>
     <div class="step"><div class="n">4</div><div>
       <h3>Read</h3>
       <p>Kindle positions flow into CrossPoint Sync automatically when your devices sync. Use the match page to fix a book by ASIN if a title doesn&rsquo;t line up.</p></div></div>
   </div>
   <p class="muted" id="reveal" style="margin-top:14px">Enabling the Kindle connector on your account…</p>
   <script>
     fetch('${basePath}/api/v1/connectors/kindle/reveal', { method: 'POST' })
       .then(function (r) {
         document.getElementById('reveal').innerHTML = r.ok
           ? 'The Kindle connector is now visible <a href="${basePath}/account">on your account page</a>.'
           : 'Could not enable it automatically — it will also appear once linked from the extension.';
       })
       .catch(function () {
         document.getElementById('reveal').textContent = 'Could not enable it automatically — it will also appear once linked from the extension.';
       });
   </script>`
);

const SPOTIFY = (basePath: string) => shell(basePath,
  'Audio progress',
  `<p class="muted" id="reveal" style="margin-top:24px">Enabling…</p>
   <script>
     fetch('${basePath}/api/v1/connectors/spotify/reveal', { method: 'POST' })
       .then(function (r) {
         document.getElementById('reveal').innerHTML = r.ok
           ? 'Enabled. Link it in <a href="${basePath}/app/#/settings">Settings</a>.'
           : 'Could not enable it. Try again.';
       })
       .catch(function () { document.getElementById('reveal').textContent = 'Could not enable it. Try again.'; });
   </script>`
);

const APP_ID = 'com.crosspointreader.sync';

export function appLinkRoutes(basePath = ''): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  // App links, so the native app can catch /connectors/:id/callback sign-in
  // redirects. Each needs the app's signing identity; unset = not served.
  app.get('/.well-known/apple-app-site-association', (c) => {
    const team = process.env.APPLE_TEAM_ID?.trim();
    if (!team) return c.notFound();
    return c.json({ applinks: { details: [{ appIDs: [`${team}.${APP_ID}`], components: [{ '/': `${basePath}/connectors/*/callback` }] }] } });
  });
  app.get('/.well-known/assetlinks.json', (c) => {
    const prints = (process.env.ANDROID_CERT_SHA256 ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    if (!prints.length) return c.notFound();
    return c.json([{
      relation: ['delegate_permission/common.handle_all_urls'],
      target: { namespace: 'android_app', package_name: APP_ID, sha256_cert_fingerprints: prints },
    }]);
  });

  return app;
}

export function webRoutes(legacy = process.env.LEGACY_WEB === '1', basePath = '', db?: DB): Hono<AppEnv> {
  // With a database, a session ended by a password change counts as signed out.
  const signedIn = (cookie: string | undefined) => (db ? !!sessionAccount(db, cookie) : !!verifySession(cookie));
  const app = new Hono<AppEnv>();
  const pages = {
    LANDING_PAGE: landingPage(fontFaces(basePath), basePath),
    LANDING: LANDING(basePath), ACCOUNT: ACCOUNT(basePath), LINK: LINK(basePath),
    PROGRESS: PROGRESS(basePath), REVIEW: REVIEW(basePath), KINDLE: KINDLE(basePath), SPOTIFY: SPOTIFY(basePath),
  };

  app.get('/logo.png', (c) => {
    c.header('content-type', 'image/png');
    c.header('cache-control', 'public, max-age=86400');
    return c.body(LOGO);
  });
  app.get('/og.jpg', (c) => {
    c.header('content-type', 'image/jpeg');
    c.header('cache-control', 'public, max-age=86400');
    return c.body(OG_IMAGE);
  });
  app.get('/favicon.png', (c) => {
    c.header('content-type', 'image/png');
    c.header('cache-control', 'public, max-age=86400');
    return c.body(FAVICON);
  });
  app.get('/landing/:file', (c) => {
    const img = LANDING_IMAGES.get(c.req.param('file'));
    if (!img) return c.notFound();
    c.header('content-type', 'image/webp');
    c.header('cache-control', 'public, max-age=86400');
    return c.body(new Uint8Array(img));
  });

  app.get('/fonts/:file', (c) => {
    const font = FONTS.get(c.req.param('file'));
    if (!font) return c.notFound();
    c.header('content-type', 'font/woff2');
    c.header('cache-control', 'public, max-age=31536000, immutable');
    return c.body(new Uint8Array(font));
  });

  app.get('/icons/:file', (c) => {
    const icon = SERVICE_ICONS.get(c.req.param('file').replace(/\.png$/, ''));
    if (!icon) return c.notFound();
    c.header('content-type', 'image/png');
    c.header('cache-control', 'public, max-age=604800');
    return c.body(new Uint8Array(icon));
  });

  // The CrossPoint Kindle Link extension, zipped from extension/ at deploy time.
  // Public: it contains no secrets (the same code as the repo).
  app.get('/kindle-link.zip', (c) => {
    const zip = extensionZip();
    if (!zip) return c.notFound();
    c.header('content-type', 'application/zip');
    c.header('content-disposition', 'attachment; filename="crosspoint-kindle-link.zip"');
    c.header('cache-control', 'public, max-age=3600');
    return c.body(new Uint8Array(zip));
  });

  // Public guides and crawler files, in every website mode.
  const guideFonts = fontFaces(basePath);
  const GUIDES_INDEX = guidesIndex(guideFonts, basePath);
  const GUIDE_PAGES = new Map(GUIDES.map((g) => [g.slug, guidePage(g.slug, guideFonts, basePath)!]));
  app.get('/guides', (c) => c.html(GUIDES_INDEX));
  app.get('/guides/:slug', (c) => {
    const page = GUIDE_PAGES.get(c.req.param('slug'));
    return page ? c.html(page) : c.notFound();
  });
  app.get('/robots.txt', (c) => c.text(`User-agent: *\nAllow: /\nDisallow: /api/\nDisallow: /users/\nDisallow: /syncs/\nSitemap: ${SITE}/sitemap.xml\n`));
  app.get('/sitemap.xml', (c) => c.body(sitemapXml(), 200, { 'content-type': 'application/xml; charset=utf-8' }));
  app.get('/llms.txt', (c) => c.text(llmsTxt()));

  // By default the website is the app at /app/; these pages stay only for the
  // Kindle connector (its browser-extension link flow). LEGACY_WEB=1 keeps the
  // whole old site for self-hosters who prefer it.
  if (!legacy) {
    app.get('/', (c) => c.html(pages.LANDING_PAGE));
    app.get('/signin', (c) => c.html(pages.LANDING));
    app.get('/account', (c) => c.redirect(`${basePath}/app/#/settings`));
    app.get('/progress', (c) => c.redirect(`${basePath}/app/`));
    app.get('/link/:id', (c) => (c.req.param('id') === 'kindle' ? c.html(pages.LINK) : c.redirect(`${basePath}/app/#/settings`)));
    app.get('/review/:id', (c) => (c.req.param('id') === 'kindle' ? c.html(pages.REVIEW) : c.redirect(`${basePath}/app/#/settings/${encodeURIComponent(c.req.param('id'))}`)));
    app.get('/kindle', (c) => {
      if (!signedIn(getCookie(c, SESSION_COOKIE))) return c.redirect(`${basePath}/signin?next=${basePath}/kindle#get-started`);
      return c.html(pages.KINDLE);
    });
    app.get('/spotify', (c) => {
      if (!signedIn(getCookie(c, SESSION_COOKIE))) return c.redirect(`${basePath}/signin?next=${basePath}/spotify`);
      return c.html(pages.SPOTIFY);
    });
    return app;
  }

  app.get('/', (c) => {
    if (signedIn(getCookie(c, SESSION_COOKIE))) return c.redirect(`${basePath}/account`);
    return c.html(pages.LANDING);
  });

  app.get('/account', (c) => {
    if (!signedIn(getCookie(c, SESSION_COOKIE))) return c.redirect(`${basePath}/`);
    return c.html(pages.ACCOUNT);
  });

  app.get('/progress', (c) => {
    if (!signedIn(getCookie(c, SESSION_COOKIE))) return c.redirect(`${basePath}/`);
    return c.html(pages.PROGRESS);
  });

  // Stealth landing page for the Kindle connector: visiting it reveals the
  // connector on the user's account page (the page JS POSTs the reveal).
  app.get('/kindle', (c) => {
    if (!signedIn(getCookie(c, SESSION_COOKIE))) return c.redirect(`${basePath}/`);
    return c.html(pages.KINDLE);
  });

  app.get('/spotify', (c) => {
    if (!signedIn(getCookie(c, SESSION_COOKIE))) return c.redirect(`${basePath}/`);
    return c.html(pages.SPOTIFY);
  });

  app.get('/link/:id', (c) => {
    if (!signedIn(getCookie(c, SESSION_COOKIE))) return c.redirect(`${basePath}/`);
    return c.html(pages.LINK);
  });

  app.get('/review/:id', (c) => {
    if (!signedIn(getCookie(c, SESSION_COOKIE))) return c.redirect(`${basePath}/`);
    return c.html(pages.REVIEW);
  });

  return app;
}
