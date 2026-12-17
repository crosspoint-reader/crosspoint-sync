#!/usr/bin/env node
// End-to-end reader settings test against unmodified X4 Pro firmware images.
// Usage: EINK_QEMU_ROOT=/path/to/eink-qemu node app/scripts/test-reader-settings-emulator.mjs
import { spawn, execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { chromium, expect } from '@playwright/test'

const app = resolve(fileURLToPath(new URL('..', import.meta.url)))
const root = process.env.EINK_QEMU_ROOT
if (!root) throw new Error('Set EINK_QEMU_ROOT to the eink-qemu checkout')
const cli = process.env.EINK_QEMU_CLI ?? join(root, 'eink-qemu/desktop/target/release/eink-qemu')
if (!existsSync(cli)) throw new Error(`Build or install the eink-qemu CLI: ${cli}`)
const firmware = [
  {
    name: 'CrossPoint', file: 'crosspoint-x4pro.bin',
    openSettings: ['touch:180,561', 'wait-screen', 'touch:170,222'],
    changeOnReader: ['touch:422,324'], readerSetting: 'Quick Resume on Auto-Sleep',
    leaveSettings: ['press:home', 'wait-screen'],
    connect: ['touch:170,489', 'wait-screen', 'touch:170,145', 'wait:8', 'shot:wifi-list', 'touch:170,194', 'wait:12'],
    leaveTransfer: ['press:home', 'wait-screen'],
    appSetting: 'Restore Light on Wake', appValue: 0,
    region: [413, 624, 20, 20],
  },
  {
    name: 'CrossInk', file: 'crossink-x4pro.bin', wake: true,
    openSettings: ['touch:165,532'],
    changeOnReader: ['touch:416,475'], readerSetting: 'Dark Mode',
    leaveSettings: ['touch:35,56'],
    connect: ['touch:168,473', 'touch:161,200', 'wait:8', 'shot:wifi-list', 'touch:162,173', 'wait:12'],
    leaveTransfer: ['touch:33,56', 'wait-screen', 'touch:33,56', 'wait-screen'],
    appSetting: 'Refresh Frequency', appValue: 2,
    region: [345, 405, 100, 25],
  },
  {
    name: 'Witch', file: 'witch-x4pro.bin',
    openSettings: ['touch:351,724'],
    changeOnReader: ['touch:393,435'], readerSetting: 'Quick Resume on Timeout',
    leaveSettings: ['reset', 'ready'],
    connect: ['touch:175,618', 'touch:172,133', 'wait:8', 'shot:wifi-list', 'touch:165,164', 'wait:12'],
    leaveTransfer: ['reset', 'ready'],
    appSetting: 'Show Busy Indicator', appValue: 0,
    region: [370, 708, 48, 25],
  },
]
const port = Number(process.env.READER_TEST_PORT ?? 18080)
const webPort = Number(process.env.READER_TEST_WEB_PORT ?? 1421)
const evidence = process.env.READER_TEST_OUT ?? mkdtempSync(join(tmpdir(), 'reader-settings-emulator-'))
console.log(`Evidence: ${evidence}`)
const env = {
  ...process.env,
  X4NET: `-nic user,model=esp32_wifi,hostfwd=tcp:127.0.0.1:${port}-:80`,
}

function run(...args) {
  let output
  try { output = execFileSync(cli, args, { cwd: root, env, encoding: 'utf8', timeout: 240_000 }) }
  catch (error) {
    const line = String(error.stdout ?? '').trim().split('\n').findLast(value => value.includes('"error"'))
    throw new Error(`${args[0]} failed: ${line ?? error.message}`)
  }
  const records = output.trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
  const failed = records.find(record => record.ok === false)
  if (failed) throw new Error(`${args[0]} failed: ${JSON.stringify(failed)}`)
  return records
}

async function waitFor(url, timeout = 20_000) {
  const until = Date.now() + timeout
  while (Date.now() < until) {
    try { if ((await fetch(url, { signal: AbortSignal.timeout(1500) })).ok) return }
    catch { /* still starting */ }
    await delay(400)
  }
  throw new Error(`Timed out waiting for ${url}`)
}

async function settings() {
  const response = await fetch(`http://127.0.0.1:${port}/api/settings`, { signal: AbortSignal.timeout(30000) })
  if (!response.ok) throw new Error(`/api/settings returned ${response.status}`)
  return response.json()
}

function value(items, name) {
  const item = items.find(entry => entry.name === name)
  if (!item) throw new Error(`Missing reader setting: ${name}`)
  return item.value
}

async function changedPixels(page, beforeFile, afterFile, [x, y, width, height]) {
  const before = readFileSync(beforeFile).toString('base64')
  const after = readFileSync(afterFile).toString('base64')
  return page.evaluate(async ({ before, after, x, y, width, height }) => {
    const pixels = async base64 => {
      const image = new Image()
      image.src = `data:image/png;base64,${base64}`
      await image.decode()
      const canvas = document.createElement('canvas')
      canvas.width = image.width
      canvas.height = image.height
      const context = canvas.getContext('2d')
      context.drawImage(image, 0, 0)
      return context.getImageData(x, y, width, height).data
    }
    const a = await pixels(before), b = await pixels(after)
    let changed = 0
    for (let i = 0; i < a.length; i += 4) if (Math.abs(a[i] - b[i]) > 100) changed++
    return changed
  }, { before, after, x, y, width, height })
}

async function testFirmware(page, profile) {
  const { name, file } = profile
  const dir = join(evidence, name.toLowerCase())
  console.log(`\n${name}: booting ${file}`)
  try {
    run('start', join(root, file), '--machine', 'x4pro', '--wifi', '--sleep', 'on',
      '--out', dir, ...(profile.wake ? [] : ['ready', 'shot:home']))
    if (profile.wake) {
      await delay(3000)
      run('do', '--session', dir, 'press:power', 'ready', 'touch:240,753', 'shot:home')
    }
    // Device -> app: change a visible setting with the emulator touchscreen.
    run('do', '--session', dir, ...profile.openSettings, 'shot:display-before',
      ...profile.changeOnReader, 'shot:display-before-app', ...profile.leaveSettings,
      ...profile.connect, 'shot:file-transfer-online')
    await waitFor(`http://127.0.0.1:${port}/api/status`, 20_000)
    const current = await settings()
    expect(value(current, profile.readerSetting)).toBe(1)
    expect(value(current, profile.appSetting)).not.toBe(profile.appValue)

    // The browser mounts the production ReaderSettings component. Route its
    // same-origin requests to the real reader rather than mock API responses.
    await page.goto(`http://127.0.0.1:${webPort}/tests/reader-settings-emulator.html`)
    const readerControl = page.getByRole('checkbox', { name: profile.readerSetting })
    const appControl = page.getByLabel(profile.appSetting, { exact: true })
    await expect(readerControl).toBeChecked({ timeout: 25000 })
    if (profile.appValue === 0) await expect(appControl).toBeChecked()
    else await expect(appControl).toHaveValue('3')
    await page.screenshot({ path: join(dir, 'app-before.png'), fullPage: true })

    // App -> device: change a second setting, then verify the API and its
    // visible value on the emulator after leaving File Transfer.
    if (profile.appValue === 0) await appControl.click()
    else await appControl.selectOption(String(profile.appValue))
    if (profile.appValue === 0) await expect(appControl).not.toBeChecked({ timeout: 25000 })
    else await expect(appControl).toHaveValue(String(profile.appValue), { timeout: 25000 })
    await expect(page.getByText('Reader setting updated')).toBeVisible({ timeout: 25000 })
    expect(value(await settings(), profile.appSetting)).toBe(profile.appValue)
    await page.screenshot({ path: join(dir, 'app-after.png'), fullPage: true })
    run('do', '--session', dir, ...profile.leaveTransfer, 'shot:home-after-app',
      ...profile.openSettings, 'shot:display-after-app')
    const changed = await changedPixels(page, join(dir, 'shots/display-before-app.png'),
      join(dir, 'shots/display-after-app.png'), profile.region)
    if (changed < 10) throw new Error(`${profile.appSetting} did not visibly change on emulator (${changed} pixels)`)
    console.log(`${name}: passed; emulator -> app and app -> emulator verified`)
  } finally {
    try { run('stop', '--session', dir) } catch (error) { console.warn(`${name}: stop: ${error.message}`) }
  }
}

const vite = spawn(join(app, 'node_modules/.bin/vite'), ['--host', '127.0.0.1', '--port', String(webPort), '--strictPort'], {
  cwd: app, stdio: 'ignore', env: process.env,
})
let browser
try {
  await waitFor(`http://127.0.0.1:${webPort}/tests/reader-settings-emulator.html`)
  browser = await chromium.launch({ channel: 'chrome' })
  const page = await browser.newPage({ viewport: { width: 900, height: 900 } })
  await page.route('**/reader/**', async route => {
    const request = route.request()
    const upstream = new URL(request.url())
    upstream.host = `127.0.0.1:${port}`
    upstream.pathname = upstream.pathname.replace(/^\/reader/, '')
    try {
      const response = await fetch(upstream, {
        method: request.method(), headers: { 'content-type': request.headers()['content-type'] ?? 'application/json' },
        body: ['GET', 'HEAD'].includes(request.method()) ? undefined : request.postDataBuffer(),
      })
      await route.fulfill({ status: response.status, contentType: response.headers.get('content-type') ?? 'text/plain', body: Buffer.from(await response.arrayBuffer()) })
    } catch (error) { await route.abort('failed'); console.error(`Reader request: ${error.stack}; cause: ${error.cause}`) }
  })
  const selected = firmware.filter(profile => !process.env.READER_TEST_ONLY || profile.name === process.env.READER_TEST_ONLY)
  if (!selected.length) throw new Error(`Unknown firmware: ${process.env.READER_TEST_ONLY}`)
  for (const profile of selected) await testFirmware(page, profile)
  console.log(`\n${selected.map(profile => profile.name).join(', ')} passed. Evidence: ${evidence}`)
} finally {
  await browser?.close()
  vite.kill()
}
