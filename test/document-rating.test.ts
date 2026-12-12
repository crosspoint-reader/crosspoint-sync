import { describe, expect, it } from 'vitest';
import { DOC, makeTestApp, registerUser } from './helpers.js';

describe('PUT /api/v1/documents/:document/rating', () => {
  it('sets, changes and clears the rating shown in progress', async () => {
    const { app } = makeTestApp();
    const { headers } = await registerUser(app);
    const put = (rating: unknown) => app.request(`/api/v1/documents/${DOC}/rating`, {
      method: 'PUT', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ rating }),
    });
    await app.request('/syncs/progress', {
      method: 'PUT', headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ document: DOC, progress: '/body/p[1]', percentage: 0.2, device: 'Test', device_id: 'T1' }),
    });
    const ratingInList = async () =>
      ((await (await app.request('/api/v1/progress?include_history=1', { headers })).json()).items as { document: string; user_rating: number | null }[])
        .find((i) => i.document === DOC)?.user_rating;

    expect(await (await put(4)).json()).toEqual({ document: DOC, user_rating: 4 });
    expect(await ratingInList()).toBe(4);
    await put(3.5);
    expect(await ratingInList()).toBe(3.5);
    expect((await put(0.5)).status).toBe(200);
    await put(3.5);
    expect(await ratingInList()).toBe(3.5);
    await put(null);
    expect(await ratingInList()).toBeNull();
  });

  it('refuses ratings outside 0.5 to 5', async () => {
    const { app } = makeTestApp();
    const { headers } = await registerUser(app);
    for (const rating of [0, 0.25, 0.49, -1, 5.5, 3.333, '4', undefined]) {
      const res = await app.request(`/api/v1/documents/${DOC}/rating`, {
        method: 'PUT', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ rating }),
      });
      expect(res.status).toBe(403);
    }
  });
});
