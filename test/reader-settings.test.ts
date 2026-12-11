import { describe, expect, it } from 'vitest';
import { makeTestApp, registerUser } from './helpers.js';

const snapshot = { version: 1, settings: [
  { key: 'fontSize', type: 'enum', value: 1, option: '14 pt' },
  { key: 'hyphenationEnabled', type: 'toggle', value: 1 },
] };

describe('reader settings snapshot', () => {
  it('deletes only the signed-in account snapshot', async () => {
    const s = makeTestApp();
    const owner = await registerUser(s.app);
    const other = await registerUser(s.app);
    const path = '/api/v1/account/reader-settings';
    const save = (headers: Record<string, string>) => s.app.request(path, {
      method: 'PUT', headers,
      body: JSON.stringify({ snapshot, source_device: 'X4', firmware_family: 'crosspoint', firmware_version: '2.0' }),
    });
    expect((await save(owner.headers)).status).toBe(200);
    expect((await save(other.headers)).status).toBe(200);
    expect((await s.app.request(path, { method: 'DELETE' })).status).toBe(401);
    expect((await s.app.request(path, { method: 'DELETE', headers: owner.headers })).status).toBe(200);
    expect(await (await s.app.request(path, { headers: owner.headers })).json()).toEqual({ snapshot: null });
    expect((await (await s.app.request(path, { headers: other.headers })).json()).snapshot).toEqual(snapshot);
    s.db.close();
  });

  it('accepts the move finished books setting in account snapshots', async () => {
    const s = makeTestApp();
    const u = await registerUser(s.app);
    const snapshot = { version: 1, settings: [
      { key: 'moveFinishedToReadFolder', type: 'toggle', value: 1 },
      { key: 'libraryUseMetadata', type: 'toggle', value: 1 },
      { key: 'showFileExtensions', type: 'toggle', value: 1 },
      { key: 'sleepTimeoutMinutes', type: 'value', value: 15 },
      { key: 'statusBarBattery', type: 'toggle', value: 1 },
      { key: 'opdsFilenameFormat', type: 'enum', value: 1, option: 'Title — Author' },
    ] };
    const response = await s.app.request('/api/v1/account/reader-settings', {
      method: 'PUT', headers: u.headers,
      body: JSON.stringify({ snapshot, source_device: 'X4', firmware_family: 'crosspoint', firmware_version: '2.0' }),
    });
    expect(response.status).toBe(200);
    expect((await (await s.app.request('/api/v1/account/reader-settings', { headers: u.headers })).json()).snapshot).toEqual(snapshot);
    s.db.close();
  });

  it('saves one private snapshot and replaces it', async () => {
    const s = makeTestApp();
    const owner = await registerUser(s.app);
    const other = await registerUser(s.app);
    const path = '/api/v1/account/reader-settings';
    const get = (headers: Record<string, string>) => s.app.request(path, { headers });
    const put = (body: unknown) => s.app.request(path, { method: 'PUT', headers: owner.headers, body: JSON.stringify(body) });
    expect((await s.app.request(path)).status).toBe(401);
    expect(await (await get(owner.headers)).json()).toEqual({ snapshot: null });
    expect((await put({ snapshot, source_device: 'X4', firmware_family: 'crosspoint', firmware_version: '2.0' })).status).toBe(200);
    expect((await (await get(owner.headers)).json()).snapshot).toEqual(snapshot);
    expect(await (await get(other.headers)).json()).toEqual({ snapshot: null });
    expect((await put({ snapshot: { version: 1, settings: [{ key: 'screenMargin', type: 'value', value: 10 }] }, source_device: 'X3', firmware_family: 'crosspoint', firmware_version: '2.1' })).status).toBe(200);
    expect((await (await get(owner.headers)).json()).snapshot.settings).toHaveLength(1);
    s.db.close();
  });

  it('imports into an empty reading library that only has saved reader settings', async () => {
    const source = makeTestApp();
    const sourceUser = await registerUser(source.app);
    const archive = await (await source.app.request('/api/v1/account/export', { headers: sourceUser.headers })).json();
    const target = makeTestApp();
    const targetUser = await registerUser(target.app);
    expect((await target.app.request('/api/v1/account/reader-settings', {
      method: 'PUT', headers: targetUser.headers,
      body: JSON.stringify({ snapshot, source_device: 'X4', firmware_family: 'crosspoint', firmware_version: '2.0' }),
    })).status).toBe(200);
    expect((await target.app.request('/api/v1/account/import', {
      method: 'POST', headers: targetUser.headers,
      body: JSON.stringify({ archive, mode: 'empty' }),
    })).status).toBe(200);
    expect(await (await target.app.request('/api/v1/account/reader-settings', { headers: targetUser.headers })).json()).toEqual({ snapshot: null });
    target.db.close();
    source.db.close();
  });

  it('rejects secret and unknown keys and exports, imports, and clears snapshots', async () => {
    const s = makeTestApp();
    const u = await registerUser(s.app);
    const path = '/api/v1/account/reader-settings';
    const put = (settings: unknown) => s.app.request(path, { method: 'PUT', headers: u.headers, body: JSON.stringify({ snapshot: { version: 1, settings }, source_device: 'X4', firmware_family: 'crosspoint', firmware_version: '2.0' }) });
    for (const key of ['koPassword', 'koServerUrl', 'futureUnknown']) {
      expect((await put([{ key, type: 'string', value: 'secret' }])).status).toBe(400);
    }
    expect((await put(snapshot.settings)).status).toBe(200);
    const archive = await (await s.app.request('/api/v1/account/export', { headers: u.headers })).json();
    expect(archive.data.reader_settings_snapshot).toHaveLength(1);
    const restore = (data: unknown) => s.app.request('/api/v1/account/import', { method: 'POST', headers: u.headers, body: JSON.stringify({ archive: data, mode: 'replace' }) });
    expect((await restore(archive)).status).toBe(200);
    expect((await (await s.app.request(path, { headers: u.headers })).json()).snapshot).toEqual(snapshot);
    delete archive.data.reader_settings_snapshot;
    expect((await restore(archive)).status).toBe(200);
    expect(await (await s.app.request(path, { headers: u.headers })).json()).toEqual({ snapshot: null });
    await put(snapshot.settings);
    await s.app.request('/api/v1/account/data', { method: 'DELETE', headers: u.headers });
    expect(await (await s.app.request(path, { headers: u.headers })).json()).toEqual({ snapshot: null });
    s.db.close();
  });

  it('rejects extra snapshot fields and malformed archived snapshots', async () => {
    const s = makeTestApp();
    const u = await registerUser(s.app);
    const path = '/api/v1/account/reader-settings';
    const put = (value: unknown) => s.app.request(path, { method: 'PUT', headers: u.headers, body: JSON.stringify({ snapshot: value, source_device: 'X4', firmware_family: 'crosspoint', firmware_version: '2.0' }) });
    expect((await put({ ...snapshot, password: 'secret' })).status).toBe(400);
    expect((await put({ version: 1, settings: [{ key: 'fontSize', type: 'enum', value: 0 }] })).status).toBe(400);
    for (const type of [['toggle'], { toString: null }]) {
      expect((await put({ version: 1, settings: [{ key: 'hyphenationEnabled', type, value: 1 }] })).status).toBe(400);
    }
    const archive = await (await s.app.request('/api/v1/account/export', { headers: u.headers })).json();
    archive.data.reader_settings_snapshot = [{ snapshot: '{broken', source_device: 'X4', firmware_family: 'crosspoint', firmware_version: '2.0', saved_at: 1 }];
    expect((await s.app.request('/api/v1/account/import', { method: 'POST', headers: u.headers, body: JSON.stringify({ archive, mode: 'replace' }) })).status).toBe(400);
    for (const source_device of ['', 'X4\n']) {
      archive.data.reader_settings_snapshot = [{ snapshot: JSON.stringify(snapshot), source_device, firmware_family: 'crosspoint', firmware_version: '2.0', saved_at: 1 }];
      expect((await s.app.request('/api/v1/account/import', { method: 'POST', headers: u.headers, body: JSON.stringify({ archive, mode: 'replace' }) })).status).toBe(400);
    }
    s.db.close();
  });
});
