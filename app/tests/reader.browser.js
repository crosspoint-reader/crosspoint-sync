import { expect, test } from '@playwright/test'

test.use({ viewport: { width: 390, height: 844 } })

test('keeps the same Duo page text and line breaks when opened', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 27_3 like Mac OS X)', hasTouch: true })
  const page = await context.newPage()
  await page.addInitScript(() => localStorage.setItem('crosspoint-reading-preferences', JSON.stringify({ spread: true })))
  await page.goto('/tests/reader.html?duo')
  await page.getByRole('button', { name: 'Read Book.epub' }).click()
  const book = page.getByRole('article', { name: 'Book text' })
  await page.getByRole('button', { name: 'Reading tools' }).click()
  await page.getByRole('button', { name: 'Contents' }).click()
  await page.getByRole('button', { name: 'Chapter one' }).click()
  const { width, height } = await book.boundingBox()
  for (let i = 0; i < 5; i++) await book.click({ position: { x: width - 10, y: height / 2 } })

  const visibleLines = () => book.evaluate(el => {
    const box = el.getBoundingClientRect()
    const right = getComputedStyle(el).columnCount === '2'
    const left = right ? box.left + box.width / 2 : box.left
    const lines = []
    for (const [index, p] of [...el.querySelectorAll('p')].entries()) {
      const node = p.firstChild
      if (!node || node.nodeType !== Node.TEXT_NODE) continue
      for (let offset = 0; offset < node.length; offset++) {
        const range = document.createRange()
        range.setStart(node, offset)
        range.setEnd(node, offset + 1)
        const rect = range.getBoundingClientRect()
        if (!rect.width || !rect.height || rect.left < left - 2 || rect.right > box.right + 2 || rect.top < box.top - 2 || rect.bottom > box.bottom + 2) continue
        const line = lines.at(-1)
        if (line?.index === index && Math.abs(line.top - rect.top) < 1) line.text += node.data[offset]
        else lines.push({ index, top: rect.top, text: node.data[offset] })
      }
    }
    return lines.map(({ index, text }) => `${index}:${text}`)
  })
  const closed = await visibleLines()
  expect(closed.length).toBeGreaterThan(5)
  await page.setViewportSize({ width: 1200, height: 800 })
  await expect(book).toHaveCSS('column-count', '2')
  await expect.poll(visibleLines).toEqual(closed)
  const fitted = await book.evaluate(el => {
    const page = el.getBoundingClientRect()
    const holder = el.parentElement.getBoundingClientRect()
    return { fits: page.left >= holder.left && page.right <= holder.right && page.top >= holder.top && page.bottom <= holder.bottom,
      page: [page.left, page.top, page.right, page.bottom], holder: [holder.left, holder.top, holder.right, holder.bottom], zoom: getComputedStyle(el).zoom }
  })
  expect(fitted.fits, JSON.stringify(fitted)).toBe(true)
  await context.close()
})

test('keeps the first visible unsaved passage on the Duo right page', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X)', hasTouch: true })
  const page = await context.newPage()
  await page.addInitScript(() => localStorage.setItem('crosspoint-reading-preferences', JSON.stringify({ spread: true })))
  await page.goto('/tests/reader.html?duo')
  await page.getByRole('button', { name: 'Read Book.epub' }).click()
  const book = page.getByRole('article', { name: 'Book text' })
  await page.getByRole('button', { name: 'Reading tools' }).click()
  await page.getByRole('button', { name: 'Contents' }).click()
  await page.getByRole('button', { name: 'Chapter one' }).click()
  const { width, height } = await book.boundingBox()
  await book.click({ position: { x: width - 10, y: height / 2 } })
  const key = await page.evaluate(() => Object.keys(localStorage).find(key => key.startsWith('crosspoint-guest-reader:')))
  expect(key).toBeTruthy()
  await page.evaluate(key => {
    const place = JSON.parse(localStorage.getItem(key))
    localStorage.setItem(key, JSON.stringify({ ...place, progress: '/body/DocFragment[2]/body/p[999]/text()[1].20', percentage: .25 }))
  }, key)
  await page.reload()
  await page.getByRole('button', { name: 'Read Book.epub' }).click()
  await expect(book.locator('p')).toHaveCount(66)
  const firstVisible = () => book.evaluate(el => {
    const box = el.getBoundingClientRect()
    for (const [index, p] of [...el.querySelectorAll('p')].entries()) {
      const node = p.firstChild
      for (let offset = 0; offset < node.length; offset++) {
        const range = document.createRange()
        range.setStart(node, offset)
        range.setEnd(node, offset + 1)
        const rect = range.getBoundingClientRect()
        if (rect.left >= box.left && rect.left < box.right && rect.top >= box.top && rect.bottom <= box.bottom) return { index, offset }
      }
    }
  })
  const current = await firstVisible()
  expect(current).toBeTruthy()
  const passageX = () => book.evaluate((el, { index, offset }) => {
    const node = el.querySelectorAll('p')[index].firstChild
    const range = document.createRange()
    range.setStart(node, offset)
    range.setEnd(node, offset + 1)
    return { x: range.getBoundingClientRect().left - el.getBoundingClientRect().left, width: el.clientWidth }
  }, current)
  await page.setViewportSize({ width: 1200, height: 800 })
  await expect(book).toHaveCSS('column-count', '2')
  await expect.poll(async () => {
    const { x, width } = await passageX()
    return x - width / 2
  }).toBeGreaterThan(0)
  const position = await passageX()
  expect(position.x).toBeLessThan(position.width)
  await context.close()
})

test('puts the current Duo passage on the right after opening in landscape', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 27_3 like Mac OS X)', hasTouch: true })
  const page = await context.newPage()
  await page.addInitScript(() => localStorage.setItem('crosspoint-reading-preferences', JSON.stringify({ spread: true })))
  await page.goto('/tests/reader.html?duo')
  await page.getByRole('button', { name: 'Read Book.epub' }).click()
  const book = page.getByRole('article', { name: 'Book text' })
  await expect(book).toHaveCSS('column-count', 'auto')
  await page.getByRole('button', { name: 'Reading tools' }).click()
  await page.getByRole('button', { name: 'Contents' }).click()
  await page.getByRole('button', { name: 'Chapter one' }).click()
  const { width, height } = await book.boundingBox()
  for (let i = 0; i < 5; i++) await book.click({ position: { x: width - 10, y: height / 2 } })
  const savedProgress = () => page.evaluate(() => {
    const values = Object.values(localStorage).map(value => { try { return JSON.parse(value) } catch { return null } })
    return values.find(value => value?.progress?.startsWith('/body/'))?.progress
  })
  await expect.poll(savedProgress).toMatch(/\/p\[\d+\]\/text\(\)\[1\]\.\d+$/)
  const progress = await savedProgress()
  expect(Number(progress.match(/\/p\[(\d+)\]/)[1])).toBeGreaterThan(10)
  const passageX = path => book.evaluate((el, path) => {
    const match = path.match(/\/p\[(\d+)\]\/text\(\)\[1\]\.(\d+)$/)
    const node = el.querySelectorAll('p')[Number(match[1]) - 1].firstChild
    const range = document.createRange()
    range.setStart(node, Number(match[2]))
    range.setEnd(node, Number(match[2]) + 1)
    const text = range.getBoundingClientRect()
    const box = el.getBoundingClientRect()
    return { x: text.left - box.left, width: box.width }
  }, path)
  await page.setViewportSize({ width: 1200, height: 800 })
  await expect(book).toHaveCSS('column-count', '2')
  await expect.poll(async () => (await passageX(progress)).x).toBeLessThan(1112)
  const position = await passageX(progress)
  expect(position.x).toBeGreaterThan(position.width / 2)
  expect(position.x).toBeLessThan(position.width)
  await book.click({ position: { x: position.width - 10, y: height / 2 } })
  await expect.poll(savedProgress).not.toBe(progress)
  await page.waitForTimeout(100)
  const turned = await passageX(await savedProgress())
  expect(turned.x).toBeGreaterThan(turned.width / 2)
  expect(turned.x).toBeLessThan(turned.width)
  const turnedProgress = await savedProgress()
  await page.setViewportSize({ width: 800, height: 1200 })
  await expect(book).toHaveCSS('column-count', 'auto')
  await expect.poll(async () => (await passageX(turnedProgress)).x).toBeGreaterThanOrEqual(0)
  expect((await passageX(turnedProgress)).x).toBeLessThan(800)
  expect(await savedProgress()).toBe(turnedProgress)
  await page.setViewportSize({ width: 390, height: 844 })
  await expect(book).toHaveCSS('column-count', 'auto')
  await expect.poll(async () => (await passageX(turnedProgress)).x).toBeGreaterThanOrEqual(0)
  await expect.poll(async () => (await passageX(turnedProgress)).x).toBeLessThan(390)
  expect(await savedProgress()).toBe(turnedProgress)
  await context.close()
})

test('shows two pages only in a wide landscape Mac window when enabled', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1200, height: 800 }, userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X)' })
  const page = await context.newPage()
  await page.addInitScript(() => localStorage.setItem('crosspoint-reading-preferences', JSON.stringify({ spread: true })))
  await page.goto('/tests/reader.html')
  await page.getByRole('button', { name: 'Read Book.epub' }).click()
  const book = page.getByRole('article', { name: 'Book text' })
  await expect(book).toHaveCSS('column-count', '2')
  expect(await book.evaluate(el => el.clientWidth)).toBeGreaterThan(900)
  await page.getByRole('button', { name: 'Reading tools' }).click()
  await page.getByRole('button', { name: 'Contents' }).click()
  await page.getByRole('button', { name: 'Chapter one' }).click()
  await expect(book.locator('p').first()).toBeVisible()
  const sides = await book.evaluate(el => {
    const box = el.getBoundingClientRect()
    return [...el.querySelectorAll('p')].flatMap(p => [...p.getClientRects()])
      .filter(r => r.right > box.left && r.left < box.right && r.bottom > box.top && r.top < box.bottom)
      .map(r => r.left < box.left + box.width / 2 ? 'left' : 'right')
  })
  expect(sides).toContain('left')
  expect(sides).toContain('right')
  const { width, height } = await book.boundingBox()
  await book.click({ position: { x: width - 10, y: height / 2 } })
  await expect.poll(() => book.evaluate(el => el.scrollLeft)).toBeGreaterThan(width - 1)
  const clipped = await book.evaluate(el => {
    const box = el.getBoundingClientRect()
    return [...el.querySelectorAll('p')].flatMap(p => [...p.getClientRects()])
      .filter(r => r.right > box.left && r.left < box.right && r.bottom > box.top && r.top < box.bottom)
      .filter(r => r.left < box.left - 1 || r.right > box.right + 1)
      .map(r => ({ left: Math.round(r.left - box.left), right: Math.round(r.right - box.right) }))
  })
  expect(clipped).toEqual([])
  await page.setViewportSize({ width: 800, height: 1200 })
  await expect(book).toHaveCSS('column-count', 'auto')
  expect(await book.evaluate(el => el.clientWidth)).toBeLessThan(700)
  await context.close()
})

test('keeps bookmarks but offers no reader lookup or highlights', async ({ page }) => {
  await page.goto('/tests/reader.html')
  await page.getByRole('button', { name: 'Read Book.epub' }).click()
  const reader = page.getByRole('dialog')
  const book = reader.getByRole('article', { name: 'Book text' })
  await reader.getByRole('button', { name: 'Reading tools' }).click()
  await reader.getByRole('button', { name: 'Contents' }).click()
  await reader.getByRole('button', { name: 'Chapter one' }).click()
  await book.locator('p').first().evaluate(p => {
    const range = document.createRange()
    range.selectNodeContents(p)
    getSelection().removeAllRanges()
    getSelection().addRange(range)
  })
  await expect(reader.getByRole('button', { name: 'Highlight' })).toHaveCount(0)
  await expect(reader.getByRole('button', { name: 'Look up' })).toHaveCount(0)
  await reader.getByRole('button', { name: 'Reading tools' }).click()
  await expect(reader.getByRole('button', { name: 'Highlights' })).toHaveCount(0)
  await expect(reader.getByRole('button', { name: 'Dictionary' })).toHaveCount(0)
  await expect(reader.getByRole('switch', { name: 'Sync highlights' })).toHaveCount(0)
  await expect(reader.getByRole('button', { name: 'Bookmarks' })).toBeVisible()
  await reader.getByRole('button', { name: 'Appearance' }).click()
  await reader.getByRole('button', { name: 'Typography' }).click()
  await expect(reader.getByText('Focus reading')).toHaveCount(0)
  await expect(reader.getByText('Append new highlights to My Clippings.txt')).toHaveCount(0)
})

test('hides the Controls sheet on iPhone, iPad, and macOS', async ({ browser }) => {
  for (const [userAgent, touchPoints] of [
    ['Mozilla/5.0 (iPhone; CPU iPhone OS 26_0)', 5],
    ['Mozilla/5.0 (Macintosh; Intel Mac OS X)', 5],
    ['Mozilla/5.0 (Macintosh; Intel Mac OS X)', 0],
  ]) {
    const context = await browser.newContext({ userAgent, hasTouch: touchPoints > 0 })
    const page = await context.newPage()
    await page.addInitScript(points => Object.defineProperty(navigator, 'maxTouchPoints', { value: points }), touchPoints)
    await page.goto('/tests/reader.html')
    await page.getByRole('button', { name: 'Read Book.epub' }).click()
    const reader = page.getByRole('dialog')
    await reader.getByRole('button', { name: 'Appearance' }).click()
    await expect(reader.getByRole('button', { name: 'Typography' })).toBeVisible()
    await expect(reader.getByRole('button', { name: 'Controls' })).toHaveCount(0)
    await context.close()
  }
})

test('keeps Android side-button setting and page turns', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'userAgent', { value: 'Mozilla/5.0 (Linux; Android 16)' })
    window.CrossPointReader = { configure() {} }
  })
  await page.goto('/tests/reader.html')
  await page.getByRole('button', { name: 'Read Book.epub' }).click()
  const reader = page.getByRole('dialog')
  const book = reader.getByRole('article', { name: 'Book text' })
  await reader.getByRole('button', { name: 'Appearance' }).click()
  await reader.getByRole('button', { name: 'Controls' }).click()
  await expect(reader.getByText('Side buttons')).toBeVisible()
  await reader.getByRole('switch', { name: 'Touch page turns' }).click()
  await reader.getByRole('button', { name: 'Close', exact: true }).click()
  await reader.getByRole('button', { name: 'Reading tools' }).click()
  await reader.getByRole('button', { name: 'Contents' }).click()
  await reader.getByRole('button', { name: 'Chapter one' }).click()
  await expect(book.locator('p').first()).toBeVisible()
  const { width, height } = await book.boundingBox()
  await book.click({ position: { x: width - 10, y: height / 2 } })
  await expect(book).toHaveJSProperty('scrollLeft', 0)
  const before = await book.evaluate(el => el.scrollLeft)
  await page.evaluate(() => dispatchEvent(new CustomEvent('reader-key', { detail: 'up' })))
  await expect.poll(() => book.evaluate(el => el.scrollLeft)).toBeGreaterThan(before)
})

test('turns pages on macOS by tap and swipe despite an old disabled-touch preference', async ({ page }) => {
  await page.goto('/tests/reader.html')
  await page.evaluate(() => localStorage.setItem('crosspoint-reading-preferences', JSON.stringify({ touch: false })))
  await page.getByRole('button', { name: 'Read Book.epub' }).click()
  const reader = page.getByRole('dialog')
  const book = reader.getByRole('article', { name: 'Book text' })
  await reader.getByRole('button', { name: 'Reading tools' }).click()
  await reader.getByRole('button', { name: 'Contents' }).click()
  await reader.getByRole('button', { name: 'Chapter one' }).click()
  await expect(book.locator('p').first()).toBeVisible()
  const { width, height } = await book.boundingBox()
  await book.click({ position: { x: width - 10, y: height / 2 } })
  await expect.poll(() => book.evaluate(el => el.scrollLeft)).toBeGreaterThan(0)
  const afterTap = await book.evaluate(el => el.scrollLeft)
  await book.evaluate(el => {
    const rect = el.getBoundingClientRect()
    const y = rect.top + rect.height / 2
    // Desktop WebKit has no Touch or TouchEvent constructor, so send plain events with the touch lists.
    const touch = (type, list, clientX) => el.dispatchEvent(Object.assign(new Event(type, { bubbles: true }), { [list]: [{ clientX, clientY: y }] }))
    touch('touchstart', 'touches', rect.right - 10)
    touch('touchend', 'changedTouches', rect.left + 10)
  })
  await expect.poll(() => book.evaluate(el => el.scrollLeft)).toBeGreaterThan(afterTap)
})

test('ignores old font hinting and anti-aliasing preferences', async ({ page }) => {
  await page.goto('/tests/reader.html')
  await page.evaluate(() => localStorage.setItem('crosspoint-reading-preferences', JSON.stringify({ smooth: false, hint: true })))
  await page.getByRole('button', { name: 'Read Book.epub' }).click()
  const reader = page.getByRole('dialog')
  const book = reader.getByRole('article', { name: 'Book text' })
  await reader.getByRole('button', { name: 'Appearance' }).click()
  await reader.getByRole('button', { name: 'Typography' }).click()
  await expect(reader.getByText('Text anti-aliasing')).toHaveCount(0)
  await expect(reader.getByText('Font hinting')).toHaveCount(0)
  await reader.getByRole('button', { name: 'Close', exact: true }).click()
  expect(await book.evaluate(el => ({ smoothing: el.style.webkitFontSmoothing, rendering: el.style.textRendering })))
    .toEqual({ smoothing: '', rendering: '' })
})

test('shows the chapter and page line at the bottom while reader controls are visible', async ({ page }) => {
  await page.goto('/tests/reader.html')
  await page.evaluate(() => localStorage.setItem('crosspoint-reading-preferences', JSON.stringify({ status: false, bar: 'Hide', battery: true, clock: 'Right' })))
  await page.getByRole('button', { name: 'Read Book.epub' }).click()
  const reader = page.getByRole('dialog')
  const book = reader.getByRole('article', { name: 'Book text' })
  const progress = reader.getByText(/^\d+ \/ \d+ · \d+%$/)
  await expect(reader.getByText('Chapter 1', { exact: true })).toBeVisible()
  await expect(progress).toBeVisible()
  await expect(reader.getByRole('button', { name: /^(Previous page|Next page|Contents|Sync position)$/ })).toHaveCount(0)
  await expect(reader.getByLabel('Battery')).toHaveCount(0)
  const { width, height } = await book.boundingBox()
  await book.click({ position: { x: width / 2, y: height / 2 } })
  await expect(reader.getByRole('button', { name: 'Reading tools' })).toHaveCount(0)
  await expect(progress).toHaveCount(0)
  await expect(reader.getByText('Chapter 1', { exact: true })).toHaveCount(0)
  await book.click({ position: { x: width / 2, y: height / 2 } })
  await expect(progress).toBeVisible()
  await expect(reader.getByText('Chapter 1', { exact: true })).toBeVisible()
})

test('reads a local EPUB, navigates, bookmarks and restores the same text after reflow', async ({ page }) => {
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  page.on('request', r => { if (r.url().includes('invalid.example')) errors.push('external EPUB request') })
  await page.goto('/tests/reader.html')
  const click = name => page.getByRole('button', { name, exact: true }).click()
  const box = page.getByRole('article')
  const next = async () => {
    const { width, height } = await box.boundingBox()
    await box.click({ position: { x: width - 10, y: height / 2 } })
  }
  // A page turn hides the controls; a tap in the center shows them again.
  const showControls = async () => {
    const { width, height } = await box.boundingBox()
    await box.click({ position: { x: width / 2, y: height / 2 } })
  }
  const place = () => page.evaluate(() => JSON.parse(localStorage.getItem(Object.keys(localStorage).find(k => k.startsWith('crosspoint-guest-reader:') && k.split(':').length === 2))))
  await click('Read Book.epub')
  await page.evaluate(() => document.documentElement.style.setProperty('--reader-bottom', '24px'))
  await expect(page.getByRole('dialog')).toHaveCSS('padding-bottom', '26px')
  await expect(box.locator('img').first()).toHaveJSProperty('complete', true)
  expect(await place()).toBeNull()
  await expect(page.getByRole('button', { name: 'Sync position' })).toHaveCount(0)
  await next()
  expect((await place()).progress).toContain('/img[1]')
  await showControls()
  await click('Close reader')
  await click('Read Book.epub')
  await expect.poll(() => box.evaluate(el => el.scrollLeft)).toBeGreaterThan(200)
  await click('Reading tools')
  await click('Contents')
  await click('Chapter one')
  await expect(box.locator('h1')).toHaveCSS('font-variant-caps', 'small-caps')
  await expect(box.locator('script')).toHaveCount(0)
  expect(await page.evaluate(() => window.leaked)).toBeUndefined()
  await next()
  await expect.poll(() => box.evaluate(el => el.scrollLeft)).toBeGreaterThan(200)
  await showControls()
  await click('Add bookmark')
  await expect(page.getByRole('button', { name: 'Remove bookmark' })).toBeVisible()
  const saved = await place()
  expect(saved.progress).toContain('/DocFragment[2]/body/')
  await click('Close reader')
  await click('Read Book.epub')
  await expect.poll(() => box.evaluate(el => el.scrollLeft)).toBeGreaterThan(200)
  await page.setViewportSize({ width: 780, height: 390 })
  await click('Appearance')
  await click('Display')
  await page.getByRole('switch', { name: 'Continuous scroll' }).click()
  await click('Close')
  await expect.poll(() => box.evaluate(el => el.scrollTop)).toBeGreaterThan(0)
  expect(await place()).toEqual(saved)
  expect(errors).toEqual([])
})

test('saves the first place of a book new to the library on opening', async ({ page }) => {
  await page.goto('/tests/reader.html?session')
  await page.getByRole('button', { name: 'Read Book.epub', exact: true }).click()
  await expect(page.getByRole('article')).toBeVisible()
  const saved = () => page.evaluate(() => Object.keys(localStorage).filter(k => k.includes('/reader/')).map(k => JSON.parse(localStorage.getItem(k))).find(r => r?.progress))
  await expect.poll(saved).toMatchObject({ pending: true, metadata: { filename: 'Book.epub' } })
})

test('shows a loading state and lets the reader close an unreadable file', async ({ page }) => {
  await page.goto('/tests/reader.html')
  await page.getByRole('button', { name: 'Read Book.epub' }).waitFor()
  await page.evaluate(() => {
    window.__TAURI_INTERNALS__.invoke = () => new Promise((_, reject) => {
      window.failRead = () => reject(Error('File unavailable'))
    })
  })
  await page.getByRole('button', { name: 'Read Book.epub' }).click()
  await expect(page.getByText('Opening book…')).toBeVisible()
  await page.evaluate(() => window.failRead())
  await expect(page.getByRole('alert')).toHaveText('File unavailable')
  await page.getByRole('button', { name: 'Close reader' }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
})

test('renders publisher initials, first lines and emphasis without changing the book text', async ({ page }) => {
  const external = []
  page.on('request', r => { if (r.url().includes('invalid.example')) external.push(r.url()) })
  await page.goto('/tests/reader.html?typography')
  await page.evaluate(() => Object.defineProperty(crypto, 'randomUUID', { value: undefined }))
  const click = name => page.getByRole('button', { name, exact: true }).click()
  await click('Read Book.epub')
  const paragraphs = page.getByRole('article').locator('p')
  const first = paragraphs.first()
  await expect(first).toHaveText('“Where is the harbour?” asked the captain. The water was still.')
  const pseudo = (n, which, prop) => paragraphs.nth(n).evaluate((p, [which, prop]) =>
    getComputedStyle(p, '::first-' + which).getPropertyValue(prop), [which, prop])
  await expect(first).toBeInViewport()
  expect(await pseudo(0, 'letter', 'float')).toBe('left')
  expect(await pseudo(0, 'letter', 'font-size')).toBe('60px')
  expect(await pseudo(0, 'letter', 'font-weight')).toBe('700')
  await expect(first).toHaveCSS('text-indent', '0px')
  const emphasis = first.locator('span')
  await expect(emphasis).toHaveCSS('font-variant-caps', 'small-caps')
  await expect(emphasis).toHaveCSS('font-weight', '700')
  await expect(emphasis).toHaveCSS('font-style', 'italic')
  expect(await pseudo(1, 'line', 'font-variant-caps')).toBe('small-caps')
  expect(parseFloat(await pseudo(1, 'line', 'letter-spacing'))).toBeCloseTo(.8)
  const initial = await page.evaluate(() => CSS.supports('initial-letter', '2') ? 'initial-letter' : '-webkit-initial-letter')
  expect(await pseudo(2, 'letter', initial)).toMatch(/^2/)
  const span = paragraphs.nth(3).locator('span')
  await expect(span).toHaveCSS('float', 'left')
  await expect(span).toHaveCSS('line-height', '45px')
  await expect(paragraphs.nth(3)).toHaveCSS('text-indent', '0px')
  const boldItalic = paragraphs.nth(3).locator('strong em')
  await expect(boldItalic).toHaveCSS('font-weight', '700')
  await expect(boldItalic).toHaveCSS('font-style', 'italic')
  expect(await pseudo(4, 'letter', 'font-size')).toBe('60px')
  expect(await pseudo(4, 'letter', 'float')).toBe('none')
  await expect(paragraphs.nth(1)).toHaveCSS('text-indent', '30px')
  await expect(paragraphs.nth(5)).toHaveCSS('text-indent', '-20px')
  await expect(paragraphs.nth(5)).toHaveCSS('margin-left', '20px')
  await expect(paragraphs.nth(6)).toHaveCSS('text-indent', '-20px')
  await expect(paragraphs.nth(6)).toHaveCSS('padding-left', '20px')
  const list = page.getByRole('article').locator('li')
  await expect(list.locator('cite')).toHaveCSS('font-style', 'italic')
  await expect(list.locator('s')).toHaveCSS('text-decoration-line', 'line-through')
  // The book's white page box is dropped; a highlighted word keeps its colour.
  const daybreak = paragraphs.filter({ hasText: 'Daybreak' })
  expect(await daybreak.evaluate(p => getComputedStyle(p.parentElement).backgroundColor)).toBe('rgba(0, 0, 0, 0)')
  await expect(daybreak.locator('span', { hasText: 'near' })).toHaveCSS('background-color', 'rgb(255, 255, 0)')
  await expect(list.locator('u')).toHaveCSS('text-decoration-line', 'underline')
  expect((await list.boundingBox()).x).toBeGreaterThanOrEqual((await first.boundingBox()).x)
  await expect(paragraphs.last()).toHaveCSS('text-indent', '0px')
  await expect(paragraphs.last().locator('span')).toHaveCSS('text-decoration-line', 'underline')
  await click('Add bookmark')
  await expect(page.getByRole('button', { name: 'Remove bookmark' })).toBeVisible()
  const xpath = await page.evaluate(() => JSON.parse(localStorage.getItem(Object.keys(localStorage).find(k => k.endsWith(':bookmarks'))))[0].xpath)
  expect(xpath).toBe('/body/DocFragment[1]/body/p[1]/text()[1].0')
  expect(external).toEqual([])
})

test('a space wrapping before italic text on the next page cannot move a bookmark forward', async ({ page }) => {
  await page.goto('/tests/reader.html')
  const progress = await page.evaluate(async () => {
    const { visiblePlace } = await import('/src/epub/layout.js')
    const view = document.createElement('article')
    view.className = 'paged'
    view.style.cssText = 'margin:20px;width:120px;height:60px;column-width:300px;column-fill:auto;column-gap:0;overflow:hidden;font:20px/20px monospace'
    view.innerHTML = '<p>Start</p><p style="break-before:column">Opener <i>testing</i></p>'
    document.body.append(view)
    const readable = [view.firstChild.firstChild, view.lastChild.firstChild, view.querySelector('i').firstChild]
      .map((node, i) => ({ node, path: 'text' + i, start: i * 7 }))
    return visiblePlace(view, { readable, illustrations: new Map(), count: 19 }, 0, 1).progress
  })
  expect(progress).toBe('text0.0')
})

test('keeps the same column when a percentage rounds just below a page boundary', async ({ page }) => {
  await page.goto('/tests/reader.html')
  expect(await page.evaluate(async () => {
    const { restore, visiblePlace } = await import('/src/epub/layout.js')
    const view = document.createElement('article')
    view.className = 'paged'
    view.style.cssText = 'width:350px;overflow:hidden'
    view.innerHTML = '<div style="width:1050px;height:30px"></div>'
    document.body.append(view)
    const chapter = { root: '/body', readable: [], illustrations: new Map() }
    view.scrollLeft = 700
    const saved = visiblePlace(view, chapter, 3, 52)
    view.scrollLeft = 0
    restore(view, chapter, 3, 52, saved)
    return view.scrollLeft
  })).toBe(700)
})

test('keeps a full-page illustration with publisher margins in one column after rotation', async ({ page }) => {
  await page.goto('/tests/reader.html?illustration')
  await page.getByRole('button', { name: 'Read Book.epub' }).click()
  const view = page.getByRole('article')
  await expect(view.locator('img')).toBeVisible()
  await page.setViewportSize({ width: 844, height: 390 })
  await expect.poll(() => view.evaluate(el => el.querySelector('img').getClientRects().length)).toBe(1)
  await expect.poll(() => view.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0)
  await page.setViewportSize({ width: 390, height: 844 })
  await expect.poll(async () => (await view.locator('img').boundingBox()).height).toBeGreaterThan(400)
})
