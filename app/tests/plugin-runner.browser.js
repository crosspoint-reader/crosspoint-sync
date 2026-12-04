import { test, expect } from '@playwright/test'

test('the runner loads its inline host and blocks document requests', async ({ page, baseURL }) => {
  let navigations = 0
  await page.route('**/runner-destination', route => {
    navigations++
    return route.fulfill({ body: 'destination' })
  })
  await page.route('**/js/plugin-host.js', route => route.fulfill({
    body: 'function loadPlugins() { document.title = "Runner ready"; return true }',
  }))
  await page.goto('/')
  await page.evaluate(async base => (await import('/src/pluginRunner.js')).acquireRunner(base), baseURL)
  const runner = page.frameLocator('iframe[title="CrossPoint plugin runner"]')
  await expect.poll(() => runner.locator('title').textContent()).toBe('Runner ready')
  const blocked = page.waitForEvent('console', message => /frame-src|Content Security Policy/i.test(message.text()))
  await runner.locator('body').evaluate((_, url) => location.assign(url), baseURL + '/runner-destination')
  await blocked
  expect(navigations).toBe(0)
})
