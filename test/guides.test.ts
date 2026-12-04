import { expect, it } from 'vitest';
import { webRoutes } from '../src/routes/web.js';
import { GUIDES } from '../src/routes/guides.js';
import { landingPage } from '../src/routes/landing.js';

const app = webRoutes(false, '/reading');

it('serves every guide with a hosted canonical and prefixed links', async () => {
  for (const g of GUIDES) {
    const res = await app.request(`/guides/${g.slug}`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain(`<link rel="canonical" href="https://sync.crosspointreader.com/guides/${g.slug}">`);
    expect(html).not.toMatch(/href="\/(?!\/|reading\/)/); // every internal link carries the base path
  }
  expect((await app.request('/guides/nope')).status).toBe(404);
});

it('lists every guide in the sitemap and llms.txt', async () => {
  const sitemap = await (await app.request('/sitemap.xml')).text();
  const llms = await (await app.request('/llms.txt')).text();
  for (const g of GUIDES) {
    expect(sitemap).toContain(`https://sync.crosspointreader.com/guides/${g.slug}`);
    expect(llms).toContain(`/guides/${g.slug}`);
  }
  expect(await (await app.request('/robots.txt')).text()).toContain('Sitemap: https://sync.crosspointreader.com/sitemap.xml');
});

it('names KOReader devices and links the guides from the landing page', () => {
  const html = landingPage('', '/reading');
  for (const word of ['Kobo', 'Kindle', 'PocketBook', 'KOReader']) expect(html).toContain(word);
  expect(html).toContain('href="/reading/guides/sync-koreader-with-your-phone"');
  expect(JSON.parse(html.match(/<script type="application\/ld\+json">(.*?)<\/script>/)![1])['@type']).toBe('SoftwareApplication');
});
