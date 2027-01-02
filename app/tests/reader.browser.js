import { readFileSync } from 'node:fs'
import { expect, test } from '@playwright/test'

test.use({ viewport: { width: 390, height: 844 } })

// Open the test book; query picks a fixture variant, prefs are saved reading preferences.
async function openReader(page, { query = '', prefs } = {}) {
  if (prefs) await page.addInitScript(prefs => localStorage.setItem('crosspoint-reading-preferences', JSON.stringify(prefs)), prefs)
  await page.goto('/tests/reader.html' + query)
  await page.getByRole('button', { name: 'Read Book.epub', exact: true }).click()
  return page.getByRole('article', { name: 'Book text' })
}

// A Duo with two-page reading on and the test book open.
async function openDuo(browser, userAgent = 'Mozilla/5.0 (iPhone; CPU iPhone OS 27_3 like Mac OS X)', viewport = { width: 390, height: 844 }, query = '?duo') {
  const context = await browser.newContext({ viewport, userAgent, hasTouch: true })
  const page = await context.newPage()
  return { context, page, book: await openReader(page, { query, prefs: { spread: true } }) }
}

// Tap the right edge to turn a page, or the center to show or hide the controls.
async function tap(book, center = false) {
  const { width, height } = await book.boundingBox()
  await book.click({ position: { x: center ? width / 2 : width - 10, y: height / 2 } })
}

const guestKey = page => page.evaluate(() => Object.keys(localStorage).find(k => k.startsWith('crosspoint-guest-reader:') && k.split(':').length === 2))
const guestPlace = async page => page.evaluate(key => JSON.parse(localStorage.getItem(key)), await guestKey(page))

// Change the saved place, then open the book again.
async function reopenAt(page, change) {
  await expect.poll(() => guestKey(page)).toBeTruthy()
  await page.evaluate(([key, change]) => localStorage.setItem(key, JSON.stringify({ ...JSON.parse(localStorage.getItem(key)), ...change })), [await guestKey(page), change])
  await page.reload()
  await page.getByRole('button', { name: 'Read Book.epub' }).click()
}

// Where a saved place's character is, relative to the book text box.
const placeBox = (book, progress) => book.evaluate((el, progress) => {
  const [, p, offset] = progress.match(/\/p\[(\d+)\]\/text\(\)\[1\]\.(\d+)$/)
  const node = el.querySelectorAll('p')[p - 1].firstChild
  const range = document.createRange()
  range.setStart(node, +offset)
  range.setEnd(node, +offset + 1)
  const rect = range.getBoundingClientRect(), box = el.getBoundingClientRect()
  return { x: rect.left - box.left, top: rect.top - box.top, width: box.width }
}, progress)

// The first character on the page, as the end of a place. A space at a line end has no width and can sit on the page's edge.
const firstVisible = book => book.evaluate(el => {
  const box = el.getBoundingClientRect(), range = document.createRange()
  for (const [index, p] of [...el.querySelectorAll('p')].entries()) {
    const node = p.firstChild
    for (let offset = 0; offset < node.length; offset++) {
      range.setStart(node, offset)
      range.setEnd(node, offset + 1)
      const rect = range.getBoundingClientRect()
      if (rect.width && rect.left >= box.left && rect.left < box.right && rect.top >= box.top && rect.bottom <= box.bottom) return `/p[${index + 1}]/text()[1].${offset}`
    }
  }
})

async function openChapter(page) {
  await page.getByRole('button', { name: 'Reading tools' }).click()
  await page.getByRole('button', { name: 'Contents' }).click()
  await page.getByRole('button', { name: 'Chapter one' }).click()
  // Page turns are ignored until the chapter has loaded.
  await expect(page.getByRole('article').locator('p').nth(9)).toBeAttached()
  await settled(page) // a chapter loaded ahead is there before the message is
  await expect(page.getByText('Loading chapter…')).toBeHidden()
}

test('opens a book at its saved place on an unfolded Duo', async ({ browser }) => {
  const { context, page, book } = await openDuo(browser)
  await openChapter(page)
  for (let i = 0; i < 7; i++) await tap(book)
  await expect.poll(async () => (await guestPlace(page))?.progress).toMatch(/\/p\[[3-9]\d\]\/text\(\)\[1\]\.\d+$/)
  const { progress } = await guestPlace(page)
  await page.setViewportSize({ width: 951, height: 669 })
  await page.reload()
  await page.getByRole('button', { name: 'Read Book.epub' }).click()
  await expect(book).toHaveCSS('column-count', '2')
  await expect.poll(async () => { const { x, width } = await placeBox(book, progress); return x >= 0 && x < width }).toBe(true)
  // Turning a page goes on from there, not from the start of the chapter.
  await tap(book)
  const paragraph = (place) => Number(place.match(/\/p\[(\d+)\]/)?.[1] ?? 0)
  await expect.poll(async () => (await guestPlace(page)).progress).not.toBe(progress)
  expect(paragraph((await guestPlace(page)).progress)).toBeGreaterThanOrEqual(paragraph(progress))
  await context.close()
})

// The reader places the page again a few frames after a resize, however slow the machine is.
const resize = async (page, size) => {
  await page.setViewportSize(size)
  await page.evaluate(async () => { for (let i = 0; i < 6; i++) await new Promise(requestAnimationFrame) })
}
// With the Appearance sheet open: the chapter is laid out again at another text size.
const resizeText = async (page, size) => {
  const book = page.getByRole('article')
  await page.getByRole('combobox', { name: 'Font size' }).selectOption(size)
  await expect(book).toHaveCSS('font-size', size + 'px')
  await expect(book.locator('p')).toHaveCount(66)
  await expect(page.getByText('Loading chapter…')).toBeHidden()
}
const onPage = ({ x, width }) => x >= -1 && x < width - 1 // at the full width it is on the next page
const shows = async (book, progress) => onPage(await placeBox(book, progress))

for (const [name, query, closed, open] of [
  ['a phone is rotated', '', { width: 375, height: 812 }, { width: 812, height: 375 }],
  ['a Duo is folded', '?duo', { width: 466, height: 678 }, { width: 951, height: 669 }],
]) test(`keeps the place when ${name}`, async ({ browser }) => {
  const { context, page, book } = await openDuo(browser, undefined, closed, query)
  await openChapter(page)
  for (let i = 0; i < 3; i++) await tap(book)
  const saved = await guestPlace(page), offset = await book.evaluate(el => el.scrollLeft)
  for (let i = 0; i < 3; i++) {
    await resize(page, open)
    expect(await shows(book, saved.progress)).toBe(true)
    await resize(page, closed)
    expect(await book.evaluate(el => el.scrollLeft)).toBe(offset)
  }
  expect(await guestPlace(page)).toEqual(saved)

  const reopen = async change => {
    await reopenAt(page, change)
    await expect(book.locator('p')).toHaveCount(66)
    await expect(page.getByText('Loading chapter…')).toBeHidden()
    await resize(page, closed)
  }
  // A place just opened that is far down its page: where the last paragraph on it begins.
  const last = await book.evaluate(el => [...el.querySelectorAll('p')].findLastIndex(p => p.getBoundingClientRect().left < el.getBoundingClientRect().right) + 1)
  const progress = saved.progress.replace(/\/p\[.*/, `/p[${last}]/text()[1].0`)
  await reopen({ progress })
  for (const size of [closed, open, closed]) { await resize(page, size); expect(await shows(book, progress)).toBe(true) }

  // A place that is only a percentage keeps the words it was first shown with.
  for (const percentage of [.2, .3, .4, .5, .6]) {
    await reopen({ progress: 'audiobookshelf:1', percentage })
    const first = await firstVisible(book)
    for (const size of [open, closed]) { await resize(page, size); expect(await shows(book, first), `${percentage}`).toBe(true) }
    await page.getByRole('button', { name: 'Appearance' }).click()
    for (const size of ['30', '20']) { await resizeText(page, size); expect(await shows(book, first), `${percentage} at ${size}`).toBe(true) }
  }
  await context.close()
})

for (const [name, query, closed, open] of [
  ['a heading when a phone is rotated', '?sections', { width: 375, height: 812 }, { width: 812, height: 375 }],
  ['a bookmark when a Duo is folded', '?duo', { width: 466, height: 678 }, { width: 951, height: 669 }],
]) test(`after a jump, keeps ${name} or the text size changes`, async ({ browser }) => {
  const { context, page, book } = await openDuo(browser, undefined, closed, query)
  await openChapter(page)
  const click = name => page.getByRole('button', { name, exact: true }).click()
  let target = () => book.evaluate(el => {
    const box = el.getBoundingClientRect(), { left, top } = el.querySelector('h2').getBoundingClientRect()
    return { x: left - box.left, top: top - box.top, width: box.width }
  })
  if (name.startsWith('a heading')) {
    await click('Reading tools')
    await click('Contents')
    await click('Chapter two')
  } else {
    // In large text a page can begin inside a paragraph. In smaller text those words are further down the page.
    await click('Appearance')
    await resizeText(page, '40')
    await click('Close')
    for (let i = 0; i < 6; i++) await page.keyboard.press('ArrowRight')
    const { progress } = await guestPlace(page)
    expect(progress).toMatch(/\.[1-9]\d*$/)
    target = () => placeBox(book, progress)
    await click('Add bookmark')
    await click('Appearance')
    await resizeText(page, '20')
    await click('Close')
    await openChapter(page)
    await click('Reading tools')
    await click('Bookmarks')
    await page.getByRole('dialog').getByRole('button', { name: /%$/ }).click()
  }
  await expect(book.locator('p')).toHaveCount(66)
  await expect(page.getByText('Loading chapter…')).toBeHidden()
  const visible = async () => onPage(await target())
  expect(await visible()).toBe(true)
  expect((await target()).top).toBeGreaterThan(100)
  const saved = await guestPlace(page)
  for (const size of [open, closed]) { await resize(page, size); expect(await visible()).toBe(true) }
  await click('Appearance')
  for (const size of ['30', '40', '20']) { await resizeText(page, size); expect(await visible(), size).toBe(true) }
  await click('Close')
  // Only turning the page saves another place and lets go of the target.
  expect(await guestPlace(page)).toEqual(saved)
  await page.keyboard.press('ArrowRight')
  const { progress } = await guestPlace(page)
  expect(progress).not.toBe(saved.progress)
  for (const size of [open, closed]) { await resize(page, size); expect(await shows(book, progress)).toBe(true) }
  await context.close()
})

test('keeps the last page of a chapter, alone on the left of a Duo, when it is folded', async ({ browser }) => {
  const { context, page, book } = await openDuo(browser, undefined, { width: 951, height: 590 })
  await openChapter(page)
  for (let i = 0; i < 20 && !await book.evaluate(el => el.scrollLeft + el.clientWidth >= el.scrollWidth - 2); i++) await tap(book)
  await expect(book).toHaveClass(/reader-odd/)
  const words = await firstVisible(book)
  expect((await guestPlace(page)).progress).toBe('/body/DocFragment[2]/body' + words)
  await resize(page, { width: 466, height: 678 })
  expect(await shows(book, words)).toBe(true)
  await context.close()
})

test('reflows the text at the same size when a Duo is unfolded, turned or closed', async ({ browser }) => {
  const closed = { width: 466, height: 678 }, landscape = { width: 951, height: 669 }, upright = { width: 669, height: 951 }
  // The size letters are drawn at, and the width of the line they fill.
  const text = (book) => book.evaluate(el => {
    const range = document.createRange()
    range.selectNodeContents(el.querySelector('h1').firstChild)
    return { letter: Math.round(range.getClientRects()[0].height), line: el.querySelector('p').getClientRects()[0].width, page: el.getBoundingClientRect().width, holder: el.parentElement.getBoundingClientRect() }
  })
  const letters = []
  for (const start of [closed, landscape, upright]) {
    const { context, page, book } = await openDuo(browser)
    await openChapter(page)
    await tap(book)
    await page.setViewportSize(start)
    await page.reload()
    await page.getByRole('button', { name: 'Read Book.epub' }).click()
    await expect(book.locator('p')).toHaveCount(66)
    for (const size of [start, landscape, upright, landscape, closed]) {
      await page.setViewportSize(size)
      await expect(book).toHaveCSS('column-count', size === landscape ? '2' : 'auto')
      await page.waitForTimeout(300)
      const { letter, line, page: width, holder } = await text(book)
      letters.push(letter)
      expect(width).toBeLessThanOrEqual(holder.width)
      expect(line).toBeGreaterThan(size === landscape ? width * .4 : width * .9)
    }
    await context.close()
  }
  expect(new Set(letters).size, letters.join()).toBe(1)
})

test('keeps the first visible unsaved passage on the Duo right page', async ({ browser }) => {
  const { context, page, book } = await openDuo(browser, 'Mozilla/5.0 (Macintosh; Intel Mac OS X)')
  await openChapter(page)
  await tap(book)
  await reopenAt(page, { progress: '/body/DocFragment[2]/body/p[999]/text()[1].20', percentage: .25 })
  await expect(book.locator('p')).toHaveCount(66)
  const current = await firstVisible(book)
  expect(current).toBeTruthy()
  await page.setViewportSize({ width: 1200, height: 800 })
  await expect(book).toHaveCSS('column-count', '2')
  await expect.poll(async () => {
    const { x, width } = await placeBox(book, current)
    return x - width / 2
  }).toBeGreaterThan(0)
  const position = await placeBox(book, current)
  expect(position.x).toBeLessThan(position.width)
  await context.close()
})

test('puts the current Duo passage on the right after opening in landscape', async ({ browser }) => {
  const { context, page, book } = await openDuo(browser)
  await expect(book).toHaveCSS('column-count', 'auto')
  await openChapter(page)
  for (let i = 0; i < 5; i++) await tap(book)
  const savedProgress = () => page.evaluate(() => {
    const values = Object.values(localStorage).map(value => { try { return JSON.parse(value) } catch { return null } })
    return values.find(value => value?.progress?.startsWith('/body/'))?.progress
  })
  await expect.poll(savedProgress).toMatch(/\/p\[\d+\]\/text\(\)\[1\]\.\d+$/)
  const progress = await savedProgress()
  expect(Number(progress.match(/\/p\[(\d+)\]/)[1])).toBeGreaterThan(10)
  const passageX = path => placeBox(book, path)
  await page.setViewportSize({ width: 1200, height: 800 })
  await expect(book).toHaveCSS('column-count', '2')
  await expect.poll(async () => (await passageX(progress)).x).toBeLessThan(1112)
  const position = await passageX(progress)
  expect(position.x).toBeGreaterThan(position.width / 2)
  expect(position.x).toBeLessThan(position.width)
  // The spread is scaled to fit; tap measures its landscape box.
  await tap(book)
  await expect.poll(savedProgress).not.toBe(progress)
  await page.waitForTimeout(100)
  const turned = await passageX(await savedProgress())
  expect(turned.x).toBeGreaterThan(turned.width / 2)
  expect(turned.x).toBeLessThan(turned.width)
  const turnedProgress = await savedProgress()
  for (const [width, height] of [[800, 1200], [390, 844]]) {
    await page.setViewportSize({ width, height })
    await expect(book).toHaveCSS('column-count', 'auto')
    await expect.poll(async () => (await passageX(turnedProgress)).x).toBeGreaterThanOrEqual(0)
    await expect.poll(async () => (await passageX(turnedProgress)).x).toBeLessThan(width)
    expect(await savedProgress()).toBe(turnedProgress)
  }
  await context.close()
})

// The page on the left of a two-page spread, counted from 0.
const leftPage = book => book.evaluate(el => {
  const { width, columnGap } = getComputedStyle(el)
  return Math.round(el.scrollLeft / ((parseFloat(width) + parseFloat(columnGap)) / 2))
})

// The page being read opens on the right, so page 4 leaves the two pages between two whole spreads.
for (const [height, last] of [[618, 10], [687, 9]]) for (const [start, first] of [[3, 2], [4, 3]]) {
  test(`turns to the next two pages after a Duo is unfolded on page ${start} of ${last}`, async ({ browser }) => {
    const { context, page, book } = await openDuo(browser, undefined, { width: 390, height: 862 })
    await openChapter(page)
    for (let i = 1; i < start; i++) await tap(book)
    await resize(page, { width: 941, height })
    await expect.poll(() => leftPage(book)).toBe(first)
    await tap(book, true)
    const pages = Math.ceil((last + 1 - first % 2) / 2) // the empty column before page 1 is only there from an even one
    const turn = async (key, left) => {
      await page.keyboard.press(key)
      await expect.poll(() => leftPage(book)).toBe(left)
      await expect(page.getByText(`${Math.floor(left / 2) + 1} / ${pages}`)).toBeVisible()
    }
    let left = first
    while (left + 2 <= last) await turn('ArrowRight', left += 2)
    await turn('ArrowRight', left)
    await expect.poll(async () => (await guestPlace(page)).percentage).toBe(1)
    while (left - 2 >= 0) await turn('ArrowLeft', left -= 2)
    await page.keyboard.press('ArrowLeft')
    await expect(book.getByRole('heading', { name: 'Chapter one' })).toHaveCount(0)
    await context.close()
  })
}

test('shows a bookmark on either page of an unfolded Duo', async ({ browser }) => {
  const { context, page, book } = await openDuo(browser)
  await openChapter(page)
  await settled(page) // a key pressed right away is lost
  for (let i = 1; i < 4; i++) await page.keyboard.press('ArrowRight')
  await resize(page, { width: 941, height: 600 })
  await expect.poll(() => leftPage(book)).toBe(3)
  await page.getByRole('button', { name: 'Add bookmark' }).click() // on page 4, on the right
  await openChapter(page)
  await settled(page) // a key pressed right away is lost
  await page.keyboard.press('ArrowRight')
  await expect.poll(() => leftPage(book)).toBe(2)
  await expect(page.getByRole('button', { name: 'Add bookmark' })).toBeVisible()
  await page.keyboard.press('ArrowRight')
  await expect.poll(() => leftPage(book)).toBe(4)
  await page.getByRole('button', { name: 'Remove bookmark' }).click()
  await expect(page.getByRole('button', { name: 'Add bookmark' })).toBeVisible()
  await context.close()
})

test('turns two pages from an unfolded Duo while a selection is held at the end', async ({ browser }) => {
  const { context, page, book } = await openDuo(browser, 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)')
  await openChapter(page)
  for (let i = 1; i < 4; i++) await tap(book)
  await resize(page, { width: 941, height: 600 })
  await expect.poll(() => leftPage(book)).toBe(3)
  const { x, y, width, height } = await book.boundingBox()
  await page.mouse.move(x + width - 200, y + 100)
  await page.mouse.down()
  await page.mouse.move(x + width - 5, y + height - 10, { steps: 5 })
  await expect.poll(() => leftPage(book)).toBe(5)
  await page.mouse.up()
  await context.close()
})

test('shows two Duo pages when a book is opened unfolded', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1200, height: 800 }, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 27_3 like Mac OS X)', hasTouch: true })
  const book = await openReader(await context.newPage(), { query: '?duo', prefs: { spread: true } })
  await openChapter(book.page())
  await expect(book).toHaveCSS('column-count', '2')
  const box = await book.boundingBox()
  expect(box.width).toBeGreaterThan(800)
  await expect(book.locator('p').first()).toBeInViewport()
  const text = await book.locator('p').first().boundingBox()
  expect(text.x + text.width).toBeLessThanOrEqual(box.x + box.width)
  await context.close()
})

test('the page after a place that is only a percentage is past that percentage', async ({ page }) => {
  await openReader(page, { query: '?uneven' })
  await openChapter(page)
  for (const percentage of [.4, .5, .6, .7, .8]) {
    await reopenAt(page, { progress: 'audiobookshelf:1', percentage })
    const book = page.getByRole('article', { name: 'Book text' })
    await expect(book).toContainText('Words to read')
    await expect(page.getByText('Loading chapter…')).toHaveCount(0)
    await tap(book)
    await expect.poll(async () => (await guestPlace(page)).progress).not.toBe('audiobookshelf:1')
    expect((await guestPlace(page)).percentage).toBeGreaterThan(percentage)
  }
})

for (const [name, query] of [['text with a font size of 0', '?tiny-marks'], ['indented lines in the file', '?indented']]) for (const continuous of [false, true]) {
  test(`saves the first words on the page with ${name}, ${continuous ? 'scrolling' : 'by pages'}`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    const book = await openReader(page, { query, prefs: { continuous } })
    await openChapter(page)
    // A moment for anything that still moves the page after its chapter has loaded.
    await page.evaluate(async () => { for (let i = 0; i < 4; i++) await new Promise(requestAnimationFrame) })
    let progress = (await guestPlace(page))?.progress
    for (let i = 0; i < 6; i++) {
      await page.keyboard.press('ArrowRight')
      await expect.poll(async () => (await guestPlace(page))?.progress).not.toBe(progress)
      progress = (await guestPlace(page)).progress
      // The first letter on the page is at the saved place, or after the spaces there.
      expect(await book.evaluate((el, progress) => {
        const [, p, text, offset] = progress.match(/\/p\[(\d+)\]\/text\(\)\[(\d+)\]\.(\d+)$/) ?? []
        if (!p) return progress
        const saved = [...el.querySelectorAll('p')[p - 1].childNodes].filter(node => node.nodeType === Node.TEXT_NODE)[text - 1]
        const paged = el.classList.contains('paged'), box = el.getBoundingClientRect(), range = document.createRange()
        const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
        while (walker.nextNode()) for (const { index } of walker.currentNode.data.matchAll(/\S/g)) {
          range.setStart(walker.currentNode, index)
          range.setEnd(walker.currentNode, index + 1)
          const rect = range.getBoundingClientRect()
          if (!rect.width && !rect.height || (paged ? rect.left < box.left - 1 : rect.bottom <= box.top)) continue
          const right = walker.currentNode === saved && index === +offset + saved.data.slice(offset).search(/\S/)
          return right ? 'right' : `${progress} instead of ${index} in "${walker.currentNode.data.trim()}"`
        }
      }, progress)).toBe('right')
    }
  })
}

test('opens a place saved at a space the browser leaves out', async ({ page }) => {
  const book = await openReader(page, { query: '?indented' })
  await openChapter(page)
  await tap(book)
  const line = '/body/DocFragment[2]/body/p[10]/text()[1].'
  await reopenAt(page, { progress: line + 40, percentage: .3 }) // in the indent of the second line
  await expect(book.locator('p').nth(9)).toBeAttached()
  await expect.poll(async () => { const { x, width } = await placeBox(book, line + 48); return x >= 0 && x < width }).toBe(true)
})

// Unlike the spaces inside a text, those at its start and end have a box in WebKit.
for (const focus of [false, true]) test(`keeps the places around the spaces at the start and end of a text${focus ? ' with Focus Reading' : ''}`, async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const book = await openReader(page, { query: '?indented', prefs: { focus } })
  await openChapter(page)
  await tap(book)
  const body = '/body/DocFragment[2]/body', progress = async () => (await guestPlace(page))?.progress
  await reopenAt(page, { progress: body + '/p[13]/text()[1].1215', percentage: 0 }) // in the last spaces, which start at 1211
  await expect(book.getByRole('img', { name: 'Plate' })).toBeAttached()
  await expect(page.getByText('Loading chapter…')).toBeHidden()
  await page.keyboard.press('ArrowRight')
  await expect.poll(progress).toBe(body + '/div[1]/img[1]')
  await page.keyboard.press('ArrowRight')
  await expect.poll(progress).toBe(body + '/p[14]/text()[1].0')
  await page.keyboard.press('ArrowLeft')
  await expect.poll(progress).toBe(body + '/div[1]/img[1]')
})

test('opens a place saved inside hidden text at its percentage', async ({ page }) => {
  const book = await openReader(page, { query: '?hidden' })
  await openChapter(page)
  await tap(book)
  await reopenAt(page, { progress: '/body/DocFragment[2]/body/p[1]/text()[1].2', percentage: .75 })
  await expect(book.locator('h1')).toHaveCount(1)
  await expect.poll(() => book.evaluate(el => el.scrollLeft / (el.scrollWidth - el.clientWidth))).toBeGreaterThan(.3)
})

test('keeps the reader below the status bar only where the web view has one', async ({ page }) => {
  // iOS keeps the tab bar's portrait insets while the reader covers it.
  await openReader(page)
  await page.evaluate(() => document.documentElement.style.setProperty('--native-inset-top', '62px'))
  await expect(page.getByRole('dialog', { name: 'EPUB reader' })).toHaveCSS('padding-top', '0px')
  // Android reports its landscape status bar itself; the web view's safe area leaves it out.
  await page.evaluate(() => document.documentElement.style.setProperty('--android-top', '28px'))
  await expect(page.getByRole('dialog', { name: 'EPUB reader' })).toHaveCSS('padding-top', '28px')
})

test('keeps reader panels clear of a side status rail', async ({ page }) => {
  await page.setViewportSize({ width: 420, height: 800 })
  await openReader(page)
  await page.evaluate(() => {
    document.documentElement.classList.add('native-adaptive')
    document.documentElement.style.setProperty('--native-inset-right', '84px')
  })
  await page.getByRole('button', { name: 'Appearance' }).click()
  const box = await page.getByRole('dialog', { name: 'Appearance' }).boundingBox()
  expect(box.x + box.width).toBeLessThanOrEqual(420 - 84)
})

test('uses the full width of a closed Duo, and keeps the side free on its open screen', async ({ browser }) => {
  const { context, page } = await openDuo(browser)
  await page.evaluate(() => {
    document.documentElement.style.setProperty('--safe-right', '84px')
    document.documentElement.style.setProperty('--native-inset-right', '84px')
  })
  const dialog = page.getByRole('dialog', { name: 'EPUB reader' })
  // The native buttons are at the top. The text starts at the same place below them, whatever safe area iOS reports.
  const belowButtons = async () => {
    for (const top of ['0px', '84px']) {
      await page.evaluate(top => document.documentElement.style.setProperty('--safe-top', top), top)
      await expect(dialog).toHaveCSS('padding-top', '28px')
      await expect(dialog.locator('.reader-duo')).toHaveCSS('padding-top', '56px')
    }
  }
  await page.setViewportSize({ width: 951, height: 669 })
  await expect(dialog).toHaveCSS('padding-right', '84px')
  await belowButtons()
  // Turned to portrait: the web view's safe area is gone, the hidden tab bar still reports the old one.
  await page.evaluate(() => document.documentElement.style.setProperty('--safe-right', '0px'))
  await page.setViewportSize({ width: 669, height: 951 })
  await expect(dialog).toHaveCSS('padding-right', '0px')
  await belowButtons()
  await page.evaluate(() => document.documentElement.style.setProperty('--safe-right', '84px'))
  await page.setViewportSize({ width: 466, height: 678 })
  await expect(dialog).toHaveCSS('padding-right', '0px')
  await belowButtons()
  // Turned right, the camera is at the bottom: the text ends above it.
  await page.evaluate(() => document.documentElement.style.setProperty('--safe-bottom', '84px'))
  await page.setViewportSize({ width: 678, height: 466 })
  await expect(dialog).toHaveCSS('padding-bottom', '72px')
  await context.close()
})

test('keeps reader panels clear of the Android gesture bar', async ({ page }) => {
  await openReader(page)
  await page.evaluate(() => document.documentElement.style.setProperty('--android-bottom', '40px'))
  await page.getByRole('button', { name: 'Appearance' }).click()
  await expect(page.getByRole('dialog', { name: 'Appearance' })).toHaveCSS('padding-bottom', '40px')
})

test('keeps the page and the reader clear of the Android system bars in landscape', async ({ page }) => {
  await page.setViewportSize({ width: 640, height: 360 })
  await openReader(page)
  await page.evaluate(() => {
    document.documentElement.style.setProperty('--android-top', '28px')
    document.documentElement.style.setProperty('--android-left', '48px')
    document.documentElement.style.setProperty('--android-right', '32px')
  })
  await page.getByRole('button', { name: 'Appearance' }).click()
  for (const box of [page.locator('body'), page.getByRole('dialog', { name: 'EPUB reader' })]) {
    await expect(box).toHaveCSS('padding-top', '28px')
    await expect(box).toHaveCSS('padding-left', '48px')
    await expect(box).toHaveCSS('padding-right', '32px')
  }
  const sheet = await page.getByRole('dialog', { name: 'Appearance' }).boundingBox()
  expect(sheet.x).toBeGreaterThanOrEqual(48)
  expect(sheet.x + sheet.width).toBeLessThanOrEqual(640 - 32)
})

test('keeps the text and a save error clear of the top buttons at a large text size', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 640 })
  const book = await openReader(page)
  await page.evaluate(() => {
    document.documentElement.style.fontSize = '200%'
    const set = Storage.prototype.setItem
    Storage.prototype.setItem = function (key, value) {
      if (key.endsWith(':bookmarks')) throw Error('full')
      return set.call(this, key, value)
    }
  })
  const button = page.getByRole('button', { name: 'Add bookmark' })
  const bottom = async () => { const box = await button.boundingBox(); return box.y + box.height }
  expect((await book.boundingBox()).y).toBeGreaterThanOrEqual(await bottom())
  await button.click()
  expect((await page.getByRole('alert').boundingBox()).y).toBeGreaterThanOrEqual(await bottom())
  const menu = await page.getByRole('button', { name: 'Reading tools' }).boundingBox()
  expect(menu.x + menu.width).toBeLessThanOrEqual(360)
  await page.getByRole('button', { name: 'Reading tools' }).click()
  expect((await page.getByRole('group', { name: 'Reading tools' }).boundingBox()).x).toBeGreaterThanOrEqual(0)
})

test('keeps the reader icons still with reduced motion', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.addInitScript(() => {
    const fetch = window.fetch
    window.fetch = (url, options) => String(url).includes('127.0.0.1:9') ? new Promise(() => {}) : fetch(url, options) // the sync never ends
  })
  await openReader(page, { query: '?session' })
  await openChapter(page)
  const tools = page.getByRole('button', { name: 'Reading tools' })
  await tools.click()
  const sync = page.getByRole('button', { name: 'Sync now' })
  await sync.click()
  await expect(sync).toContainText('Syncing…')
  await expect(sync.locator('svg')).toHaveCSS('animation-name', 'none')
  await page.getByRole('button', { name: 'Close reading tools' }).click()
  await tools.click()
  await page.getByRole('button', { name: 'Links and footnotes' }).click()
  await expect(page.getByRole('button', { name: /preview/i }).first().locator('svg')).toHaveCSS('transition-duration', '0s')
})

test('keeps whole pages when the text box has a fractional width', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 600 })
  const book = await openReader(page)
  await openChapter(page)
  // Android screens are often a fractional number of CSS pixels wide.
  await book.evaluate(el => { el.parentElement.style.paddingRight = '20.4px' })
  await expect.poll(() => book.evaluate(el => getComputedStyle(el).width)).toMatch(/^349\.6/)
  await book.focus()
  for (let i = 0; i < 12; i++) await page.keyboard.press('ArrowRight')
  const { scrollLeft, width } = await book.evaluate(el => ({ scrollLeft: el.scrollLeft, width: parseFloat(getComputedStyle(el).width) }))
  expect(Math.abs(scrollLeft - Math.round(scrollLeft / width) * width)).toBeLessThan(1)
})

test('shows two pages only in a wide landscape Mac window when enabled', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1200, height: 800 }, userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X)' })
  const page = await context.newPage()
  const book = await openReader(page, { prefs: { spread: true } })
  await expect(book).toHaveCSS('column-count', '2')
  expect(await book.evaluate(el => el.clientWidth)).toBeGreaterThan(900)
  await openChapter(page)
  await expect(book.locator('p').first()).toBeVisible()
  const sides = await book.evaluate(el => {
    const box = el.getBoundingClientRect()
    return [...el.querySelectorAll('p')].flatMap(p => [...p.getClientRects()])
      .filter(r => r.right > box.left && r.left < box.right && r.bottom > box.top && r.top < box.bottom)
      .map(r => r.left < box.left + box.width / 2 ? 'left' : 'right')
  })
  expect(sides).toContain('left')
  expect(sides).toContain('right')
  await tap(book)
  const { width } = await book.boundingBox()
  await expect.poll(() => book.evaluate(el => el.scrollLeft)).toBeGreaterThan(width - 1)
  const clipped = await book.evaluate(el => {
    const box = el.getBoundingClientRect()
    return [...el.querySelectorAll('p')].flatMap(p => [...p.getClientRects()])
      .filter(r => r.right > box.left && r.left < box.right && r.bottom > box.top && r.top < box.bottom)
      .filter(r => r.left < box.left - 1 || r.right > box.right + 1)
      .map(r => ({ left: Math.round(r.left - box.left), right: Math.round(r.right - box.right) }))
  })
  expect(clipped).toEqual([])
  // A chapter with an odd number of columns still ends on a whole spread.
  let odd = 0
  for (let height = 800; height >= 560 && !odd; height -= 20) {
    await page.setViewportSize({ width: 1200, height })
    await page.waitForTimeout(150)
    const layout = await book.evaluate(el => {
      const size = el.clientWidth + (parseFloat(getComputedStyle(el).columnGap) || 0)
      const columns = Math.round((el.scrollWidth + size - el.clientWidth) * 2 / size) - (el.classList.contains('reader-odd') ? 1 : 0)
      return { odd: columns % 2, rest: (el.scrollWidth + size - el.clientWidth) % size, size }
    })
    if (layout.odd) expect(Math.min(layout.rest, layout.size - layout.rest), `height ${height}`).toBeLessThan(2)
    odd = layout.odd
  }
  expect(odd).toBe(1)
  await page.setViewportSize({ width: 800, height: 1200 })
  await expect(book).toHaveCSS('column-count', 'auto')
  expect(await book.evaluate(el => el.clientWidth)).toBeLessThan(700)
  await context.close()
})

test('hides the page-turn controls outside Android', async ({ page }) => {
  await openReader(page)
  const reader = page.getByRole('dialog')
  await reader.getByRole('button', { name: 'Appearance' }).click()
  await reader.getByRole('button', { name: /^More options/ }).click()
  await expect(reader.getByRole('switch', { name: 'Continuous scroll' })).toBeVisible()
  await expect(reader.getByText('Touch page turns')).toHaveCount(0)
})

test('keeps Android side-button setting and page turns', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'userAgent', { value: 'Mozilla/5.0 (Linux; Android 16)' })
    window.CrossPointReader = { configure: (...args) => (window.configured ??= []).push(args) }
  })
  const book = await openReader(page)
  const reader = page.getByRole('dialog')
  await reader.getByRole('button', { name: 'Appearance' }).click()
  await reader.getByRole('button', { name: /^More options/ }).click()
  await expect(reader.getByText('Side buttons')).toBeVisible()
  await reader.getByRole('switch', { name: 'Touch page turns' }).click()
  await reader.getByRole('button', { name: 'Close', exact: true }).click()
  // Opening and closing the panel keeps the reader's orientation lock and turns the side buttons off and on.
  const calls = await page.evaluate(() => window.configured)
  expect(calls.every(([open]) => open)).toBe(true)
  expect(calls.at(-1)[1]).toBe(true)
  expect(calls.some(([, keys]) => !keys)).toBe(true)
  await openChapter(page)
  await expect(book.locator('p').first()).toBeVisible()
  await tap(book)
  await expect(book).toHaveJSProperty('scrollLeft', 0)
  const before = await book.evaluate(el => el.scrollLeft)
  await expect(reader.getByRole('button', { name: 'Reading tools' })).toBeVisible()
  await page.evaluate(() => dispatchEvent(new CustomEvent('reader-key', { detail: 'up' })))
  await expect.poll(() => book.evaluate(el => el.scrollLeft)).toBeGreaterThan(before)
  // A side-button turn hides the controls like a tap does.
  await expect(reader.getByRole('button', { name: 'Reading tools' })).toHaveCount(0)
})

test('closes the open panel first, then the reader, with Android back', async ({ page }) => {
  await page.addInitScript(() => { window.CrossPointReader = { configure() {} } })
  await openReader(page)
  const reader = page.getByRole('dialog', { name: 'EPUB reader' })
  await reader.getByRole('button', { name: 'Appearance' }).click()
  await expect(reader.getByRole('dialog', { name: 'Appearance' })).toBeVisible()
  await page.evaluate(() => window.pressBack())
  await expect(reader.getByRole('dialog', { name: 'Appearance' })).toHaveCount(0)
  await expect(reader).toBeVisible()
  await page.evaluate(() => window.pressBack())
  await expect(reader).toHaveCount(0)
})

test('turns the page with a tap or swipe in the margin', async ({ page }) => {
  const book = await openReader(page, { prefs: { margin: 40 } })
  await openChapter(page)
  const offset = () => book.evaluate(el => el.scrollLeft)
  const { width, height } = page.viewportSize()
  await page.mouse.click(width - 10, height / 2)
  await expect.poll(offset).toBeGreaterThan(0)
  const next = await offset()
  await page.mouse.click(10, height / 2)
  await expect.poll(offset).toBe(0)
  await page.evaluate(([x, y]) => {
    const touch = (type, list, clientX) => document.elementFromPoint(x, y).dispatchEvent(Object.assign(new Event(type, { bubbles: true }), { [list]: [{ clientX, clientY: y }] }))
    touch('touchstart', 'touches', x)
    touch('touchend', 'changedTouches', x - 200)
  }, [width - 10, height / 2])
  await expect.poll(offset).toBe(next)
  // Beside the page in a wide window, but not beside its buttons.
  await page.setViewportSize({ width: 1200, height: 800 })
  await settled(page)
  const wide = await offset()
  await page.mouse.click(1190, 20)
  await page.evaluate(() => document.documentElement.style.setProperty('--android-top', '28px'))
  await settled(page)
  await page.mouse.click(1190, 80)
  await settled(page)
  expect(await offset()).toBe(wide)
  await page.mouse.click(1190, 400)
  await expect.poll(offset).toBeGreaterThan(wide)
  await page.mouse.click(10, 400)
  await expect.poll(offset).toBe(wide)
})

test('turns the page with a tap in the margin beside a clipping on the next page', async ({ page }) => {
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  const book = await openReader(page, { prefs: { margin: 40 } })
  await openChapter(page)
  await page.keyboard.press('ArrowRight')
  await settled(page)
  await book.evaluate(el => {
    const box = el.getBoundingClientRect()
    const text = [...el.querySelectorAll('p')].find(p => p.getBoundingClientRect().left >= box.left && p.getBoundingClientRect().top > box.top + 100).firstChild
    window.getSelection().setBaseAndExtent(text, 0, text, 14)
  })
  await page.getByRole('button', { name: 'Add clipping' }).click()
  await expect.poll(async () => (await drawnClippings(page, 'clippings')).length).toBe(1)
  const [, y] = await middle(book, 'clippings')
  const second = await book.evaluate(el => el.scrollLeft)
  await page.keyboard.press('ArrowLeft')
  await expect.poll(() => book.evaluate(el => el.scrollLeft)).toBe(0)
  await page.mouse.click(page.viewportSize().width - 20, y)
  await expect.poll(() => book.evaluate(el => el.scrollLeft)).toBe(second)
  expect(errors).toEqual([])
})

test('opens no clipping that is cut off at the edge of the page', async ({ page }) => {
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  const book = await openReader(page)
  await openChapter(page)
  await page.keyboard.press('ArrowRight')
  await settled(page)
  await book.evaluate(el => {
    const box = el.getBoundingClientRect()
    const text = [...el.querySelectorAll('p')].find(p => p.getBoundingClientRect().left >= box.left && p.getBoundingClientRect().top > box.top + 100).firstChild
    window.getSelection().setBaseAndExtent(text, 0, text, 14)
  })
  await page.getByRole('button', { name: 'Add clipping' }).click()
  await expect.poll(async () => (await drawnClippings(page, 'clippings')).length).toBe(1)
  const [, y] = await middle(book, 'clippings')
  const second = await book.evaluate(el => el.scrollLeft)
  await page.keyboard.press('ArrowLeft')
  await expect.poll(() => book.evaluate(el => el.scrollLeft)).toBe(0)
  await page.mouse.click(await book.evaluate(el => el.getBoundingClientRect().right), y)
  await expect.poll(() => book.evaluate(el => el.scrollLeft)).toBe(second)
  // With Continuous scroll, just below the text.
  await tap(book, true)
  await page.getByRole('button', { name: 'Appearance' }).click()
  await page.getByRole('button', { name: /^More options/ }).click()
  await page.getByRole('switch', { name: 'Continuous scroll' }).click()
  await page.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(book).toHaveClass(/overflow-y-auto/)
  await expect(page.getByText('Loading chapter…')).toBeHidden()
  const [x] = await book.evaluate(el => {
    const line = [...CSS.highlights.get('clippings')][0].getBoundingClientRect(), box = el.getBoundingClientRect()
    el.scrollTop += line.top + line.height / 2 - box.bottom - 2
    return [line.left + 5]
  })
  await settled(page)
  await page.mouse.click(x, await book.evaluate(el => el.getBoundingClientRect().bottom) + 2)
  await settled(page)
  await expect(page.getByRole('button', { name: 'Remove clipping' })).toHaveCount(0)
  await expect(book).toBeVisible()
  expect(errors).toEqual([])
})

test('turns back with a tap on the very edge of the page beside a clipping on the last one', async ({ page }) => {
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  const book = await openReader(page)
  await openChapter(page)
  // The first line of a paragraph is justified, so it ends where the next page begins.
  const y = await book.evaluate(el => {
    const text = [...el.querySelectorAll('p')].find(p => p.textContent.startsWith('Words')).firstChild, line = document.createRange()
    line.selectNodeContents(text)
    window.getSelection().setBaseAndExtent(text, 0, text, text.length)
    const { top, height } = line.getClientRects()[0]
    return top + height / 2
  })
  await page.getByRole('button', { name: 'Add clipping' }).click()
  await expect.poll(async () => (await drawnClippings(page, 'clippings')).length).toBe(1)
  await page.keyboard.press('ArrowRight')
  await expect.poll(() => book.evaluate(el => el.scrollLeft)).toBeGreaterThan(0)
  await page.mouse.click(await book.evaluate(el => el.getBoundingClientRect().left), y)
  await expect.poll(() => book.evaluate(el => el.scrollLeft)).toBe(0)
  expect(errors).toEqual([])
})

test('selects to the end of the page when the mouse goes on beside a page in a wide window', async ({ page }) => {
  await page.setViewportSize({ width: 1200, height: 800 })
  const book = await openReader(page, { prefs: { spread: false } })
  await openChapter(page)
  await page.keyboard.press('ArrowRight')
  await settled(page)
  const { x, y, width, height } = await book.boundingBox(), offset = await book.evaluate(el => el.scrollLeft)
  await page.mouse.move(x + width / 2, y + height / 2)
  await page.mouse.down()
  await page.mouse.move(x + width - 20, y + height / 2, { steps: 5 })
  const start = await page.evaluate(() => [getSelection().anchorNode.data, getSelection().anchorOffset])
  await page.mouse.move(1150, y + height / 2, { steps: 5 })
  await page.waitForTimeout(100)
  // From where it began, forward.
  expect(await page.evaluate(() => {
    const { anchorNode, anchorOffset, focusNode, focusOffset } = getSelection(), drag = document.createRange()
    drag.setStart(anchorNode, anchorOffset)
    drag.setEnd(focusNode, focusOffset)
    return [anchorNode.data, anchorOffset, drag.collapsed]
  })).toEqual([...start, false])
  await page.mouse.up()
  expect(await book.evaluate(el => el.scrollLeft)).toBe(offset)
  // A click there turns the page only when nothing is selected.
  await page.mouse.click(1190, y + height / 2)
  await settled(page)
  expect(await book.evaluate(el => el.scrollLeft)).toBe(offset)
  await page.evaluate(() => getSelection().removeAllRanges())
  await settled(page)
  await page.mouse.click(1190, y + height / 2)
  await expect.poll(() => book.evaluate(el => el.scrollLeft)).toBeGreaterThan(offset)
})

test('turns pages on macOS by tap and swipe despite an old disabled-touch preference', async ({ page }) => {
  const book = await openReader(page, { prefs: { touch: false } })
  await openChapter(page)
  await expect(book.locator('p').first()).toBeVisible()
  await tap(book)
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

// Opens the last chapter in continuous scroll, with helpers in the page: touch(type, y), and pull(distance) past the end or start.
async function openPulled(page) {
  await page.addInitScript(() => {
    const native = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop')
    window.touch = (type, clientY) => document.querySelector('article').dispatchEvent(Object.assign(new Event(type, { bubbles: true }), { [type === 'touchstart' ? 'touches' : 'changedTouches']: [{ clientX: 200, clientY }] }))
    // Like iOS, the offset is out of range until the page is scrolled or the bounce ends.
    window.bounce = (distance, run) => {
      const el = document.querySelector('article'), offset = el.scrollTop + distance
      Object.defineProperty(el, 'scrollTop', { configurable: true, get: () => offset, set(value) { delete el.scrollTop; native.set.call(el, value) } })
      run()
      delete el.scrollTop
    }
    window.pull = distance => {
      const el = document.querySelector('article')
      el.scrollTop = distance > 0 ? el.scrollHeight : 0
      touch('touchstart', 400)
      bounce(distance, () => touch('touchend', 400 - distance))
    }
  })
  const book = await openReader(page, { prefs: { continuous: true } })
  await openChapter(page)
  await settled(page)
  return { book, heading: book.getByRole('heading', { name: 'Chapter one' }), cover: book.locator('img[src^="blob:"]').first() }
}
// A moment for anything that still moves the page after its chapter has loaded.
const settled = page => page.evaluate(async () => { for (let i = 0; i < 4; i++) await new Promise(requestAnimationFrame) })
const loaded = async (page, first) => {
  await expect(first).toBeInViewport()
  await expect(page.getByText('Loading chapter…')).toBeHidden()
  await settled(page)
}

test('opens the chapter past the end or start of a continuous scroll when the text is pulled and bounces', async ({ page }) => {
  const { book, heading, cover } = await openPulled(page)
  await page.evaluate(() => pull(-80))
  await loaded(page, cover)
  // Nothing comes before the first chapter.
  await page.evaluate(() => pull(-80))
  await page.waitForTimeout(300)
  await loaded(page, cover)
  await page.evaluate(() => pull(80))
  await loaded(page, heading)
  // A page turn into the chapter during the bounce stays in it.
  await page.evaluate(() => bounce(-80, () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }))))
  expect(await book.evaluate(el => el.scrollTop)).toBeGreaterThan(400)
  await expect(heading).toBeAttached()
})

test('scrolls to the very start and end of a chapter with a picture there', async ({ page }) => {
  const book = await openReader(page, { query: '?edges', prefs: { continuous: true } })
  const top = () => book.evaluate(el => Math.round(el.scrollTop))
  const heading = book.getByRole('heading', { name: 'Chapter one' })
  await openChapter(page)
  await settled(page)
  expect(await top()).toBe(0)
  const { progress } = await guestPlace(page)
  expect(progress).toContain('/h1')
  // Too short for the picture and the heading, then high enough again.
  await resize(page, { width: 844, height: 390 })
  expect(await top()).toBeGreaterThan(200)
  await expect(heading).toBeInViewport()
  await resize(page, { width: 390, height: 844 })
  expect(await top()).toBe(0)
  await reopenAt(page, {})
  await loaded(page, heading)
  expect(await top()).toBe(0)
  expect((await guestPlace(page)).progress).toBe(progress)
  await page.keyboard.press('ArrowLeft')
  await loaded(page, book.locator('img').last())
  expect(await book.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThan(1)
})

test('stays at a second line or picture that is on the first page of a continuous scroll', async ({ page }) => {
  const book = await openReader(page, { query: '?edges', prefs: { continuous: true } })
  const top = () => book.evaluate(el => Math.round(el.scrollTop))
  const scrollTo = async (target, above = 0) => {
    await target.evaluate((el, above) => { const view = el.closest('article'); view.scrollTop += el.getBoundingClientRect().top - view.getBoundingClientRect().top - above }, above)
    await page.waitForTimeout(300) // the place is saved once the scrolling pauses
  }
  const stays = async (target, name) => {
    await scrollTo(target)
    await expect.poll(async () => (await guestPlace(page))?.progress).toContain(name)
    const place = await guestPlace(page), at = await top()
    expect(at).toBeGreaterThan(200)
    await resize(page, { width: 390, height: 800 })
    expect(Math.abs(await top() - at)).toBeLessThan(2)
    await page.reload()
    await page.getByRole('button', { name: 'Read Book.epub' }).click()
    await loaded(page, target)
    expect(Math.abs(await top() - at)).toBeLessThan(2)
    expect((await guestPlace(page)).progress).toBe(place.progress)
    await resize(page, { width: 390, height: 844 })
  }
  await loaded(page, book.locator('img').first())
  await stays(book.locator('img').nth(1), 'img')
  await openChapter(page)
  await stays(book.getByText('Hello 🌊 world.'), '/p')
  // A picture that was scrolled away does not come back at another size. One that is partly on the page does.
  const heading = book.getByRole('heading', { name: 'Chapter one' })
  await scrollTo(heading)
  const at = await top()
  await resize(page, { width: 390, height: 800 })
  expect(Math.abs(await top() - at)).toBeLessThan(2)
  await scrollTo(heading, 100)
  await resize(page, { width: 390, height: 844 })
  expect(await top()).toBe(0)
})

test('keeps the space above a picture at the start of a chapter', async ({ page }) => {
  const book = await openReader(page, { query: '?edges', prefs: { continuous: true } })
  const top = () => book.evaluate(el => Math.round(el.scrollTop))
  await loaded(page, book.locator('img').first())
  expect(await top()).toBe(0)
  await resize(page, { width: 390, height: 700 })
  expect(await top()).toBe(0)
  // A small scroll and back saves the place at the picture.
  await book.evaluate(el => { el.scrollTop = 30 })
  await page.waitForTimeout(300)
  await book.evaluate(el => { el.scrollTop = 0 })
  await expect.poll(async () => (await guestPlace(page))?.progress).toContain('img')
  await reopenAt(page, {})
  await loaded(page, book.locator('img').first())
  expect(await top()).toBe(0)
})

test('places the page again when its width changes by part of a pixel', async ({ page }) => {
  const book = await openReader(page, { prefs: { continuous: true } })
  await openChapter(page)
  await settled(page)
  // The width at which the last word of every paragraph goes to another line.
  const width = await book.evaluate(el => {
    const height = width => { el.style.flex = 'none'; el.style.width = width + 'px'; return el.scrollHeight }
    let low = 250, high = 390
    const full = height(high)
    while (high - low > 0.02) { const mid = (low + high) / 2; if (height(mid) === full) high = mid; else low = mid }
    return high
  })
  const set = async width => {
    await book.evaluate((el, width) => { el.style.width = width + 'px' }, width)
    await settled(page)
    await settled(page)
  }
  await set(width)
  const line = book.locator('p').nth(40)
  const top = () => line.evaluate(el => el.getBoundingClientRect().top - el.closest('article').getBoundingClientRect().top)
  await line.evaluate(el => { const view = el.closest('article'); view.scrollTop += el.getBoundingClientRect().top - view.getBoundingClientRect().top })
  await page.waitForTimeout(300)
  const rounded = await book.evaluate(el => el.clientWidth), at = await top()
  await set(width - 0.05)
  expect(await book.evaluate(el => el.clientWidth)).toBe(rounded)
  expect(Math.abs(await top() - at)).toBeLessThan(2)
})

test('keeps the height of the page when it changes while a chapter loads', async ({ page }) => {
  const book = await openReader(page)
  await loaded(page, book.locator('img').first())
  await page.evaluate(() => Object.defineProperty(document.fonts, 'ready', { value: new Promise(done => { window.fontsReady = done }) }))
  await page.getByRole('button', { name: 'Reading tools' }).click()
  await page.getByRole('button', { name: 'Contents' }).click()
  await page.getByRole('button', { name: 'Chapter one' }).click()
  await expect(book.locator('p').nth(9)).toBeAttached()
  await resize(page, { width: 844, height: 390 })
  await page.evaluate(() => window.fontsReady())
  await expect(page.getByText('Loading chapter…')).toBeHidden()
  await settled(page)
  expect(await book.evaluate(el => parseFloat(el.style.getPropertyValue('--page-height')) - el.clientHeight)).toBe(0)
})

test('opens the next chapter where the browser scrolls further than its rounded heights', async ({ page }) => {
  const { heading, cover, book } = await openPulled(page)
  await page.evaluate(() => pull(-80))
  await loaded(page, cover)
  // Chromium does at some pixel ratios, such as a zoom of 110%.
  await book.evaluate(el => {
    const height = el.scrollHeight
    Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => height - 2 })
    el.scrollTop = height
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }))
    delete el.scrollHeight
  })
  await loaded(page, heading)
})

test('stops the movement of a flick when it opens the next chapter on an iPhone', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 27_3 like Mac OS X)', hasTouch: true })
  const page = await context.newPage()
  const { book, heading, cover } = await openPulled(page)
  await page.evaluate(() => pull(-80))
  await loaded(page, cover)
  await page.waitForTimeout(300)
  // iOS goes on moving a box that can scroll. Whether this one can, as the new text goes in.
  const scrolls = await book.evaluate(el => new Promise(resolve => {
    new MutationObserver((_, observer) => {
      if (!el.querySelector('h1')) return
      observer.disconnect()
      resolve(getComputedStyle(el).overflowY)
    }).observe(el, { childList: true, subtree: true })
    pull(80)
  }))
  expect(scrolls).toBe('hidden')
  await loaded(page, heading)
  await expect(book).toHaveCSS('overflow-y', 'auto')
  await context.close()
})

for (const [name, finish] of [['pull', () => pull(80)], ['key', () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }))]]) {
  test(`keeps a book finished with a ${name} right after scrolling to its end`, async ({ page }) => {
    const { book } = await openPulled(page)
    await book.evaluate(async el => {
      el.scrollTop = el.scrollHeight
      for (let i = 0; i < 2; i++) await new Promise(requestAnimationFrame)
    })
    await page.evaluate(finish)
    await page.waitForTimeout(400) // the scroll is saved after 200 ms
    const { progress, percentage } = await guestPlace(page)
    expect(percentage).toBe(1)
    expect(Number(progress.match(/\/p\[(\d+)\]/)[1])).toBeGreaterThan(30)
    // Reading on from an earlier place still counts.
    await book.evaluate(el => { el.scrollTop = 0 })
    await expect.poll(async () => (await guestPlace(page)).percentage).toBeLessThan(1)
  })
}

for (const lift of ['flick', 'tap']) test(`opens a chapter at its start when a ${lift} begins while it loads`, async ({ page }) => {
  const { book, heading } = await openPulled(page)
  const empty = await book.evaluate(el => new Promise(resolve => {
    let back = false
    new MutationObserver((_, observer) => {
      // Back in the cover, the other chapter is opened before it can be loaded ahead.
      if (!back && el.querySelector('img') && !el.querySelector('h1') && !document.body.textContent.includes('Loading chapter…')) { back = true; pull(80) }
      if (!back) return
      if (![...document.querySelectorAll('[role=status]')].some(status => status.textContent === 'Loading chapter…')) return
      observer.disconnect()
      touch('touchstart', 400)
      resolve(!el.childNodes.length)
    }).observe(document.body, { childList: true, subtree: true })
    pull(-80)
  }))
  expect(empty).toBe(true)
  await loaded(page, heading)
  await book.evaluate((el, lift) => {
    touch('touchend', lift === 'flick' ? 300 : 400)
    const { right, top } = el.getBoundingClientRect()
    if (lift === 'tap') el.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: right - 10, clientY: top + 300 }))
  }, lift)
  await page.waitForTimeout(300)
  await expect(heading).toBeInViewport()
  // A mouse click after it turns the page.
  await tap(book)
  await expect.poll(() => book.evaluate(el => el.scrollTop)).toBeGreaterThan(400)
})

test('shows the chapter and page line at the bottom while reader controls are visible', async ({ page }) => {
  const book = await openReader(page)
  const reader = page.getByRole('dialog')
  const progress = reader.getByText(/^\d+ \/ \d+ · \d+%$/)
  await expect(reader.getByText('Chapter 1', { exact: true })).toBeVisible()
  await expect(progress).toBeVisible()
  await tap(book, true)
  await expect(reader.getByRole('button', { name: 'Reading tools' })).toHaveCount(0)
  await expect(progress).toHaveCount(0)
  await expect(reader.getByText('Chapter 1', { exact: true })).toHaveCount(0)
  await tap(book, true)
  await expect(progress).toBeVisible()
  await expect(reader.getByText('Chapter 1', { exact: true })).toBeVisible()
})

test('names the contents entry of the page when a chapter file has several', async ({ page }) => {
  await openReader(page, { query: '?sections' })
  const reader = page.getByRole('dialog')
  for (const [name, other] of [['Chapter two', 'Chapter one'], ['Chapter one', 'Chapter two']]) {
    await reader.getByRole('button', { name: 'Reading tools' }).click()
    await reader.getByRole('button', { name: 'Contents' }).click()
    await reader.getByRole('button', { name, exact: true }).click()
    await expect(page.locator('.reader-status > span').first()).toHaveText(name)
    await reader.getByRole('button', { name: 'Reading tools' }).click()
    await reader.getByRole('button', { name: 'Contents' }).click()
    await expect(reader.getByRole('button', { name, exact: true })).toHaveAttribute('aria-current', 'true')
    await expect(reader.getByRole('button', { name: other, exact: true })).toHaveAttribute('aria-current', 'false')
    await reader.getByRole('button', { name: 'Close', exact: true }).click()
  }
})

const chapterTitle = page => page.locator('.reader-status > span').first()
async function openContents(page) {
  await page.getByRole('button', { name: 'Reading tools' }).click()
  await page.getByRole('button', { name: 'Contents' }).click()
}
async function goToPercentage(page, percentage) {
  await openContents(page)
  await page.getByRole('spinbutton', { name: 'Book percentage' }).fill(percentage)
  await page.getByRole('button', { name: 'Go to %' }).click()
}

for (const continuous of [false, true]) test(`names the chapter that goes on from the file before, not the one that comes later in the file${continuous ? ' with Continuous scroll' : ''}`, async ({ page }) => {
  const book = await openReader(page, { query: '?late-entries', prefs: { continuous } })
  const title = chapterTitle(page), heading = book.getByRole('heading', { name: 'Chapter two' })
  await goToPercentage(page, '55')
  await expect(heading).toBeAttached()
  await expect(heading).not.toBeInViewport()
  await expect(title).toHaveText('Chapter one')
  await openContents(page)
  await expect(page.getByRole('button', { name: 'Chapter one' })).toHaveAttribute('aria-current', 'true')
  await expect(page.getByRole('button', { name: 'Chapter two' })).toHaveAttribute('aria-current', 'false')
  await page.getByRole('button', { name: 'Close', exact: true }).click()
  // The name changes on the page with the heading, and back again.
  await book.focus()
  for (const [key, before, after] of [['PageDown', 'Chapter one', 'Chapter two'], ['PageUp', 'Chapter two', 'Chapter one']]) {
    await expect(async () => {
      await expect(title).toHaveText(before, { timeout: 100 })
      await book.press(key)
      await expect(title).toHaveText(after, { timeout: 500 })
    }).toPass()
    if (after === 'Chapter two') await expect(heading).toBeInViewport()
    else await expect(heading).not.toBeInViewport()
  }
})

test('names a chapter from the page with its heading when the text box has a fractional width', async ({ page }) => {
  const book = await openReader(page, { query: '?late-entries' })
  await book.evaluate(el => { el.parentElement.style.paddingRight = '20.2px' })
  await goToPercentage(page, '55')
  const title = chapterTitle(page), heading = book.getByRole('heading', { name: 'Chapter two' })
  await expect(heading).toBeAttached()
  await settled(page)
  // How many pages the heading is away.
  const away = () => heading.evaluate(el => {
    const box = el.closest('article')
    return Math.round((el.getBoundingClientRect().left - box.getBoundingClientRect().left) / parseFloat(getComputedStyle(box).width))
  })
  const pages = await away()
  expect(pages).toBeGreaterThan(0)
  for (let left = pages; left >= 0; left--) {
    await expect.poll(away).toBe(left)
    await expect(title).toHaveText(left ? 'Chapter one' : 'Chapter two')
    await book.press('PageDown')
  }
})

test('never shows the name of a chapter further on while a file loads', async ({ page }) => {
  await page.addInitScript(() => {
    const names = window.names = []
    new MutationObserver(() => {
      const name = document.querySelector('.reader-status > span')?.textContent
      if (name !== undefined && name !== names.at(-1)) names.push(name)
    }).observe(document, { childList: true, characterData: true, subtree: true })
  })
  const book = await openReader(page, { query: '?late-entries' })
  const names = () => page.evaluate(() => window.names)
  await expect.poll(names).toEqual(['', 'Chapter 1'])
  await goToPercentage(page, '55')
  await expect.poll(names).toEqual(['', 'Chapter 1', 'Chapter one'])
  await loaded(page, book)
  await book.press('PageDown') // saves the place
  await expect.poll(() => guestKey(page)).toBeTruthy()
  await page.reload()
  await page.getByRole('button', { name: 'Read Book.epub' }).click()
  await expect.poll(names).toEqual(['', 'Chapter one'])
})

test('names a chapter that cannot be shown', async ({ page }) => {
  await openReader(page, { query: '?broken' })
  await expect(page.getByRole('alert')).toBeVisible()
  await expect(chapterTitle(page)).toHaveText('Chapter 1')
})

test('names no contents entry before the first one', async ({ page }) => {
  const book = await openReader(page, { query: '?late-entries' })
  await goToPercentage(page, '5')
  await expect(book.getByRole('heading', { name: 'Chapter one' })).toBeAttached()
  await expect(book.getByRole('heading', { name: 'Chapter one' })).not.toBeInViewport()
  await expect(chapterTitle(page)).toHaveText('Chapter 2')
  await selectWords(book, 'Words to read')
  await page.getByRole('button', { name: 'Add clipping' }).click()
  await expect.poll(() => clippings(page)).toMatchObject([{ spine: 1, chapter: '' }])
  await openContents(page)
  for (const name of ['Chapter one', 'Chapter two', 'Chapter three']) await expect(page.getByRole('button', { name })).toHaveAttribute('aria-current', 'false')
})

for (const focus of [false, true]) test(`names a chapter on the picture before its heading${focus ? ' with Focus Reading' : ''}`, async ({ page }) => {
  const book = await openReader(page, { query: '?late-entries', prefs: { focus } })
  await openContents(page)
  await page.getByRole('button', { name: 'Chapter three' }).click()
  await loaded(page, book.getByRole('heading', { name: 'Chapter three' }))
  await book.press('PageUp')
  await expect(book.getByRole('img', { name: 'Plate' })).toBeInViewport()
  await expect(book.getByRole('heading', { name: 'Chapter three' })).not.toBeInViewport()
  await expect(chapterTitle(page)).toHaveText('Chapter three')
  await book.press('PageUp')
  await expect(chapterTitle(page)).toHaveText('Chapter two')
})

test('saves a clipping under the chapter it is in, not the one that starts below it', async ({ page }) => {
  const book = await openReader(page, { query: '?late-entries' })
  await openContents(page)
  await page.getByRole('button', { name: 'Chapter two' }).click()
  await expect(chapterTitle(page)).toHaveText('Chapter two')
  for (const [side, length] of [['previousElementSibling', 13], ['nextElementSibling', 5]]) {
    await book.locator('h2').evaluate((el, [side, length]) => {
      const node = el[side].firstChild
      window.getSelection().setBaseAndExtent(node, 0, node, length)
    }, [side, length])
    await page.getByRole('button', { name: 'Add clipping' }).click()
    await expect(page.getByRole('toolbar', { name: 'Clipping' })).toHaveCount(0)
  }
  expect(await clippings(page)).toMatchObject([{ text: 'Words to read', spine: 2, chapter: 'Chapter one' }, { text: 'Words', spine: 2, chapter: 'Chapter two' }])
})

for (const focus of [false, true]) test(`searches the book and goes to a result${focus ? ' with Focus Reading' : ''}`, async ({ page }) => {
  const book = await openReader(page, { query: '?duo', prefs: { focus } })
  const reader = page.getByRole('dialog', { name: 'EPUB reader' })
  await expect(book.locator('div').first()).toBeAttached()
  await expect(page.getByText('Loading chapter…')).toBeHidden()
  await page.keyboard.press('ControlOrMeta+f')
  const field = page.getByRole('searchbox', { name: 'Search this book' })
  await expect(field).toBeFocused()
  await field.fill('PASSAGE 4')
  await expect(page.getByText('11 results')).toBeVisible()
  await page.getByRole('button', { name: /^.*Passage 40\. Words to read.*Chapter one · \d+%$/ }).click()
  await expect(field).toBeHidden()
  const found = () => page.evaluate(() => {
    const [range] = CSS.highlights?.get('found') ?? []
    if (!range) return null
    const { left, right } = range.getBoundingClientRect(), box = document.querySelector('article').getBoundingClientRect()
    return [range.toString(), left >= box.left && right <= box.right]
  })
  await expect.poll(found).toEqual(['Passage 4', true])
  await expect.poll(async () => (await guestPlace(page))?.progress).toMatch(/\/p\[[34]\d\]\//)
  // The results are still there for the next one, and the mark goes with the page.
  await page.keyboard.press('ControlOrMeta+f')
  await expect(field).toHaveValue('PASSAGE 4')
  await expect(page.getByText('11 results')).toBeVisible()
  await reader.getByRole('button', { name: 'Close', exact: true }).click()
  await expect.poll(found).toEqual(['Passage 4', true])
  await tap(book)
  await expect.poll(found).toBeNull()
  // Nor does it come back with the page after that.
  await page.keyboard.press('ControlOrMeta+f')
  await page.keyboard.press('Escape')
  await page.waitForTimeout(200)
  expect(await found()).toBeNull()
})

const searchField = page => page.getByRole('searchbox', { name: 'Search this book' })
const foundWords = page => page.evaluate(() => [...CSS.highlights?.get('found') ?? []].map(String))
async function openSearch(page) {
  await page.getByRole('button', { name: 'Reading tools' }).click()
  await page.getByRole('button', { name: 'Search', exact: true }).click()
}

test('goes to a search result in another chapter and back, and opens the list there again', async ({ page }) => {
  const book = await openReader(page, { query: '?late-entries' })
  await goToPercentage(page, '5')
  await loaded(page, book)
  await openSearch(page)
  await expect(searchField(page)).toBeFocused()
  await searchField(page).fill('words')
  await expect(page.getByText('121 results')).toBeVisible()
  const result = page.getByRole('button', { name: /Chapter two · \d+%$/ }).nth(20)
  await result.click()
  await expect(chapterTitle(page)).toHaveText('Chapter two')
  await expect.poll(() => foundWords(page)).toEqual(['Words'])
  // From the menu, a phone's keyboard stays away from the results.
  await openSearch(page)
  await expect(result).toBeFocused()
  await expect(result).toBeInViewport()
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: 'Back to passage' }).click()
  await expect(chapterTitle(page)).toHaveText('Chapter 2')
  await expect.poll(() => foundWords(page)).toEqual([])
})

test('opens the search with the keyboard ready to type other words, but not over a name that is typed', async ({ page }) => {
  const book = await openReader(page)
  await openChapter(page)
  const selected = () => searchField(page).evaluate(el => [document.activeElement === el, el.value.slice(el.selectionStart, el.selectionEnd)])
  await page.keyboard.press('ControlOrMeta+f')
  await searchField(page).fill('words')
  await page.keyboard.press('Escape')
  await selectWords(book, 'Words to read')
  await expect(page.getByRole('toolbar', { name: 'Clipping' })).toBeVisible()
  await page.keyboard.press('ControlOrMeta+f')
  expect(await selected()).toEqual([true, 'words'])
  await expect(page.getByRole('toolbar', { name: 'Clipping' })).toHaveCount(0)
  await page.getByRole('button', { name: 'Close', exact: true }).focus()
  await page.keyboard.press('ControlOrMeta+f')
  expect(await selected()).toEqual([true, 'words'])
  await page.keyboard.press('Escape')

  await page.getByRole('button', { name: 'Add bookmark' }).click()
  await page.getByRole('button', { name: 'Reading tools' }).click()
  await page.getByRole('button', { name: 'Bookmarks' }).click()
  await page.getByRole('button', { name: /^Rename/ }).click()
  const name = page.getByRole('textbox')
  await name.fill('Half a na')
  await name.press('ControlOrMeta+f')
  await page.getByRole('button', { name: 'Save', exact: true }).press('ControlOrMeta+f')
  await expect(name).toHaveValue('Half a na')
})

test('keeps the mark of a search result when a setting builds the page again', async ({ page }) => {
  await openReader(page, { query: '?duo' })
  await openChapter(page)
  await openSearch(page)
  await searchField(page).fill('passage 40')
  await page.getByRole('button', { name: /Passage 40\. Words/ }).click()
  await expect.poll(() => foundWords(page)).toEqual(['Passage 40'])
  await page.getByRole('button', { name: 'Appearance' }).click()
  await page.getByRole('button', { name: 'More options' }).click()
  await page.getByRole('switch', { name: 'Focus Reading' }).click()
  await expect(page.locator('.word-start').first()).toBeAttached()
  await page.keyboard.press('Escape')
  await expect.poll(() => foundWords(page)).toEqual(['Passage 40'])
})

test('marks a search result in a drawing, beside a clipping there', async ({ page }) => {
  const book = await openReader(page, { query: '?drawing' })
  await expect(book.locator('svg').first()).toBeAttached()
  await selectWords(book, 'tide')
  await page.getByRole('button', { name: 'Add clipping' }).click()
  await expect(book.locator('.reader-mark')).toHaveCount(1)
  await openSearch(page)
  await searchField(page).fill('arbo')
  await page.getByRole('button', { name: /Harbor.* · \d+%$/ }).first().click()
  await expect(book.locator('.reader-found')).toHaveCount(1)
  const [words, mark] = await book.evaluate(el => ['svg text', '.reader-found'].map(part => {
    const { x, y, width, height } = el.querySelector(part).getBoundingClientRect()
    return [x, y, x + width, y + height]
  }))
  expect(mark[0]).toBeGreaterThan(words[0] + 5) // not the H
  expect(mark[2]).toBeLessThan(words[2] - 2)
  expect(mark[1]).toBeGreaterThan(words[1] - 2)
  expect(mark[3]).toBeLessThan(words[3] + 2)
  await expect(book.locator('.reader-mark')).toHaveCount(1)
  await tap(book)
  await expect(book.locator('.reader-found')).toHaveCount(0)
})

test('keeps the page size on Android while the keyboard is open for a search', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'userAgent', { value: 'Mozilla/5.0 (Linux; Android 16)' })
    window.CrossPointReader = { configure() {} }
  })
  const book = await openReader(page, { query: '?late-entries' })
  await goToPercentage(page, '5')
  await loaded(page, book)
  const height = await book.evaluate(el => el.clientHeight)
  await openSearch(page)
  await page.setViewportSize({ width: 390, height: 500 })
  await searchField(page).fill('words')
  await expect(page.getByText('121 results')).toBeVisible()
  expect(await book.evaluate(el => el.clientHeight)).toBe(height)
  await page.getByRole('button', { name: /Chapter two · \d+%$/ }).nth(8).click()
  await expect.poll(() => foundWords(page)).toEqual(['Words'])
  expect(await book.evaluate(el => el.clientHeight)).toBe(height)
  const saved = (await guestPlace(page)).progress
  await page.setViewportSize({ width: 390, height: 844 })
  await expect.poll(() => book.evaluate(el => el.style.minHeight)).toBe('')
  await page.waitForTimeout(300)
  expect((await guestPlace(page)).progress).toBe(saved)
  expect(saved.endsWith(await firstVisible(book))).toBe(true)
})

test('takes the mark of a search result away when the page changes its size right after a scroll', async ({ page }) => {
  const book = await openReader(page, { query: '?duo', prefs: { continuous: true } })
  await openChapter(page)
  await openSearch(page)
  await searchField(page).fill('passage 40')
  await page.getByRole('button', { name: /Passage 40\. Words/ }).click()
  await expect.poll(() => foundWords(page)).toEqual(['Passage 40'])
  await page.waitForTimeout(400)
  await book.evaluate(async el => {
    el.scrollBy(0, 400)
    for (let i = 0; i < 2; i++) await new Promise(requestAnimationFrame)
    el.closest('.reader-page-holder').style.maxWidth = '80%'
  })
  await expect.poll(() => foundWords(page)).toEqual([])
})

test('marks a search result in Continuous scroll until the text is scrolled', async ({ page }) => {
  const book = await openReader(page, { query: '?duo', prefs: { continuous: true } })
  await expect(book.locator('div').first()).toBeAttached()
  await expect(page.getByText('Loading chapter…')).toBeHidden()
  await page.keyboard.press('ControlOrMeta+f')
  await page.getByRole('searchbox', { name: 'Search this book' }).fill('passage 40')
  await page.getByRole('button', { name: /Passage 40\. Words/ }).click()
  const found = () => page.evaluate(() => [...CSS.highlights?.get('found') ?? []][0]?.toString())
  await expect.poll(found).toBe('Passage 40')
  await page.waitForTimeout(500)
  expect(await found()).toBe('Passage 40')
  await book.evaluate(el => el.scrollBy(0, 400))
  await expect.poll(found).toBeUndefined()
})

for (const focus of [false, true]) test(`opens a link to an empty anchor at the text or picture after it${focus ? ' with Focus Reading' : ''}`, async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const book = await openReader(page, { query: '?anchors', prefs: { focus } })
  for (const [link, target, place, title] of [
    ['To the heading', 'h2 >> nth=0', /h2\[1\]\/span\[1\]\/text\(\)\[1\]\.0$/, 'Chapter two'],
    ['To the empty paragraph', 'h2 >> nth=1', /h2\[2\]\/text\(\)\[1\]\.0$/, 'Chapter two'],
    ['To the picture', 'img', /img\[1\]$/, 'Chapter two'],
    ['To the hidden heading', 'blockquote', /p\[\d+\]\/text\(\)\[1\]\.\d+$/, 'Chapter two'],
    ['To the end', 'p:has-text("last paragraph")', /p\[\d+\]\/text\(\)\[1\]\.\d{4}$/, 'Chapter three'],
  ]) {
    await openChapter(page)
    await book.getByRole('link', { name: link }).click()
    await expect.poll(async () => (await guestPlace(page)).progress, link).toMatch(place)
    await expect(page.locator('.reader-status > span').first(), link).toHaveText(title)
    const x = await book.locator(target).evaluate(el => [...el.getClientRects()].at(-1).left - el.closest('article').getBoundingClientRect().left)
    expect(x, link).toBeGreaterThanOrEqual(-1)
    expect(x, link).toBeLessThan((await book.boundingBox()).width - 1)
  }
})

test('keeps the page size when a margin change is undone', async ({ page }) => {
  const book = await openReader(page)
  const size = () => book.evaluate(el => [el.clientWidth, el.clientHeight])
  const before = await size()
  await page.getByRole('button', { name: 'Appearance' }).click()
  await page.getByRole('button', { name: /^More options/ }).click()
  const margins = page.getByRole('combobox', { name: 'Margins' })
  await margins.selectOption('30')
  await expect.poll(size).not.toEqual(before)
  await margins.selectOption('20')
  await expect.poll(size).toEqual(before)
})

test('keeps reader tools reachable by keyboard and dismisses the open menu first', async ({ page }) => {
  const book = await openReader(page)
  const reader = page.getByRole('dialog', { name: 'EPUB reader' })
  await openChapter(page)
  await book.focus()
  await page.keyboard.press('ArrowRight')
  await expect(reader.getByRole('button', { name: 'Reading tools' })).toBeVisible()
  expect(await reader.getByRole('button', { name: 'Reading tools' }).evaluate(el => getComputedStyle(el.parentElement).backdropFilter)).toBe('none')
  await reader.getByRole('button', { name: 'Reading tools' }).click()
  await expect(reader.getByRole('button', { name: 'Close reading tools' })).toBeVisible()
  const offset = await book.evaluate(el => el.scrollLeft)
  await page.keyboard.press('ArrowRight')
  expect(await book.evaluate(el => el.scrollLeft)).toBe(offset)
  await reader.getByRole('group', { name: 'Reading tools' }).getByRole('button', { name: 'Contents' }).focus()
  await page.keyboard.press('Escape')
  await expect(reader).toBeVisible()
  await expect(reader.getByRole('button', { name: 'Close reading tools' })).toHaveCount(0)
  const tools = reader.getByRole('button', { name: 'Reading tools' })
  await expect(tools).toBeFocused()
  // A sheet opened from the menu also gives focus back to the tools button.
  await page.keyboard.press('Enter')
  await reader.getByRole('group', { name: 'Reading tools' }).getByRole('button', { name: 'Bookmarks' }).press('Enter')
  await page.keyboard.press('Escape')
  await expect(tools).toBeFocused()
})

test('opens a shared book of more than 100 MB', async ({ page }) => {
  const book = await openReader(page, { query: '?large' })
  await expect(book.locator('img').first()).toBeVisible()
})

test('renders EPUB SVG illustrations and right-to-left chapter direction', async ({ page }) => {
  const book = await openReader(page, { query: '?assets' })
  await expect(book.locator('[dir="rtl"]')).toHaveCount(2)
  await expect(book.getByRole('img', { name: 'Map' })).toHaveAttribute('src', /^blob:/)
})

test('shows every picture of a chapter with large ones, and names those it cannot show', async ({ page }) => {
  const book = await openReader(page, { query: '?photos' })
  await expect(book.getByText('After')).toBeAttached()
  const images = await book.locator('img').evaluateAll(images => images.map(img => ({ shown: img.naturalWidth || img.alt, src: img.src, width: img.style.width })))
  expect(images.map(img => img.shown)).toEqual([1200, 1200, 'Missing image', 'Harbor', '', 1200, 1200, 1200, 1200, 'Image too large'])
  expect(images[2].width).toBe('') // in a narrow box, WebKit leaves the text out
  expect(images[7].src).toBe(images[0].src) // loaded once
})

test('keeps the chapter and its pictures when the text size, margins or font change', async ({ page }) => {
  const book = await openReader(page, { query: '?photos' })
  await loaded(page, book.locator('img').first())
  const first = await book.locator('img').first().elementHandle()
  await page.getByRole('button', { name: 'Appearance' }).click()
  await page.getByRole('button', { name: /^Larger text/ }).click()
  await expect(book).toHaveCSS('font-size', '22px')
  await page.getByRole('radio', { name: 'Sans', exact: true }).click()
  await expect(book).toHaveCSS('font-family', /Noto Sans/)
  await page.getByRole('button', { name: /^More options/ }).click()
  await page.getByLabel('Margins').selectOption('40')
  await expect(book).toHaveCSS('width', '310px')
  await settled(page)
  expect(await first.evaluate(img => img.isConnected && img.complete)).toBe(true)
  // Focus Reading changes the text itself.
  await page.getByRole('switch', { name: 'Focus Reading' }).click()
  await expect(book.locator('.word-start').first()).toBeAttached()
})

test("replaces the publisher's indent as soon as another is chosen", async ({ page }) => {
  const book = await openReader(page, { query: '?typography' })
  const text = book.locator('p').nth(1)
  await expect(text).toHaveCSS('text-indent', '30px')
  await page.getByRole('button', { name: 'Appearance' }).click()
  await page.getByRole('button', { name: /^More options/ }).click()
  const indent = page.getByRole('combobox', { name: 'First-line indent' })
  await indent.selectOption('1')
  await expect(text).toHaveCSS('text-indent', '10px')
  await indent.selectOption('2')
  await expect(text).toHaveCSS('text-indent', '20px')
})

test('keeps saying why a chapter cannot be shown when the text size changes', async ({ page }) => {
  await openReader(page, { query: '?broken' })
  await expect(page.getByRole('alert')).toHaveText('Invalid or encrypted EPUB section.')
  await page.getByRole('button', { name: 'Appearance' }).click()
  await page.getByRole('button', { name: /^Larger text/ }).click()
  await settled(page)
  await expect(page.getByRole('alert')).toHaveText('Invalid or encrypted EPUB section.')
})

test('takes away the bar at selected text when the text size changes', async ({ page }) => {
  const book = await openReader(page)
  await openChapter(page)
  await selectWords(book, 'Words to read')
  await expect(page.getByRole('toolbar', { name: 'Clipping' })).toBeVisible()
  await page.getByRole('button', { name: 'Appearance' }).press('Enter')
  await page.getByRole('button', { name: /^Larger text/ }).press('Enter')
  await expect(page.getByRole('toolbar', { name: 'Clipping' })).toHaveCount(0)
})

test('shows two Duo pages without a blink when they are turned on', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 951, height: 669 }, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 27_3 like Mac OS X)', hasTouch: true })
  const page = await context.newPage()
  const book = await openReader(page, { query: '?duo', prefs: { spread: false } })
  await openChapter(page)
  await book.evaluate(el => {
    window.faded = 0
    new MutationObserver(() => { if (el.style.opacity === '0') window.faded++ }).observe(el, { attributeFilter: ['style'], attributes: true })
  })
  await page.getByRole('button', { name: 'Appearance' }).click()
  await page.getByRole('button', { name: /^More options/ }).click()
  await page.getByRole('switch', { name: 'Two pages in landscape' }).click()
  await expect(book).toHaveCSS('column-count', '2')
  await settled(page)
  expect(await page.evaluate(() => window.faded)).toBe(0)
  await context.close()
})

test('keeps the place when the font chosen in the Appearance sheet takes a while to load', async ({ page }) => {
  let arrive
  const waiting = new Promise(done => { arrive = done })
  await page.route(/open_dyslexic_regular/, async route => { await waiting; await route.continue() })
  const book = await openReader(page)
  await openChapter(page)
  for (let i = 0; i < 4; i++) await page.keyboard.press('ArrowRight')
  await settled(page)
  const place = await firstVisible(book), before = await guestPlace(page)
  await page.getByRole('button', { name: 'Appearance' }).click()
  await page.getByRole('radio', { name: 'Dyslexic' }).click()
  await settled(page)
  const width = await book.evaluate(el => el.scrollWidth)
  arrive()
  await expect.poll(() => book.evaluate(el => el.scrollWidth)).not.toBe(width)
  await expect.poll(async () => (await placeBox(book, place)).x).toBeLessThan(350)
  expect((await placeBox(book, place)).x).toBeGreaterThan(-1)
  expect(await guestPlace(page)).toEqual(before)
})

test('keeps the place at the end of a chapter when the fonts of a narrower family arrive one by one', async ({ page }) => {
  const arrive = {}, waiting = name => new Promise(done => { arrive[name] = done })
  const fonts = { regular: waiting('regular'), bold: waiting('bold') }
  await page.route(/noto_sans_(regular|bold)\./, async route => { await fonts[route.request().url().match(/(regular|bold)\./)[1]]; await route.continue() })
  const book = await openReader(page, { prefs: { family: 'OpenDyslexic' } })
  await openChapter(page)
  // The text shows in this font meanwhile, as a wide system font would.
  await page.addStyleTag({ content: '.reader-text[style*="Noto Sans"] { font-family: "Noto Sans", OpenDyslexic !important }' })
  await book.evaluate(el => { el.scrollLeft = el.scrollWidth })
  await settled(page)
  const before = await guestPlace(page), place = await firstVisible(book)
  await page.getByRole('button', { name: 'Appearance' }).click()
  await page.getByRole('radio', { name: 'Sans', exact: true }).click()
  // This places the page once more before the fonts are there.
  await page.getByRole('button', { name: /^More options/ }).click()
  await page.getByLabel('Margins').selectOption('30')
  await settled(page)
  const width = await book.evaluate(el => el.scrollWidth)
  arrive.regular()
  await expect.poll(() => book.evaluate(el => el.scrollWidth)).toBeLessThan(width)
  await settled(page)
  expect(await guestPlace(page)).toEqual(before)
  arrive.bold()
  await page.evaluate(() => document.fonts.ready)
  await settled(page)
  expect(await guestPlace(page)).toEqual(before)
  expect(await shows(book, place)).toBe(true)
})

test('keeps the place while the bold of a font just chosen is still loading', async ({ page }) => {
  const arrive = {}, waiting = name => new Promise(done => { arrive[name] = done })
  const fonts = { regular: waiting('regular'), bold: waiting('bold') }
  await page.route(/open_dyslexic_(regular|bold)\./, async route => { await fonts[route.request().url().match(/(regular|bold)\./)[1]]; await route.continue() })
  const book = await openReader(page)
  await openChapter(page)
  await book.evaluate(el => { el.scrollLeft = Math.round(el.scrollWidth / el.clientWidth * 0.7) * el.clientWidth })
  await settled(page)
  const place = await firstVisible(book)
  await page.getByRole('button', { name: 'Appearance' }).click()
  await page.getByRole('radio', { name: 'Dyslexic' }).click()
  await settled(page)
  const width = await book.evaluate(el => el.scrollWidth)
  arrive.regular()
  await expect.poll(() => book.evaluate(el => el.scrollWidth)).not.toBe(width)
  await settled(page)
  await expect.poll(() => shows(book, place)).toBe(true)
  expect(await page.evaluate(() => document.fonts.status)).toBe('loading')
  arrive.bold()
})

test('keeps the place when another font is chosen while the bold of the first is still loading', async ({ page }) => {
  const arrive = {}, waiting = name => new Promise(done => { arrive[name] = done })
  const fonts = { noto_sans: waiting('noto_sans'), open_dyslexic: waiting('open_dyslexic') }
  await page.route(/(noto_sans|open_dyslexic)_bold\./, async route => { await fonts[route.request().url().match(/noto_sans|open_dyslexic/)[0]]; await route.continue() })
  const book = await openReader(page)
  await openChapter(page)
  await page.addStyleTag({ content: '.reader-text p { font-weight: bold }' })
  await book.evaluate(el => { el.scrollLeft = Math.round(el.scrollWidth / el.clientWidth * 0.7) * el.clientWidth })
  await settled(page)
  const place = await firstVisible(book)
  await page.getByRole('button', { name: 'Appearance' }).click()
  await page.getByRole('radio', { name: 'Sans', exact: true }).click()
  await settled(page)
  await page.getByRole('radio', { name: 'Dyslexic' }).click()
  await settled(page)
  const width = await book.evaluate(el => el.scrollWidth)
  arrive.open_dyslexic()
  await expect.poll(() => book.evaluate(el => el.scrollWidth)).not.toBe(width)
  await settled(page)
  expect(await shows(book, place)).toBe(true)
  arrive.noto_sans()
})

test('keeps the text where it was scrolled to while a font just chosen loads', async ({ page }) => {
  let arrive
  const waiting = new Promise(done => { arrive = done })
  await page.route(/open_dyslexic_regular/, async route => { await waiting; await route.continue() })
  const book = await openScrolled(page)
  await page.getByRole('button', { name: 'Appearance' }).click()
  await page.getByRole('radio', { name: 'Dyslexic' }).click()
  await page.getByRole('button', { name: 'Close', exact: true }).click()
  await book.evaluate(el => { el.scrollTop = 1500 })
  await expect.poll(() => page.evaluate(() => savedPlace())).toMatch(/\/p\[\d\d\]/)
  const place = await page.evaluate(() => savedPlace()), height = await book.evaluate(el => el.scrollHeight)
  arrive()
  await expect.poll(() => book.evaluate(el => el.scrollHeight)).not.toBe(height)
  await expect.poll(async () => Math.abs((await placeBox(book, place)).top)).toBeLessThan(40)
  expect(await page.evaluate(() => savedPlace())).toBe(place)
})

test('stops loading pictures when the book is closed', async ({ page }) => {
  await page.addInitScript(() => {
    const { createObjectURL, revokeObjectURL } = URL
    window.pictures = { loaded: 0, released: 0 }
    URL.createObjectURL = blob => {
      window.pictures.loaded++
      document.querySelector('[aria-label="Close reader"]').click()
      return createObjectURL(blob)
    }
    URL.revokeObjectURL = url => { window.pictures.released++; revokeObjectURL(url) }
  })
  await openReader(page, { query: '?photos' })
  await expect.poll(() => page.evaluate(() => window.pictures)).toEqual({ loaded: 1, released: 1 })
})

// Counts the pictures the reader loads and releases.
const countPictures = page => page.addInitScript(() => {
  const { createObjectURL, revokeObjectURL } = URL
  window.pictures = { loaded: 0, released: 0 }
  URL.createObjectURL = blob => { window.pictures.loaded++; return createObjectURL(blob) }
  URL.revokeObjectURL = url => { window.pictures.released++; revokeObjectURL(url) }
})
const pictures = page => page.evaluate(() => window.pictures)

test('stops the movement of a second flick right after the first', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 27_3 like Mac OS X)', hasTouch: true })
  const page = await context.newPage()
  const { book, heading, cover } = await openPulled(page)
  await page.waitForTimeout(300)
  await page.evaluate(() => { window.frames = []; window.requestAnimationFrame = run => window.frames.push(run); pull(-80) })
  await expect(cover).toBeInViewport()
  await expect(page.getByText('Loading chapter…')).toBeHidden()
  await page.evaluate(() => { window.first = window.frames.splice(0); pull(80) })
  await expect(heading).toBeInViewport()
  await expect(page.getByText('Loading chapter…')).toBeHidden()
  const run = name => page.evaluate(name => {
    let frames = window[name].splice(0)
    for (let i = 0; i < 2; i++) { const before = window.frames.length; frames.forEach(run => run()); frames = window.frames.splice(before) }
  }, name)
  await run('first')
  await expect(book).toHaveCSS('overflow-y', 'hidden')
  await run('frames')
  await expect(book).toHaveCSS('overflow-y', 'auto')
  await context.close()
})

test('turns to the next and previous chapter without an empty page, and releases what it loaded ahead', async ({ page }) => {
  await countPictures(page)
  const book = await openReader(page, { query: '?illustration' })
  await loaded(page, book.locator('img').first())
  // A font is loaded when a chapter first shows it, which can take a frame.
  await page.evaluate(() => Promise.all(['', 'bold '].map(style => document.fonts.load(style + '1em "Noto Serif"'))))
  await page.waitForTimeout(500)
  // Frames without text while the key turns to the other chapter.
  const empty = key => book.evaluate(async (el, key) => {
    const first = el.firstElementChild
    let frames = 0
    window.dispatchEvent(new KeyboardEvent('keydown', { key }))
    for (let i = 0; i < 200 && (el.firstElementChild === first || i < 20); i++) {
      if (!el.childElementCount || document.body.textContent.includes('Loading chapter')) frames++
      await new Promise(requestAnimationFrame)
    }
    return frames
  }, key)
  expect(await empty('ArrowRight')).toBe(0)
  await expect(book.locator('h1')).toBeInViewport()
  await expect.poll(() => pictures(page)).toEqual({ loaded: 2, released: 1 })
  await page.waitForTimeout(300)
  expect(await empty('ArrowLeft')).toBe(0)
  await expect(book.locator('img')).toBeInViewport()
  await page.keyboard.press('Escape')
  await expect(book).toBeHidden()
  await expect.poll(() => pictures(page)).toEqual({ loaded: 2, released: 2 })
})

test('turns to a chapter that was loaded ahead without waiting for font styles it does not use', async ({ page }) => {
  await page.route(/noto_serif_(bold_)?italic\./, () => {}) // these never arrive
  const book = await openReader(page, { query: '?illustration' })
  await loaded(page, book.locator('img').first())
  await page.waitForTimeout(400)
  await page.keyboard.press('ArrowRight')
  await loaded(page, book.locator('h1'))
})

test('loads a chapter again when loading it ahead failed', async ({ page }) => {
  await page.addInitScript(() => {
    // Each chapter makes one of these for its styles. Only the second chapter's first try fails.
    const { createHTMLDocument } = DOMImplementation.prototype
    window.tries = 0
    DOMImplementation.prototype.createHTMLDocument = function (...args) {
      if (++window.tries === 2) throw Error('Not enough memory.')
      return createHTMLDocument.apply(this, args)
    }
  })
  const book = await openReader(page, { query: '?illustration' })
  await loaded(page, book.locator('img').first())
  await expect.poll(() => page.evaluate(() => window.tries)).toBe(2)
  await page.keyboard.press('ArrowRight')
  await loaded(page, book.locator('h1'))
  await expect(page.getByRole('alert')).toHaveCount(0)
})

test('can still be scrolled on an iPhone after a chapter failed to open', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 27_3 like Mac OS X)', hasTouch: true })
  const page = await context.newPage()
  const { book } = await openPulled(page)
  await page.evaluate(() => { Object.defineProperty(document.fonts, 'ready', { get: () => Promise.reject(Error('No fonts.')) }); pull(-80) })
  await expect(page.getByRole('alert')).toHaveText('No fonts.')
  await expect(book).toHaveCSS('overflow-y', 'auto')
  await context.close()
})

test('opens a chapter that was loaded ahead with the settings of now', async ({ page }) => {
  const book = await openReader(page, { query: '?typography' })
  await openChapter(page)
  await page.waitForTimeout(500)
  await page.getByRole('button', { name: 'Appearance' }).click()
  await page.getByRole('button', { name: /^More options/ }).click()
  await page.getByLabel('First-line indent').selectOption('4')
  await page.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(page.getByText('Loading chapter…')).toBeHidden()
  await page.keyboard.press('ArrowLeft')
  await expect(book.locator('p').nth(1)).toContainText('The light in the tower')
  expect(await book.locator('p').nth(1).evaluate(p => p.style.textIndent)).toBe('')
})

test('shows a clipping after turning to a chapter that was loaded ahead', async ({ page }) => {
  const book = await openReader(page, { query: '?illustration' })
  await openChapter(page)
  await selectWords(book, 'Words to read')
  await page.getByRole('button', { name: 'Add clipping' }).click()
  await expect.poll(() => drawnClippings(page, 'clippings')).toEqual(['Words to read'])
  for (const [key, shown] of [['ArrowLeft', []], ['ArrowRight', ['Words to read']]]) {
    await page.waitForTimeout(400)
    await page.keyboard.press(key)
    await expect.poll(() => drawnClippings(page, 'clippings')).toEqual(shown)
  }
})

test('loads many pictures only once their chapter is opened', async ({ page }) => {
  await countPictures(page)
  const book = await openReader(page, { query: '?photos' })
  await expect(book.getByText('After')).toBeAttached()
  const { loaded: all } = await pictures(page)
  await openChapter(page)
  await page.waitForTimeout(600)
  expect(await pictures(page)).toEqual({ loaded: all, released: all })
  await page.keyboard.press('ArrowLeft')
  await expect(book.getByText('After')).toBeAttached()
  expect((await pictures(page)).loaded).toBe(2 * all)
})

test('keeps only the next and the previous chapter loaded, also when one cannot be read', async ({ page }) => {
  await countPictures(page)
  const book = await openReader(page, { query: '?chapters' })
  const held = async () => { const { loaded, released } = await pictures(page); return loaded - released }
  const open = async (name, count) => {
    await page.getByRole('button', { name: 'Reading tools' }).click()
    await page.getByRole('button', { name: 'Contents' }).click()
    await page.getByRole('button', { name, exact: true }).click()
    await expect(name === 'Four' ? page.getByRole('alert') : book.getByRole('heading', { name })).toBeVisible()
    await page.waitForTimeout(400)
    expect(await held(), name).toBe(count)
  }
  await expect(book.getByRole('heading', { name: 'One' })).toBeVisible()
  await expect.poll(held).toBe(2)
  await open('Three', 2)
  await open('Four', 0)
  await expect(page.getByRole('alert')).toHaveText('Invalid or encrypted EPUB section.')
  await open('One', 2)
  await page.getByRole('button', { name: 'Close reader' }).click()
  await expect.poll(held).toBe(0)
})

test('opens a chapter that was loaded ahead with its own font, and its styles for the screen of now', async ({ page }) => {
  const book = await openReader(page, { query: '?chapters' })
  await loaded(page, book.locator('img'))
  await page.waitForTimeout(400)
  await page.setViewportSize({ width: 600, height: 844 })
  await page.getByRole('button', { name: 'Reading tools' }).click()
  await page.getByRole('button', { name: 'Contents' }).click()
  await page.getByRole('button', { name: 'Two', exact: true }).click()
  await expect(book.getByRole('heading', { name: 'Two' })).toBeVisible()
  await expect(book.locator('p')).toHaveCSS('font-style', 'italic')
  expect(await book.locator('h1').evaluate(h1 => [...document.fonts].some(font => h1.style.fontFamily.includes(font.family)))).toBe(true)
})

const countFonts = page => page.addInitScript(() => {
  const { FontFace } = window
  window.faces = 0
  window.FontFace = function (...args) { window.faces++; return new FontFace(...args) }
})

test('loads large fonts only once their chapter is opened', async ({ page }) => {
  await countFonts(page)
  await openReader(page, { query: '?fonts' })
  await expect.poll(() => page.evaluate(() => window.faces)).toBe(3)
  await page.waitForTimeout(300)
  expect(await page.evaluate(() => window.faces)).toBe(3)
  await openChapter(page)
  expect(await page.evaluate(() => window.faces)).toBe(4)
})

test('does not load a large font any more once the book is closed', async ({ page }) => {
  await countFonts(page)
  await openReader(page, { query: '?fonts' })
  await expect.poll(() => page.evaluate(() => window.faces)).toBe(3)
  await page.waitForTimeout(300)
  await page.getByRole('button', { name: 'Close reader' }).click()
  await page.waitForTimeout(300)
  expect(await page.evaluate(() => window.faces)).toBe(3)
})

test('takes away the bar at selected text when a chapter that was loaded ahead opens', async ({ page }) => {
  const book = await openReader(page, { query: '?chapters' })
  await loaded(page, book.locator('img'))
  await page.waitForTimeout(400)
  await selectWords(book, 'Words to read')
  await expect(page.getByRole('toolbar', { name: 'Clipping' })).toBeVisible()
  await page.getByRole('button', { name: 'Reading tools' }).press('Enter')
  await page.getByRole('button', { name: 'Contents' }).press('Enter')
  await page.getByRole('button', { name: 'Two', exact: true }).press('Enter')
  await expect(book.getByRole('heading', { name: 'Two' })).toBeVisible()
  await expect(page.getByRole('toolbar', { name: 'Clipping' })).toHaveCount(0)
})

test('shows a drawing in the page without running or loading anything from it', async ({ page }) => {
  const outside = []
  page.on('request', r => { if (r.url().includes('invalid.example/s')) outside.push(r.url()) })
  const book = await openReader(page, { query: '?drawing' })
  const look = name => book.getByRole('img', { name }).evaluate(svg => {
    const { width, height } = svg.getBoundingClientRect()
    return { fill: getComputedStyle(svg.querySelector('path')).fill, width, shape: width / height, line: svg.parentElement.getBoundingClientRect().width }
  })
  const chart = await look('Tide chart')
  expect(chart.fill).toBe('rgb(0, 128, 0)')
  expect(chart.shape).toBeCloseTo(2, 1)
  expect(chart.width).toBeCloseTo(chart.line, 0)
  await expect(book.locator('svg image').last()).toHaveAttribute('href', /^blob:/)
  const wide = await look('Wide')
  expect(wide.shape).toBeCloseTo(4, 1)
  expect(wide.width).toBeCloseTo(wide.line, 0)
  // Colored by the book's stylesheet, and only its height is given.
  expect(await look('Sea')).toMatchObject({ fill: 'rgb(0, 0, 255)', width: 60 })
  expect(await book.locator('svg rect').evaluate(wave => wave.getBBox().width)).toBe(50)
  // The book's own font.
  for (const text of await book.locator('svg text').all()) await expect(text).toHaveCSS('font-family', /^"?epub-\d+"?$/)
  await page.evaluate(() => { document.documentElement.dataset.theme = 'dark' })
  await expect(book.locator('svg').first()).toHaveCSS('background-color', 'rgb(255, 255, 255)')
  expect(await page.evaluate(() => window.leaked)).toBeUndefined()
  expect(outside).toEqual([])
  // Clipped words in a drawing are marked in it.
  await selectWords(book, 'tide')
  await page.getByRole('button', { name: 'Add clipping' }).click()
  await expect(book.locator('.reader-mark')).toHaveCount(1)
  const [words, mark] = await book.evaluate(el => ['svg tspan', '.reader-mark'].map(part => {
    const { x, y, width, height } = [...el.querySelectorAll(part)].at(-1).getBoundingClientRect()
    return [x, y, width, height]
  }))
  words.forEach((side, i) => expect(Math.abs(side - mark[i])).toBeLessThan(2))
  await page.mouse.click(mark[0] + mark[2] / 2, mark[1] + mark[3] / 2)
  await expect(page.getByRole('button', { name: 'Remove clipping' })).toBeVisible()
  await page.getByRole('button', { name: 'Close menu' }).click()
  // A passage from a drawing into the page covers its first drawn letter, also where WebKit places that wrong.
  expect(await book.evaluate(async el => {
    const { covers } = await import('/src/epub/clippings.js')
    const text = [...el.querySelectorAll('svg text')].at(-1), range = document.createRange()
    range.setStart(text.firstChild, text.firstChild.data.indexOf('High'))
    range.setEndAfter(el.querySelector('svg p'))
    const { x, y, height } = text.getBoundingClientRect()
    return covers(range, x + 3, y + height / 2)
  })).toBe(true)
  // Page text placed in a drawing can be clipped and opened again.
  await selectWords(book, 'Anchorage')
  await page.getByRole('button', { name: 'Add clipping' }).click()
  await book.locator('svg p').click()
  await expect(page.getByRole('button', { name: 'Remove clipping' })).toBeVisible()
  await page.getByRole('button', { name: 'Close menu' }).click()
  // A link in a drawing opens its page.
  await book.locator('svg a').click()
  await expect(book.getByRole('heading', { name: 'Chapter one' })).toBeVisible()
})

test('keeps table rows, headers and captions as a table', async ({ page }) => {
  const book = await openReader(page, { query: '?table' })
  await expect(book.locator('table > caption')).toHaveText('Tides')
  await expect(book.locator('table > thead > tr > th')).toHaveCount(2)
  await expect(book.getByRole('cell', { name: 'Monday' })).toBeVisible()
  const [day, time] = await book.locator('td').evaluateAll(cells => cells.map(c => c.getBoundingClientRect().top))
  expect(day).toBe(time)
})

test('uploads reading time when a signed-in reader closes', async ({ page }) => {
  await page.clock.install()
  await page.addInitScript(() => localStorage.setItem('crosspoint-sync-session', JSON.stringify({ server: 'http://127.0.0.1:9', username: 'reader', key: 'k' })))
  await page.addInitScript(() => {
    window.timeUploads = 0
    const fetch = window.fetch
    window.fetch = (url, options) => {
      if (String(url).endsWith('/api/v1/stats/sessions')) {
        window.timeUploads++
        const items = JSON.parse(options.body).items
        return Promise.resolve(new Response(JSON.stringify({ accepted_session_ids: items.map(item => item.session_id) }), { status: 200 }))
      }
      return fetch(url, options)
    }
  })
  await expect(await openReader(page, { query: '?session' })).toBeVisible()
  await page.clock.runFor(11000)
  await page.getByRole('button', { name: 'Close reader' }).click()
  await expect.poll(() => page.evaluate(() => window.timeUploads)).toBe(1)
})

test('reads a local EPUB, navigates, bookmarks and restores the same text after reflow', async ({ page }) => {
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  page.on('request', r => { if (r.url().includes('invalid.example')) errors.push('external EPUB request') })
  await page.goto('/tests/reader.html')
  const click = name => page.getByRole('button', { name, exact: true }).click()
  const box = page.getByRole('article')
  // A page turn hides the controls; a tap in the center shows them again.
  const next = () => tap(box), showControls = () => tap(box, true), place = () => guestPlace(page)
  await click('Read Book.epub')
  await page.evaluate(() => document.documentElement.style.setProperty('--android-bottom', '24px'))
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
  await page.getByRole('button', { name: /^More options/ }).click()
  await page.getByRole('switch', { name: 'Continuous scroll' }).click()
  await click('Close')
  await expect.poll(() => box.evaluate(el => el.scrollTop)).toBeGreaterThan(0)
  expect(await place()).toEqual(saved)
  // The saved passage sits at the top of the scrolled view.
  expect(Math.abs((await placeBox(box, saved.progress)).top)).toBeLessThan(40)
  expect(errors).toEqual([])
})

test('saves a continuous-scroll place once scrolling pauses', async ({ page }) => {
  const book = await openReader(page, { prefs: { continuous: true } })
  await openChapter(page)
  await expect(book).not.toHaveClass(/paged/)
  await page.evaluate(() => {
    window.saves = 0
    const set = Storage.prototype.setItem
    Storage.prototype.setItem = function (key, value) {
      if (key.startsWith('crosspoint-guest-reader:')) window.saves++
      return set.call(this, key, value)
    }
  })
  for (let i = 0; i < 20; i++) await book.evaluate(el => { el.scrollTop += 40 })
  await expect.poll(() => page.evaluate(() => window.saves)).toBeGreaterThan(0)
  await page.waitForTimeout(400)
  expect(await page.evaluate(() => window.saves)).toBeLessThan(3)
  // Closing before the scrolling pauses still saves the place.
  const saves = await page.evaluate(() => window.saves)
  await book.evaluate(el => {
    el.scrollTop += 400
    el.dispatchEvent(new Event('scroll'))
    document.querySelector('[aria-label="Close reader"]').click()
  })
  expect(await page.evaluate(() => window.saves)).toBeGreaterThan(saves)
})

// An imported font that arrives only when fontArrives() is called.
const importFont = (page, font) => page.addInitScript(font => {
  const arrived = new Promise(resolve => { window.fontArrives = resolve })
  window.importedFont = {
    list: [{ family: 'Imported', files: ['Regular.woff2', 'Bold.woff2'] }],
    read: async () => { await arrived; return (await fetch(`/node_modules/@fontsource/${font}/files/${font}-latin-400-normal.woff2`)).arrayBuffer() },
  }
}, font)

// Opens the chapter in continuous scroll, with helpers in the page:
// firstCharacter() is the first one in view, as the end of a place. savedPlace() is what is stored.
// holdScroll = true holds back scroll events, as a busy phone does.
async function openScrolled(page, { font, query = '?duo' } = {}) {
  await page.addInitScript(() => {
    document.addEventListener('scroll', e => { if (window.holdScroll) e.stopImmediatePropagation() }, true)
    window.frames = async count => { while (count--) await new Promise(requestAnimationFrame) }
    window.pause = time => new Promise(resolve => setTimeout(resolve, time))
    window.firstCharacter = () => {
      const el = document.querySelector('article'), { top } = el.getBoundingClientRect(), range = document.createRange()
      const index = [...el.querySelectorAll('p')].findIndex(p => p.getBoundingClientRect().bottom > top + 1), node = el.querySelectorAll('p')[index].firstChild
      for (let offset = 0; offset < node.length; offset++) {
        range.setStart(node, offset)
        range.setEnd(node, offset + 1)
        if (range.getBoundingClientRect().bottom > top) return `/p[${index + 1}]/text()[1].${offset}`
      }
    }
    window.savedPlace = () => JSON.parse(localStorage.getItem(Object.keys(localStorage).find(k => k.startsWith('crosspoint-guest-reader:') && k.split(':').length === 2))).progress.replace(/.*body/, '')
  })
  if (font) await importFont(page, font)
  const book = await openReader(page, { query, prefs: { continuous: true, ...font && { family: 'Imported' } } })
  await openChapter(page)
  await page.waitForTimeout(400) // no scroll of the opening is left
  return book
}
const paragraph = place => Number(place.match(/\/p\[(\d+)\]/)[1])

for (const [name, style, delay = 0] of [['folded', { width: '60%', height: '70%' }], ['folded slowly', { width: '60%', height: '70%' }, 300], ['made narrower', { width: '60%' }], ['made wider', { width: '100%' }]]) {
  test(`keeps the place scrolled to when the reader is ${name} before the scrolling pauses`, async ({ page }) => {
    const book = await openScrolled(page)
    if (name === 'made wider') await page.locator('.reader-page-holder').evaluate(el => { el.style.maxWidth = '60%' })
    await page.waitForTimeout(400)
    // In one go, or a slow machine would let the scrolling pause first.
    const [before, after] = await book.evaluate(async (el, { style, delay }) => {
      const draw = window.requestAnimationFrame.bind(window)
      // Three quarters down, a wider page is too short for the old offset, so the browser scrolls it too.
      for (const part of [.25, .5, .75]) { el.scrollTop = el.scrollHeight * part; await frames(1) }
      await frames(1)
      const before = firstCharacter()
      // A folding iPhone can hold back the next frame for longer than the pause.
      if (delay) window.requestAnimationFrame = callback => setTimeout(() => draw(callback), delay)
      Object.assign(el.parentElement.style, { maxWidth: style.width, maxHeight: style.height ?? '' })
      await pause(delay)
      window.requestAnimationFrame = draw
      await pause(delay)
      await frames(6)
      return [before, firstCharacter()]
    }, { style, delay })
    expect(paragraph(before)).toBeGreaterThan(10)
    expect(paragraph(after)).toBe(paragraph(before))
    // The same character, not only the same paragraph.
    await page.waitForTimeout(400)
    expect((await guestPlace(page)).progress).toContain(before)
    expect(Math.abs((await placeBox(book, before)).top)).toBeLessThan(2)
  })
}

test('saves the place scrolled to when the reader is closed right after a fold', async ({ page }) => {
  const book = await openScrolled(page)
  const place = await book.evaluate(async el => {
    el.scrollTop = el.scrollHeight / 2
    await frames(2)
    const place = firstCharacter()
    Object.assign(el.parentElement.style, { maxWidth: '60%', maxHeight: '70%' })
    el.getBoundingClientRect()
    document.querySelector('[aria-label="Close reader"]').click()
    return place
  })
  await expect(page.getByRole('dialog')).toHaveCount(0)
  expect((await guestPlace(page)).progress).toContain(place)
})

test('keeps the place scrolled to when the reader is folded while the text bounces at the end', async ({ page }) => {
  const book = await openScrolled(page)
  const [before, after] = await book.evaluate(async el => {
    el.scrollTop = el.scrollHeight / 2
    await frames(2)
    const before = firstCharacter()
    // Only iOS reports an offset past the end.
    Object.defineProperty(el, 'scrollTop', { configurable: true, get: () => el.scrollHeight - el.clientHeight + 80 })
    el.dispatchEvent(new Event('scroll'))
    delete el.scrollTop
    Object.assign(el.parentElement.style, { maxWidth: '60%', maxHeight: '70%' })
    await frames(6)
    return [before, firstCharacter()]
  })
  expect(paragraph(after)).toBe(paragraph(before))
  expect((await guestPlace(page)).progress).toContain(before)
})

test('saves the start of the chapter when a long bounce ends where the scrolling began', async ({ page }) => {
  const book = await openScrolled(page)
  const [start, before, after, saved] = await book.evaluate(async el => {
    el.scrollTop = 900
    await pause(300)
    el.scrollTop = 0
    await pause(300)
    const start = savedPlace()
    el.scrollTop = 900
    await frames(2)
    const before = firstCharacter()
    // Only iOS reports an offset before the start. The bounce lasts longer than the pause.
    Object.defineProperty(el, 'scrollTop', { configurable: true, get: () => -30 })
    el.dispatchEvent(new Event('scroll'))
    await pause(300)
    delete el.scrollTop
    el.scrollTop = 0
    await pause(400)
    return [start, before, firstCharacter(), savedPlace()]
  })
  expect(before).not.toBe(after)
  expect(saved).toBe(start)
})

test('saves the newest place when a scroll or page turn comes just before the scrolling pauses', async ({ page }) => {
  const book = await openScrolled(page)
  // The event of the last movement comes after the pause.
  for (const move of ['turn', 'scroll']) {
    const [before, after, saved] = await book.evaluate(async (el, move) => {
      el.scrollTop += 900
      await frames(2)
      const before = firstCharacter()
      window.holdScroll = true
      if (move === 'turn') window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }))
      else el.scrollTop += 600
      const after = firstCharacter()
      await pause(300)
      window.holdScroll = false
      el.dispatchEvent(new Event('scroll'))
      await pause(300)
      return [before, after, savedPlace()]
    }, move)
    expect(paragraph(after)).toBeGreaterThan(paragraph(before))
    expect(saved).toBe(after)
  }
})

for (const move of ['turn', 'scroll']) {
  test(`saves the newest place when the reader is closed right after a ${move}, before its scroll event`, async ({ page }) => {
    const book = await openScrolled(page)
    const [before, after] = await book.evaluate(async (el, move) => {
      el.scrollTop = 900
      await frames(2)
      const before = firstCharacter()
      if (move === 'turn') window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }))
      else el.scrollTop += 600
      const after = firstCharacter()
      document.querySelector('[aria-label="Close reader"]').click()
      return [before, after]
    }, move)
    expect(paragraph(after)).toBeGreaterThan(paragraph(before))
    await expect(page.getByRole('dialog')).toHaveCount(0)
    expect((await guestPlace(page)).progress).toContain(after)
  })
}

test('draws the name of an imported font in that font, also when the page shows another', async ({ page }) => {
  await importFont(page, 'geist-mono')
  await openReader(page)
  await page.evaluate(() => window.fontArrives())
  const [failed, drawn, replaced, fallback, left] = await page.evaluate(async () => {
    const { fontLabels } = await import('/src/epub/preferences.jsx')
    let labels
    const { read } = window.importedFont
    window.importedFont.read = () => Promise.reject(new Error('Not readable'))
    await fontLabels(['Imported'], next => { labels = next })
    const failed = labels.Imported
    window.importedFont.read = read
    await fontLabels(['Imported'], next => { labels = next })
    const drawn = labels.Imported
    // Another font saved under the same name.
    const { saveFont } = await import('/src/fonts/saved.js')
    await saveFont('Imported', [{ name: 'Regular.woff2', data: await (await fetch('/src/epub/fonts/open_dyslexic_regular.otf')).arrayBuffer() }], true)
    await fontLabels(['Imported'], next => { labels = next })
    const replaced = labels.Imported
    window.importedFont.list = []
    await fontLabels(['Imported'], next => { labels = next })
    return [failed, drawn, replaced, labels.Imported, [...document.fonts].some(face => face.family.includes('Label'))]
  })
  expect(drawn).toMatch(/^data:image/)
  expect(drawn).not.toBe(fallback)
  expect([drawn, fallback]).not.toContain(replaced)
  // Tried again after it could not be read.
  expect(failed).toBe(fallback)
  expect(left).toBe(false)
})

test('reads an imported font once for its name, and no more of them after the sheet is closed', async ({ page }) => {
  await importFont(page, 'geist-mono')
  await openReader(page)
  await page.evaluate(() => window.fontArrives())
  expect(await page.evaluate(async () => {
    const { fontLabels } = await import('/src/epub/preferences.jsx')
    const { saveFont } = await import('/src/fonts/saved.js')
    const { list: [{ files }], read } = window.importedFont
    window.importedFont.list = ['One', 'Two', '__proto__'].map(family => ({ family, files }))
    let reads = 0, shown = 0
    window.importedFont.read = () => { reads++; return read() }
    const steps = []
    await fontLabels(['One', 'Two', '__proto__'], () => { if (reads) shown++ }, () => !reads)
    steps.push(reads, shown)
    await fontLabels(['One', 'Two', '__proto__'], () => {})
    steps.push(reads)
    await saveFont('Another', [{ name: 'Another-Regular.ttf', data: new Uint8Array(1) }])
    let names
    await fontLabels(['One', 'Two', '__proto__'], labels => { names = Object.keys(labels) })
    return [...steps, reads, names.includes('__proto__')]
  })).toEqual([1, 0, 3, 3, true])
})

// A font to add, called "MineDyslexic" inside: the app has OpenDyslexic itself.
const ownFont = style => {
  const wide = text => text.replace(/./g, '\0$&') // as the names are written in the file
  const font = readFileSync(`src/epub/fonts/open_dyslexic_${style}.otf`, 'latin1').replaceAll(wide('OpenDys'), wide('MineDys'))
  return { name: `file_${style}.otf`, mimeType: 'font/otf', buffer: Buffer.from(font, 'latin1') }
}

test('adds a font from a file in the Appearance sheet and shows the book in it', async ({ page }) => {
  const book = await openReader(page)
  await page.getByRole('button', { name: 'Appearance' }).click()
  const picker = page.waitForEvent('filechooser')
  await page.getByRole('button', { name: 'Add your own font' }).click()
  await (await picker).setFiles(ownFont('regular'))
  await expect(book).toHaveCSS('font-family', /^"?MineDyslexic"?/)
  await expect(page.getByRole('radio').first()).toHaveText('MineDyslexic')
  await expect.poll(() => page.evaluate(() => [...document.fonts].some(f => /^"?MineDyslexic"?$/.test(f.family) && f.status === 'loaded'))).toBe(true)
})

test('opens the font row at the font in use, and shows the whole name of the one chosen next', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.addInitScript(() => {
    window.importedFont = { list: ['Imported one', 'Imported two', 'Imported three', 'Imported four'].map(family => ({ family, files: ['Regular.ttf'] })), read: () => new Promise(() => {}) }
  })
  await openReader(page, { prefs: { family: 'Inter Variable' } })
  await page.getByRole('button', { name: 'Appearance' }).click()
  const font = name => page.getByRole('radio', { name, exact: true })
  await expect(font('Inter')).toBeInViewport({ ratio: 1 })
  await expect(font('Imported one')).not.toBeInViewport()
  // Tapped where the row cuts it off.
  await font('Imported two').evaluate(el => {
    const row = el.parentElement.parentElement
    row.scrollLeft += el.getBoundingClientRect().left + el.offsetWidth / 2
  })
  await expect(font('Imported two')).not.toBeInViewport({ ratio: .9 })
  await font('Imported two').evaluate(el => el.click())
  await expect(font('Imported two')).toBeInViewport({ ratio: 1 })
})

test('keeps the book open when no font is picked after all', async ({ page }) => {
  await openReader(page)
  await page.getByRole('button', { name: 'Appearance' }).click()
  await page.getByLabel('Choose font files').evaluate(input => input.dispatchEvent(new Event('cancel', { bubbles: true }))) // as browsers do
  await expect(page.getByRole('dialog', { name: 'Appearance' })).toBeVisible()
  await expect(page.getByRole('article', { name: 'Book text' })).toBeVisible()
})

test('says in the Appearance sheet which file is not a font', async ({ page }) => {
  await openReader(page)
  await page.getByRole('button', { name: 'Appearance' }).click()
  const files = page.getByLabel('Choose font files'), alert = page.getByRole('dialog', { name: 'Appearance' }).getByRole('alert')
  await files.setInputFiles({ name: 'Broken.ttf', mimeType: 'font/ttf', buffer: Buffer.from('no font') })
  await expect(alert).toHaveText('Broken.ttf is not a font that a book can use.')
  await files.setInputFiles({ name: 'Notes.txt', mimeType: 'text/plain', buffer: Buffer.from('text') })
  await expect(alert).toHaveText('Choose .ttf or .otf files.')
  await page.getByRole('radio', { name: 'Sans', exact: true }).click()
  await expect(alert).toHaveCount(0)
  // It does not stay on the page either.
  await files.setInputFiles({ name: 'Broken.ttf', mimeType: 'font/ttf', buffer: Buffer.from('no font') })
  await expect(alert).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog', { name: 'Appearance' })).toHaveCount(0)
  await expect(page.getByRole('alert')).toHaveCount(0)
  await page.getByRole('button', { name: 'Appearance' }).click()
  await expect(page.getByRole('dialog', { name: 'Appearance' })).toBeVisible()
  await expect(alert).toHaveCount(0)
})

test('keeps your own font in the page while another file is refused', async ({ page }) => {
  await importFont(page, 'geist-mono')
  await openReader(page, { prefs: { family: 'Imported' } })
  await page.evaluate(() => window.fontArrives())
  const faces = () => page.evaluate(() => {
    const now = [...document.fonts].filter(face => /Imported/.test(face.family))
    window.first ??= now
    return [now.length, now.every(face => window.first.includes(face))]
  })
  await page.waitForFunction(() => [...document.fonts].filter(face => /Imported/.test(face.family)).length === 2)
  await faces()
  await page.getByRole('button', { name: 'Appearance' }).click()
  await page.getByLabel('Choose font files').setInputFiles({ name: 'Broken.ttf', mimeType: 'font/ttf', buffer: Buffer.from('no font') })
  await expect(page.getByRole('dialog', { name: 'Appearance' }).getByRole('alert')).toBeVisible()
  await page.evaluate(() => new Promise(done => setTimeout(done, 200)))
  expect(await faces()).toEqual([2, true])
})

test('keeps settings that change while a font is saved', async ({ page }) => {
  const book = await openReader(page)
  await page.evaluate(() => {
    const { invoke } = window.__TAURI_INTERNALS__
    window.__TAURI_INTERNALS__.invoke = async (cmd, ...rest) => {
      if (cmd === 'save_font_file') await new Promise((resolve, reject) => { window.finishSaving = resolve; window.failSaving = reject })
      return invoke(cmd, ...rest)
    }
  })
  await page.getByRole('button', { name: 'Appearance' }).click()
  await page.getByLabel('Choose font files').setInputFiles(ownFont('regular'))
  await page.waitForFunction(() => window.finishSaving)
  await expect(page.getByRole('button', { name: 'Add your own font' })).toBeDisabled()
  await page.getByRole('button', { name: /^Larger text/ }).click()
  await expect(book).toHaveCSS('font-size', '22px')
  await page.evaluate(() => window.finishSaving())
  await expect(book).toHaveCSS('font-family', /^"?MineDyslexic"?/)
  await expect(book).toHaveCSS('font-size', '22px')
  // Another font chosen meanwhile stays.
  await page.evaluate(() => { window.finishSaving = null })
  await page.getByLabel('Choose font files').setInputFiles(ownFont('bold'))
  await page.waitForFunction(() => window.finishSaving)
  await page.getByRole('radio', { name: 'Sans', exact: true }).click()
  // The sheet still knows it when it is opened again.
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog', { name: 'Appearance' })).toHaveCount(0)
  await page.getByRole('button', { name: 'Appearance' }).click()
  await expect(page.getByRole('button', { name: 'Add your own font' })).toBeDisabled()
  await expect(page.getByText('Adding your font')).toBeAttached()
  await page.evaluate(() => window.finishSaving())
  await expect(page.getByRole('button', { name: 'Add your own font' })).toBeEnabled()
  await expect(book).toHaveCSS('font-family', /^"?Noto Sans"?/)
  // With the sheet closed, the page tells what went wrong.
  await page.evaluate(() => { window.finishSaving = null })
  await page.getByLabel('Choose font files').setInputFiles(ownFont('bold'))
  await page.waitForFunction(() => window.finishSaving)
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog', { name: 'Appearance' })).toHaveCount(0)
  await page.evaluate(() => window.failSaving('Storage full'))
  await expect(page.getByRole('alert')).toHaveText('Storage full')
})

// One wider than the font shown first, and one narrower: then the chapter gets too short for the old offset.
for (const [font, part] of [['geist-mono', .5], ['caveat', 1]]) {
  test(`keeps the place when the imported font ${font} arrives ${part < 1 ? 'before the scrolling pauses' : 'near the end of a chapter'}`, async ({ page }) => {
    const book = await openScrolled(page, { font })
    const [before, after, saved, heights] = await book.evaluate(async (el, part) => {
      el.scrollTop = (el.scrollHeight - el.clientHeight) * part - 60
      if (part < 1) await frames(2)
      else await pause(500)
      const before = firstCharacter(), height = el.scrollHeight
      window.fontArrives()
      // The scrolling goes on until the font is there.
      for (let i = 0; part < 1 && el.scrollHeight === height && i < 100; i++) { el.scrollTop += i % 2 ? 1 : -1; await frames(1) }
      await pause(600)
      return [before, firstCharacter(), savedPlace(), [height, el.scrollHeight]]
    }, part)
    if (part < 1) expect(heights[1]).toBeGreaterThan(heights[0] * 1.1)
    else expect(heights[1]).toBeLessThan(heights[0] * .9)
    expect(saved).toBe(before)
    if (part < 1) expect(paragraph(after)).toBe(paragraph(before))
    else expect((await placeBox(book, before)).top).toBeGreaterThan(-2) // as far down as the text goes
  })
}

test('moves the marks of a clipping and a search result in a drawing with their words when an imported font arrives', async ({ page }) => {
  await importFont(page, 'geist-mono')
  const book = await openReader(page, { query: '?drawing', prefs: { family: 'Imported' } })
  await openSearch(page)
  await searchField(page).fill('harbor')
  await page.getByRole('button', { name: /Harbor.* · \d+%$/ }).click()
  await expect(book.locator('.reader-found')).toHaveCount(1)
  // The drawing's text names no font of its own.
  await book.evaluate(el => el.querySelectorAll('svg text').forEach(text => { text.style.fontFamily = 'inherit' }))
  await selectWords(book, 'Harbor')
  await page.getByRole('button', { name: 'Add clipping' }).click()
  await expect(book.locator('.reader-mark')).toHaveCount(1)
  const widths = () => book.evaluate(el => ['svg text', '.reader-mark', '.reader-found'].map(part => el.querySelector(part).getBoundingClientRect().width))
  const [before] = await widths()
  await page.evaluate(() => window.fontArrives())
  await expect.poll(async () => Math.abs((await widths())[0] - before)).toBeGreaterThan(4)
  const [words, clip, found] = await widths()
  expect(Math.abs(words - clip)).toBeLessThan(2)
  expect(Math.abs(words - found)).toBeLessThan(2)
})

test('saves and uploads the place scrolled to when the app is left before the scrolling pauses', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('crosspoint-sync-session', JSON.stringify({ server: 'http://127.0.0.1:9', username: 'reader', key: 'k' }))
    window.uploads = []
    window.fetch = async (url, { method, body } = {}) => {
      if (method !== 'PUT' || !url.endsWith('/progress')) return Response.json({ devices: [] })
      uploads.push(JSON.parse(body).progress)
      return Response.json({ document: JSON.parse(body).document, timestamp: Date.now() / 1000 })
    }
  })
  const book = await openScrolled(page, { query: '?session' })
  // Nothing else is left to upload.
  await expect.poll(() => page.evaluate(() => Object.values(localStorage).some(value => value.includes('"pending":true')))).toBe(false)
  const [place, uploaded] = await book.evaluate(async el => {
    el.scrollTop = el.scrollHeight / 2
    await frames(2)
    const place = firstCharacter()
    Object.defineProperty(document, 'hidden', { value: true })
    document.dispatchEvent(new Event('visibilitychange'))
    await pause(150) // iOS stops the timers soon after
    return [place, uploads.at(-1)]
  })
  expect(uploaded).toContain(place)
})

test('saves the place scrolled to when the page is reloaded before the scrolling pauses', async ({ page }) => {
  const book = await openScrolled(page)
  const loaded = page.waitForEvent('load')
  await book.evaluate(async el => {
    el.scrollTop = el.scrollHeight / 2
    await frames(2)
    sessionStorage.setItem('place', firstCharacter())
    location.reload()
  }).catch(() => {}) // the page can go before the answer
  await loaded
  expect((await guestPlace(page)).progress).toContain(await page.evaluate(() => sessionStorage.getItem('place')))
})

const storedBookmarks = page => page.evaluate(() => JSON.parse(localStorage.getItem(Object.keys(localStorage).find(k => k.endsWith(':bookmarks')))))

test('keeps a bookmark at the text scrolled to when the button was for the page before', async ({ page }) => {
  const book = await openScrolled(page)
  for (const top of [0, 1500]) {
    await book.evaluate(async (el, top) => { el.scrollTop = top; await pause(300) }, top)
    await page.getByRole('button', { name: 'Add bookmark' }).click()
  }
  for (const [from, name] of [[1500, 'Remove bookmark'], [700, 'Add bookmark']]) {
    await book.evaluate(async (el, { from, name }) => {
      el.scrollTop = from
      await pause(300)
      el.scrollTop = 0
      await frames(2)
      document.querySelector(`[aria-label="${name}"]`).click()
    }, { from, name })
    await expect(page.getByRole('button', { name: 'Remove bookmark' })).toBeVisible()
    const saved = await storedBookmarks(page)
    expect(saved).toHaveLength(2)
    expect(saved.filter(b => b.deleted)).toEqual([])
  }
})

for (const wait of [0, 300]) test(`adds a bookmark at the text scrolled to while it bounces at the end${wait ? ', after the pause' : ''}`, async ({ page }) => {
  const book = await openScrolled(page)
  await page.getByRole('button', { name: 'Add bookmark' }).click()
  const place = await book.evaluate(async (el, wait) => {
    el.scrollTop = el.scrollHeight / 2
    await frames(2)
    const place = firstCharacter()
    // Only iOS reports an offset past the end.
    Object.defineProperty(el, 'scrollTop', { configurable: true, get: () => el.scrollHeight - el.clientHeight + 80 })
    el.dispatchEvent(new Event('scroll'))
    await pause(wait)
    document.querySelector('[aria-label$=" bookmark"]').click()
    return place
  }, wait)
  await expect(page.getByRole('button', { name: 'Remove bookmark' })).toBeVisible()
  const saved = await storedBookmarks(page)
  expect(saved).toMatchObject([{ summary: expect.stringContaining('Chapter one') }, { xpath: expect.stringContaining(place) }])
  expect(saved[0].deleted).toBeUndefined()
})

test('adds a bookmark at the text on the screen while it scrolls, and keeps the one on the page before', async ({ page }) => {
  const book = await openScrolled(page)
  await page.getByRole('button', { name: 'Add bookmark' }).click()
  const place = await book.evaluate(async el => {
    el.scrollTop = el.scrollHeight / 2
    await frames(2)
    document.querySelector('[aria-label="Remove bookmark"]').click()
    return firstCharacter()
  })
  await expect(page.getByRole('button', { name: 'Remove bookmark' })).toBeVisible()
  const saved = await storedBookmarks(page)
  expect(saved).toMatchObject([{ summary: expect.stringContaining('Chapter one') }, { xpath: expect.stringContaining(place), summary: expect.stringMatching(/\w/) }])
  expect(saved[0].deleted).toBeUndefined()
})

test('keeps the place when the reader has another size for one frame', async ({ page }) => {
  const book = await openScrolled(page)
  await page.locator('.reader-page-holder').evaluate(el => { el.style.maxWidth = '60%' })
  await page.waitForTimeout(400)
  const [before, after] = await book.evaluate(async el => {
    // So far down that the wider page is too short for the offset.
    el.scrollTop = el.scrollHeight * .9
    await pause(400)
    const before = savedPlace(), { style } = el.parentElement
    await frames(1)
    style.maxWidth = '100%' // laid out in this frame; its scroll event comes in the next one
    await pause(0)
    style.maxWidth = '60%'
    await pause(600)
    return [before, savedPlace()]
  })
  expect(after).toBe(before)
  expect(Math.abs((await placeBox(book, before)).top)).toBeLessThan(2)
})

test('keeps the place scrolled to when the text size is changed before the scrolling pauses', async ({ page }) => {
  const book = await openScrolled(page)
  await page.getByRole('button', { name: 'Appearance' }).click()
  const before = await book.evaluate(async el => {
    el.scrollTop = el.scrollHeight / 2
    await frames(2)
    const before = firstCharacter(), size = document.querySelector('select[aria-label="Font size"]')
    size.value = '24'
    size.dispatchEvent(new Event('change', { bubbles: true }))
    return before
  })
  await expect(book).toHaveCSS('font-size', '24px')
  await expect(page.getByText('Loading chapter…')).toBeHidden()
  await expect.poll(async () => Math.abs((await placeBox(book, before)).top)).toBeLessThan(2)
  expect((await guestPlace(page)).progress).toContain(before)
})

for (const change of ['text size', 'font']) {
  test(`keeps the newest place when a new ${change} comes before the last scroll event`, async ({ page }) => {
    const book = await openScrolled(page, { font: 'geist-mono' })
    await page.getByRole('button', { name: 'Appearance' }).click()
    const [first, before] = await book.evaluate(async (el, change) => {
      el.scrollTop = 900
      await frames(2)
      const first = firstCharacter()
      window.holdScroll = true
      el.scrollTop += 600
      const before = firstCharacter(), height = el.scrollHeight
      if (change === 'font') {
        window.fontArrives()
        while (el.scrollHeight === height) await pause(0)
      } else {
        const size = document.querySelector('select[aria-label="Font size"]')
        size.value = '24'
        size.dispatchEvent(new Event('change', { bubbles: true }))
      }
      window.holdScroll = false
      return [first, before]
    }, change)
    expect(paragraph(before)).toBeGreaterThan(paragraph(first))
    await expect(page.getByText('Loading chapter…')).toBeHidden()
    await page.waitForTimeout(400)
    expect((await guestPlace(page)).progress).toContain(before)
    expect(Math.abs((await placeBox(book, before)).top)).toBeLessThan(2)
  })
}

test('keeps the place a link leads to when it is followed before the scrolling pauses', async ({ page }) => {
  const book = await openReader(page, { prefs: { continuous: true } })
  await openChapter(page)
  await book.evaluate(el => { el.scrollTop = 500 })
  await expect.poll(async () => (await guestPlace(page)).progress).toMatch(/\/p\[\d+\]/)
  await book.evaluate(async el => {
    el.scrollTop = 0 // from here, removing the chapter does not scroll
    for (let i = 0; i < 2; i++) await new Promise(requestAnimationFrame)
    el.querySelector('a').click()
  })
  await page.waitForTimeout(600)
  expect((await guestPlace(page)).progress).toContain('/DocFragment[1]/')
})

test('saves the first place of a book new to the library on opening', async ({ page }) => {
  await expect(await openReader(page, { query: '?session' })).toBeVisible()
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

test('makes all text bold, also what the publisher has in regular letters', async ({ page }) => {
  const book = await openReader(page, { query: '?typography', prefs: { publisher: 'All text' } })
  const regular = book.getByText('Home at last.')
  await expect(regular).toHaveCSS('font-weight', '400')
  await page.getByRole('button', { name: 'Appearance' }).click()
  await page.getByRole('button', { name: 'More options' }).click()
  await page.getByRole('switch', { name: 'Bold text' }).click()
  await expect(regular).toHaveCSS('font-weight', '700')
  await expect(book.locator('p').first()).toHaveCSS('font-weight', '700')
  await expect(book.locator('p').last()).toHaveCSS('font-weight', '700')
  expect(await book.getByText('Across the bay').evaluate(p => getComputedStyle(p, '::first-letter').fontWeight)).toBe('700')
})

test('leaves the letters of a drawing as they are in bold text', async ({ page }) => {
  const book = await openReader(page, { query: '?drawing', prefs: { bold: true } })
  const letters = () => book.evaluate(el => [
    ...[...el.querySelectorAll('svg :is(text, p)')].map(text => [text.textContent.trim().split(' ')[0], getComputedStyle(text).fontWeight]),
    ['first letter', getComputedStyle(el.querySelector('svg p'), '::first-letter').fontWeight],
  ])
  const weights = [['Harbor', '400'], ['Depth', '700'], ['High', '700'], ['Anchorage', '700'], ['first letter', '400']]
  await expect(book.getByText('Before')).toHaveCSS('font-weight', '700')
  expect(await letters()).toEqual(weights)
  await page.getByRole('button', { name: 'Appearance' }).click()
  await page.getByRole('button', { name: 'More options' }).click()
  await page.getByRole('switch', { name: 'Bold text' }).click()
  await expect(book.getByText('Before')).toHaveCSS('font-weight', '400')
  expect(await letters()).toEqual(weights)
})

for (const scheme of ['light', 'dark']) test(`reads on a paper of its own, with the sheets and menus in the app's ${scheme} colors`, async ({ page }) => {
  await page.emulateMedia({ colorScheme: scheme })
  const root = page.locator('html')
  const colors = locator => locator.evaluate(el => [getComputedStyle(el).backgroundColor, getComputedStyle(el).color])
  const luminance = color => color.match(/[\d.]+/g).slice(0, 3).map(v => v / 255).map(v => v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4)
    .reduce((sum, v, i) => sum + v * [.2126, .7152, .0722][i], 0)
  const contrast = (a, b) => { const [x, y] = [luminance(a), luminance(b)].sort((a, b) => b - a); return (x + .05) / (y + .05) }
  const book = await openReader(page)
  await page.evaluate(async () => (await import('/src/theme.js')).applyTheme('system')) // as App.jsx does
  const reader = page.getByRole('dialog', { name: 'EPUB reader' })
  const pageColors = async () => [(await colors(reader))[0], (await colors(book))[1]]
  const own = await pageColors()
  await page.getByRole('button', { name: 'Appearance' }).click()
  const sheet = page.getByRole('dialog', { name: 'Appearance' })
  const app = async () => [await colors(sheet), await colors(sheet.locator('div').first()), await colors(page.locator('.reader-glass').first()), await root.getAttribute('data-theme')]
  const before = await app()
  for (const name of ['White', 'Cream', 'Sand', 'Slate', 'Black']) {
    await sheet.getByRole('button', { name, exact: true }).click()
    const [paper, ink] = await pageColors()
    // The sample shows what the page gets.
    expect(await colors(sheet.getByRole('button', { name, exact: true }))).toEqual([paper, ink])
    expect(contrast(paper, ink)).toBeGreaterThan(7)
    // Small text, links and warnings.
    for (const text of await book.evaluate(el => ['stone-500', 'brand-700', 'red-700'].map(token => {
      const text = el.appendChild(document.createElement('i'))
      text.style.color = `var(--color-${token})`
      const { color } = getComputedStyle(text)
      text.remove()
      return color
    }))) expect(contrast(paper, text)).toBeGreaterThan(4.5)
    // Clippings, with the line under a note.
    const [marked, back, line, ...rooted] = await book.evaluate(el => {
      const text = el.appendChild(document.createElement('p')), { color, backgroundColor, textDecorationColor } = getComputedStyle(text, '::highlight(clipping-notes)')
      text.remove()
      const token = (el, name) => getComputedStyle(el).getPropertyValue(`--color-highlight${name}`)
      return [color, backgroundColor, textDecorationColor, ...[document.documentElement, el].map(el => token(el, '') + token(el, '-note'))]
    })
    expect(contrast(marked, back)).toBeGreaterThan(7)
    expect(contrast(line, back)).toBeGreaterThan(3)
    expect(rooted[0]).toBe(rooted[1])
    // The status bar and the space around the page.
    expect(await root.evaluate(el => el.style.background)).toBe(paper)
    // Around the keyboard, a sheet has its own color.
    expect(await root.evaluate(async el => {
      const { hidePage } = await import('/src/theme.js')
      hidePage(true)
      const { backgroundColor } = getComputedStyle(el)
      hidePage(false)
      return backgroundColor
    })).toBe(scheme === 'dark' ? 'rgb(0, 0, 0)' : 'rgb(246, 246, 248)')
    expect(await app()).toEqual(before)
  }
  // The native sheet's samples.
  const samples = await page.evaluate(async () => {
    const { preferenceRows, preferences } = await import('/src/epub/preferences.jsx')
    return preferenceRows(preferences(), []).find(row => row.id === 'paper').options.map(({ value, page, ink }) => [value, page, ink])
  })
  expect(samples[0]).toEqual(['Automatic', undefined, undefined])
  expect(samples[4]).toEqual(['Slate', '#2e3136', '#d9dadd'])
  // The next book opens on the same paper.
  await page.reload()
  await page.getByRole('button', { name: 'Read Book.epub' }).click()
  await expect(book).toHaveAttribute('data-paper', 'Black')
  await page.getByRole('button', { name: 'Appearance' }).click()
  await sheet.getByRole('button', { name: 'Automatic' }).click()
  await expect(book).not.toHaveAttribute('data-paper')
  expect(await pageColors()).toEqual(own)
  // A paper that cannot be saved changes nothing, not only the space around the text.
  await page.evaluate(() => { Storage.prototype.setItem = () => { throw new Error('Storage is full') } })
  await sheet.getByRole('button', { name: scheme === 'dark' ? 'White' : 'Black', exact: true }).click()
  expect(await pageColors()).toEqual(own)
})

test('opens a book on a paper chosen in another tab meanwhile', async ({ page }) => {
  await page.goto('/tests/reader.html')
  const read = page.getByRole('button', { name: 'Read Book.epub' })
  await read.waitFor()
  await page.evaluate(() => {
    const { invoke } = window.__TAURI_INTERNALS__
    window.__TAURI_INTERNALS__.invoke = async (cmd, ...rest) => {
      if (cmd === 'read_import') await new Promise(resolve => { window.opened = resolve })
      return invoke(cmd, ...rest)
    }
  })
  await read.click()
  await page.waitForFunction(() => window.opened)
  await page.evaluate(() => { localStorage.setItem('crosspoint-reading-preferences', '{"paper":"Slate"}'); window.opened() })
  await expect(page.getByLabel('Book text')).toHaveAttribute('data-paper', 'Slate')
  await expect(page.getByRole('dialog', { name: 'EPUB reader' })).toHaveCSS('background-color', 'rgb(46, 49, 54)')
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
  await expect(first).toHaveCSS('margin-top', '0px')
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
  // Publisher backgrounds cannot preserve text contrast in both themes.
  const daybreak = paragraphs.filter({ hasText: 'Daybreak' })
  expect(await daybreak.evaluate(p => getComputedStyle(p.parentElement).backgroundColor)).toBe('rgba(0, 0, 0, 0)')
  await expect(daybreak.locator('span', { hasText: 'near' })).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
  const inverse = daybreak.locator('span', { hasText: 'Dark words' })
  await expect(inverse).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
  await page.evaluate(() => document.documentElement.dataset.theme = 'dark')
  await expect(inverse).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
  await expect(list.locator('u')).toHaveCSS('text-decoration-line', 'underline')
  expect((await list.boundingBox()).x).toBeGreaterThanOrEqual((await first.boundingBox()).x)
  await expect(paragraphs.last()).toHaveCSS('text-indent', '0px')
  await expect(paragraphs.last().locator('span')).toHaveCSS('text-decoration-line', 'underline')
  await click('Add bookmark')
  await expect(page.getByRole('button', { name: 'Remove bookmark' })).toBeVisible()
  const xpath = await page.evaluate(() => JSON.parse(localStorage.getItem(Object.keys(localStorage).find(k => k.endsWith(':bookmarks'))))[0].xpath)
  expect(xpath).toBe('/body/DocFragment[1]/body/div[1]/p[1]/text()[1].0')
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
    return visiblePlace(view, { readable, illustrations: new Map(), count: 19 }, 0, [1]).progress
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
    const ends = Array.from({ length: 52 }, (_, i) => (i + 1) / 52)
    const saved = visiblePlace(view, chapter, 3, ends)
    view.scrollLeft = 0
    restore(view, chapter, 3, ends, saved)
    return view.scrollLeft
  })).toBe(700)
})

// The page can get taller without getting wider. The chapter then has fewer pages, and the browser moves the scroll position to the new end.
for (const [name, before, after] of [
  ['a foldable or tablet is turned upright', { width: 841, height: 701 }, { width: 701, height: 841 }],
  ['a split screen is closed', { width: 390, height: 500 }, { width: 390, height: 844 }],
]) test(`does not save another place when ${name}`, async ({ page }) => {
  await page.setViewportSize(before)
  const book = await openReader(page)
  await openChapter(page)
  await expect(book.locator('p')).toHaveCount(66)
  const last = () => book.evaluate(el => el.scrollLeft + el.clientWidth >= el.scrollWidth - 2)
  for (let i = 0; i < 40 && !await last(); i++) await tap(book)
  expect(await last()).toBe(true)
  const [width, offset] = await book.evaluate(el => [el.clientWidth, el.scrollLeft]), saved = await guestPlace(page)
  await page.setViewportSize(after)
  // The old scroll position is past the new end, so the browser had to move it.
  await expect.poll(() => book.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThan(offset - 1)
  await page.waitForTimeout(300)
  expect(await book.evaluate(el => el.clientWidth)).toBe(width)
  expect(await guestPlace(page)).toEqual(saved)
  const { x } = await placeBox(book, saved.progress)
  expect(x).toBeGreaterThanOrEqual(-1)
  expect(x).toBeLessThan(width)
  // A page turned only by scrolling, as a screen reader does, is still saved at the new height.
  await book.evaluate(el => { el.scrollLeft -= el.clientWidth })
  await expect.poll(async () => (await guestPlace(page)).percentage).toBeLessThan(saved.percentage)
})

test('keeps a full-page illustration with publisher margins in one column after rotation', async ({ page }) => {
  const view = await openReader(page, { query: '?illustration' })
  await expect(view.locator('img')).toBeVisible()
  await page.setViewportSize({ width: 844, height: 390 })
  await expect.poll(() => view.evaluate(el => el.querySelector('img').getClientRects().length)).toBe(1)
  await expect.poll(() => view.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0)
  await page.setViewportSize({ width: 390, height: 844 })
  await expect.poll(async () => (await view.locator('img').boundingBox()).height).toBeGreaterThan(400)
})

// Select words in the visible text, as a finger or mouse would.
const selectWords = (book, words) => book.evaluate((el, words) => {
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
  while (walker.nextNode()) {
    const at = walker.currentNode.data.indexOf(words)
    if (at < 0) continue
    window.getSelection().setBaseAndExtent(walker.currentNode, at, walker.currentNode, at + words.length)
    return
  }
}, words)
const clippings = async page => JSON.parse(await page.evaluate(key => localStorage.getItem(key + ':clippings'), await guestKey(page)) || '[]')
const drawnClippings = (page, name) => page.evaluate(name => [...(CSS.highlights?.get(name) ?? [])].map(String), name)
const middle = (book, name) => book.evaluate((_, name) => {
  const { x, y, width, height } = [...CSS.highlights.get(name)][0].getBoundingClientRect()
  return [x + width / 2, y + height / 2]
}, name)

test('saves a clipping, shows it again after reopening, adds a note and removes it', async ({ page }) => {
  const book = await openReader(page)
  await openChapter(page)
  await expect(book).toContainText('Words to read')
  await selectWords(book, 'Words to read')
  await page.getByRole('button', { name: 'Add clipping' }).click()
  await expect(page.getByRole('toolbar', { name: 'Clipping' })).toHaveCount(0)
  await expect.poll(() => drawnClippings(page, 'clippings')).toEqual(['Words to read'])
  expect(await clippings(page)).toMatchObject([{ text: 'Words to read', spine: 1, pages: 1, chapter: 'Chapter one', pending: true }])

  await page.reload()
  await page.getByRole('button', { name: 'Read Book.epub' }).click()
  await expect.poll(() => drawnClippings(page, 'clippings')).toEqual(['Words to read'])
  await page.mouse.click(...await middle(book, 'clippings'))
  await page.getByRole('button', { name: 'Add note' }).click()
  await page.getByRole('textbox', { name: 'Your note' }).fill('Remember this')
  await page.getByRole('button', { name: 'Save note' }).click()
  await expect.poll(() => drawnClippings(page, 'clipping-notes')).toEqual(['Words to read'])
  expect(await clippings(page)).toMatchObject([{ note: 'Remember this' }])
  const message = page.getByRole('status').filter({ hasText: 'Note saved.' })
  await expect(message).toHaveCount(1)
  await expect(book.locator('p:focus')).toContainText('Words to read')
  await selectWords(book, 'Here') // so that the next message is spoken, even if it is the same
  await expect(message).toHaveCount(0)
  await page.evaluate(() => window.getSelection().removeAllRanges())

  await page.mouse.click(...await middle(book, 'clipping-notes'))
  await page.getByRole('button', { name: 'Remove clipping' }).click()
  await expect.poll(() => drawnClippings(page, 'clipping-notes')).toEqual([])
  expect(await clippings(page)).toMatchObject([{ deleted: 1 }])
})

test('sends a clipping once the connection is back, and its note after the e-reader sent it again', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('crosspoint-sync-session', JSON.stringify({ server: 'http://127.0.0.1:9', username: 'reader', key: 'k' }))
    const fetch = window.fetch, server = window.clips = new Map()
    window.offline = true
    window.fetch = async (url, options = {}) => {
      if (!String(url).includes('/api/v1/clippings/')) return fetch(url, options)
      if (window.offline) throw TypeError('Failed to fetch')
      const answer = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
      const body = options.body && JSON.parse(options.body)
      if (options.method === 'PUT') {
        for (const item of body.items) server.set(item.id, { ...item, pending: undefined, revision: (server.get(item.id)?.revision ?? 0) + 1 })
        return answer({ accepted: body.items.length })
      }
      if (options.method === 'PATCH') {
        await window.hold
        const saved = server.get(new URL(url).pathname.split('/').pop())
        if (saved.revision !== body.revision) return answer({ message: 'Changed' }, 409)
        Object.assign(saved, { note: body.note, revision: saved.revision + 1 })
        return answer({ note: saved.note, revision: saved.revision })
      }
      return answer({ sync_version: 2, cursor: 1, more: false, items: [...server.values()] })
    }
  })
  const book = await openReader(page, { query: '?session' })
  await openChapter(page)
  await expect(book).toContainText('Words to read')
  await selectWords(book, 'Words to read')
  await page.getByRole('button', { name: 'Add clipping' }).click()
  await expect.poll(() => drawnClippings(page, 'clippings')).toEqual(['Words to read'])
  await page.evaluate(() => { window.offline = false; window.dispatchEvent(new Event('online')) })
  const sent = () => page.evaluate(() => [...window.clips.values()].map(({ text, note }) => [text, note]))
  await expect.poll(sent).toEqual([['Words to read', undefined]])
  const pending = () => page.evaluate(() => Object.keys(localStorage).filter(k => k.endsWith(':clippings')).flatMap(k => JSON.parse(localStorage.getItem(k))).filter(c => c.pending).length)
  await expect.poll(pending).toBe(0)

  await page.evaluate(() => window.clips.forEach(c => { c.revision++ }))
  await page.mouse.click(...await middle(book, 'clippings'))
  await page.getByRole('button', { name: 'Add note' }).click()
  await page.getByRole('textbox', { name: 'Your note' }).fill('Remember this')
  await page.getByRole('button', { name: 'Save note' }).click()
  await expect.poll(sent).toEqual([['Words to read', 'Remember this']])
  await expect(page.getByRole('textbox', { name: 'Your note' })).toHaveCount(0)

  // A note written elsewhere is shown before it can be replaced.
  await page.evaluate(() => window.clips.forEach(c => { c.revision++; c.note = 'From the reader' }))
  await page.mouse.click(...await middle(book, 'clipping-notes'))
  await page.getByRole('button', { name: 'Edit note' }).click()
  await page.getByRole('textbox', { name: 'Your note' }).fill('Mine')
  await page.getByRole('button', { name: 'Save note' }).click()
  await expect(page.getByText('Another device changed this note: “From the reader”. Save again to replace it.')).toBeVisible()
  await page.getByRole('button', { name: 'Save note' }).click()
  await expect.poll(sent).toEqual([['Words to read', 'Mine']])
  await expect(page.getByRole('textbox', { name: 'Your note' })).toHaveCount(0)

  // Also when a sync brought it while the note was open. The book page hears of it.
  await page.mouse.click(...await middle(book, 'clipping-notes'))
  await page.getByRole('button', { name: 'Edit note' }).click()
  const field = page.getByRole('textbox', { name: 'Your note' })
  await field.fill('Mine again')
  await page.evaluate(() => {
    window.addEventListener('crosspoint-clippings-saved', () => { window.heard = true }, { once: true })
    window.clips.forEach(c => { c.revision++; c.note = 'Newer' })
    window.dispatchEvent(new Event('online'))
  })
  await expect.poll(() => page.evaluate(() => window.heard)).toBe(true)
  await page.getByRole('button', { name: 'Save note' }).click()
  await expect(page.getByText('Another device changed this note: “Newer”. Save again to replace it.')).toBeVisible()
  expect(await sent()).toEqual([['Words to read', 'Newer']])

  // While it is being saved, the sheet stays and its text cannot change.
  await page.evaluate(() => { window.hold = new Promise(done => { window.answer = done }) })
  await page.getByRole('button', { name: 'Save note' }).click()
  await expect(field).toHaveJSProperty('readOnly', true)
  await page.keyboard.press('Escape')
  await page.waitForTimeout(100)
  await expect(field).toHaveValue('Mine again')
  await page.evaluate(() => window.answer())
  await expect.poll(sent).toEqual([['Words to read', 'Mine again']])
  await expect(field).toHaveCount(0)
})

test('keeps both notes when the answer to a save was lost and another device changed the note', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('crosspoint-sync-session', JSON.stringify({ server: 'http://127.0.0.1:9', username: 'reader', key: 'k' }))
    const fetch = window.fetch, server = window.clips = new Map()
    window.lost = true
    window.fetch = async (url, options = {}) => {
      if (!String(url).includes('/api/v1/clippings/')) return fetch(url, options)
      const answer = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
      const body = options.body && JSON.parse(options.body)
      if (options.method === 'PUT') {
        // Like the server: a note written with PATCH stays.
        for (const item of body.items) if (!server.has(item.id)) server.set(item.id, { ...item, pending: undefined, revision: 1 })
        if (window.lost) throw TypeError('Failed to fetch')
        return answer({ accepted: body.items.length })
      }
      if (options.method === 'PATCH') {
        const saved = server.get(new URL(url).pathname.split('/').pop())
        if (saved.revision !== body.revision) return answer({ message: 'Changed' }, 409)
        Object.assign(saved, { note: body.note, revision: saved.revision + 1 })
        const result = { note: saved.note, revision: saved.revision }
        // A sync brings a newer note before this answer arrives.
        if (window.newer) {
          Object.assign(saved, { note: window.newer, revision: saved.revision + 1 })
          window.dispatchEvent(new Event('online'))
          await new Promise(done => window.addEventListener('crosspoint-clippings-saved', done, { once: true }))
          window.offline = true
        }
        return answer(result)
      }
      if (window.offline) throw TypeError('Failed to fetch')
      return answer({ sync_version: 2, cursor: 1, more: false, items: [...server.values()] })
    }
  })
  const book = await openReader(page, { query: '?session' })
  await openChapter(page)
  await expect(book).toContainText('Words to read')
  await selectWords(book, 'Words to read')
  await page.getByRole('button', { name: 'Add note' }).click()
  const field = page.getByRole('textbox', { name: 'Your note' })
  await field.fill('Mine')
  await page.getByRole('button', { name: 'Save note' }).click()
  const notes = () => page.evaluate(() => [...window.clips.values()].map(c => c.note))
  await expect.poll(notes).toEqual(['Mine'])

  const local = () => page.evaluate(() => Object.keys(localStorage).filter(k => k.endsWith(':clippings')).flatMap(k => JSON.parse(localStorage.getItem(k))).map(c => [c.note, c.draft]))
  await page.evaluate(() => {
    window.clips.forEach(c => { c.revision++; c.note = 'Theirs' })
    window.lost = false
    window.dispatchEvent(new Event('online'))
  })
  await expect(page.getByText('Another device changed a note too.')).toBeVisible()
  expect(await local()).toEqual([['Theirs', 'Mine']])
  const edit = async () => {
    await page.mouse.click(...await middle(book, 'clipping-notes'))
    await page.getByRole('button', { name: 'Edit note' }).click()
  }
  await edit()
  await expect(page.getByText('Another device changed this note: “Theirs”. Save again to replace it.')).toBeVisible()
  await expect(field).toHaveValue('Mine')
  await page.getByRole('button', { name: 'Save note' }).click()
  await expect.poll(notes).toEqual(['Mine'])
  await expect(field).toHaveCount(0)
  await expect.poll(local).toEqual([['Mine', undefined]])
  await expect(page.getByText('Another device changed a note too.')).toHaveCount(0)

  // An answer that comes after a newer note does not replace it.
  await page.evaluate(() => { window.newer = 'Newest' })
  await edit()
  await field.fill('Older')
  await page.getByRole('button', { name: 'Save note' }).click()
  await expect(field).toHaveCount(0)
  expect(await local()).toEqual([['Newest', undefined]])

  // Closed without saving, the other device's note stays, also without a connection.
  await page.evaluate(() => {
    window.offline = false
    const key = Object.keys(localStorage).find(k => k.endsWith(':clippings'))
    localStorage.setItem(key, JSON.stringify(JSON.parse(localStorage.getItem(key)).map(c => ({ ...c, draft: 'Mine' }))))
    window.dispatchEvent(new Event('online'))
  })
  await expect(async () => {
    await edit()
    await expect(field).toHaveValue('Mine', { timeout: 500 })
  }).toPass()
  await page.evaluate(() => { window.offline = true })
  await page.getByRole('button', { name: 'Cancel' }).click()
  expect(await local()).toEqual([['Newest', undefined]])
  await edit()
  await expect(field).toHaveValue('Newest')
})

test('keeps the text of a note when its new clipping was deleted elsewhere', async ({ page }) => {
  const book = await openReader(page)
  await openChapter(page)
  await expect(book).toContainText('Words to read')
  await selectWords(book, 'Words to read')
  await page.getByRole('button', { name: 'Add note' }).click()
  await page.getByRole('textbox', { name: 'Your note' }).fill('Hi')
  await page.evaluate(key => localStorage.setItem(key + ':clippings', '[]'), await guestKey(page))
  await page.getByRole('button', { name: 'Save note' }).click()
  await expect(page.getByText('This clipping was deleted on another device.')).toBeVisible()
  await expect(page.getByRole('textbox', { name: 'Your note' })).toHaveValue('Hi')
  expect(await clippings(page)).toEqual([])
})

test('says it again when a second clipping is removed', async ({ page }) => {
  const book = await openReader(page)
  await openChapter(page)
  for (const words of ['Hello', 'Words to read']) {
    await expect(book).toContainText(words)
    await selectWords(book, words)
    await page.getByRole('button', { name: 'Add clipping' }).click()
  }
  const message = page.getByRole('status').filter({ hasText: 'Clipping removed.' })
  for (const left of [1, 0]) {
    await page.mouse.click(...await middle(book, 'clippings'))
    await expect(message).toHaveCount(0)
    await page.getByRole('button', { name: 'Remove clipping' }).click()
    await expect(message).toHaveCount(1)
    await expect.poll(async () => (await drawnClippings(page, 'clippings')).length).toBe(left)
  }
})

test('counts hidden text in the place of a clipping, as the e-reader does', async ({ page }) => {
  const places = []
  for (const query of ['', '?hidden']) {
    const book = await openReader(page, { query })
    await openChapter(page)
    await expect(book).toContainText('Hello')
    await selectWords(book, 'Hello')
    await page.getByRole('button', { name: 'Add clipping' }).click()
    await expect.poll(async () => (await clippings(page)).length).toBe(1)
    places.push((await clippings(page))[0].start_offset)
    await page.evaluate(() => localStorage.clear())
  }
  expect(places[1]).toBe(places[0] + 'Page 7'.length)
})

test('stays on the page when the keyboard makes the screen shorter for a note', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const book = await openReader(page)
  await openChapter(page)
  await expect(book).toContainText('Words to read')
  const place = async () => (await guestPlace(page))?.progress
  await expect(async () => {
    await page.keyboard.press('ArrowRight')
    expect(await place()).toMatch(/\/p\[\d\d\]/)
  }).toPass()
  const before = await place()
  const select = () => book.evaluate(el => {
    const p = [...el.querySelectorAll('p')].find(p => p.getBoundingClientRect().left >= 0 && p.getBoundingClientRect().top > 200)
    window.getSelection().setBaseAndExtent(p.firstChild, 0, p.firstChild, 5)
  })
  await select()
  await page.getByRole('button', { name: 'Add note' }).click()
  const height = await book.evaluate(el => el.clientHeight)
  await page.setViewportSize({ width: 390, height: 500 })
  await page.getByRole('textbox', { name: 'Your note' }).fill('Hi')
  expect(await book.evaluate(el => el.clientHeight)).toBe(height)
  await page.getByRole('button', { name: 'Save note' }).click()
  await page.setViewportSize({ width: 390, height: 844 })
  await expect.poll(() => book.evaluate(el => el.style.minHeight)).toBe('')
  await page.waitForTimeout(300)
  expect(await place()).toBe(before)
  expect(await book.evaluate(el => el.clientHeight)).toBe(height)

  // Also for a second note right after the first.
  await select()
  await page.getByRole('button', { name: 'Edit note' }).click()
  await page.getByRole('button', { name: 'Cancel' }).click()
  await select()
  await page.getByRole('button', { name: 'Edit note' }).click()
  await page.waitForTimeout(600)
  expect(await book.evaluate(el => el.style.minHeight)).toBe(height + 'px')
})

test('offers to remove a clipping when all or part of it is selected', async ({ page }) => {
  const book = await openReader(page)
  await openChapter(page)
  await expect(book).toContainText('Words to read')
  const remove = page.getByRole('button', { name: 'Remove clipping' }), save = page.getByRole('button', { name: 'Add clipping' })
  await selectWords(book, 'Words to read')
  await save.click()
  await expect.poll(() => drawnClippings(page, 'clippings')).toEqual(['Words to read'])
  await selectWords(book, 'Words to read. Here')
  await expect(save).toBeVisible()
  await selectWords(book, 'Words to read.')
  await expect(remove).toBeVisible()
  await expect(save).toHaveCount(0)
  await selectWords(book, 'to')
  await remove.click()
  await expect(page.getByRole('toolbar', { name: 'Clipping' })).toHaveCount(0)
  await expect.poll(() => drawnClippings(page, 'clippings')).toEqual([])
  expect(await clippings(page)).toMatchObject([{ deleted: 1 }])
})

test('opens the clipping inside a longer one', async ({ page }) => {
  const book = await openReader(page)
  await openChapter(page)
  await expect(book).toContainText('Words to read')
  const save = page.getByRole('button', { name: 'Add clipping' })
  await selectWords(book, 'to')
  await save.click()
  await expect.poll(() => drawnClippings(page, 'clippings')).toEqual(['to'])
  const inside = await middle(book, 'clippings')
  await selectWords(book, 'Words to read')
  await save.click()
  await expect.poll(async () => (await clippings(page)).length).toBe(2)
  // The longer one first, as when it is the older one.
  await page.evaluate(([key, clips]) => localStorage.setItem(key, JSON.stringify(clips)),
    [await guestKey(page) + ':clippings', (await clippings(page)).sort((a, b) => b.text.length - a.text.length)])
  await page.reload()
  await page.getByRole('button', { name: 'Read Book.epub' }).click()
  await expect.poll(async () => (await drawnClippings(page, 'clippings')).sort()).toEqual(['Words to read', 'to'])
  await page.mouse.click(...inside)
  await page.getByRole('button', { name: 'Remove clipping' }).click()
  await expect.poll(() => drawnClippings(page, 'clippings')).toEqual(['Words to read'])
  await selectWords(book, 'to')
  await page.getByRole('button', { name: 'Remove clipping' }).click()
  await expect.poll(() => drawnClippings(page, 'clippings')).toEqual([])
})

for (const query of ['', '?hidden-marks']) test('turns the page while a selection is held at its end, and clips across both' + query, async ({ page }) => {
  const book = await openReader(page, { query })
  await openChapter(page)
  await expect(book).toContainText('Words to read')
  await page.evaluate(() => document.fonts.ready)
  const { x, y, width, height } = await book.boundingBox()
  await page.mouse.move(x + 60, y + height - 100)
  await page.mouse.down()
  await page.mouse.move(x + width - 5, y + height - 10, { steps: 5 })
  await expect.poll(() => book.evaluate(el => el.scrollLeft)).toBe(width)
  await page.mouse.move(x + width / 2, y + 40, { steps: 5 })
  await page.mouse.up()
  await page.getByRole('button', { name: 'Add clipping' }).click()
  const [{ text }] = await clippings(page)
  const drawn = () => book.evaluate(el => {
    const { left, right } = el.getBoundingClientRect()
    const rects = [...[...CSS.highlights.get('clippings')][0].getClientRects()].filter(r => r.width)
    return [rects.some(r => r.right <= left), rects.some(r => r.left >= left && r.right <= right + 1)]
  })
  await expect.poll(drawn).toEqual([true, true])
  expect(text.length).toBeGreaterThan(60)
  // Another font size draws the same words elsewhere.
  await page.getByRole('button', { name: 'Appearance' }).click()
  for (const size of ['12', '40']) {
    await page.getByRole('combobox', { name: 'Font size' }).selectOption(size)
    await expect.poll(() => book.evaluate(el => getComputedStyle(el).fontSize)).toBe(size + 'px')
    await expect.poll(async () => (await drawnClippings(page, 'clippings')).map(t => t.replace(/\s|Page 7/g, ''))).toEqual([text.replace(/\s/g, '')])
  }
})

test('turns back while a selection is held at the start of the page, and clips across both', async ({ page }) => {
  const book = await openReader(page)
  await openChapter(page)
  await expect(book).toContainText('Words to read')
  await page.evaluate(() => document.fonts.ready)
  const { x, y, width, height } = await book.boundingBox()
  await tap(book)
  await expect.poll(() => book.evaluate(el => el.scrollLeft)).toBe(width)
  await page.mouse.move(x + width / 2, y + 100)
  await page.mouse.down()
  await page.mouse.move(x + 1, y + 5, { steps: 5 })
  await expect.poll(() => book.evaluate(el => el.scrollLeft)).toBe(0)
  await page.mouse.move(x + width / 2, y + height - 150, { steps: 5 })
  await page.mouse.up()
  await page.getByRole('button', { name: 'Add clipping' }).click()
  await expect.poll(() => clippings(page)).toHaveLength(1)
  await expect.poll(() => book.evaluate(el => {
    const { left, right } = el.getBoundingClientRect()
    const rects = [...[...CSS.highlights.get('clippings')][0].getClientRects()].filter(r => r.width)
    return [rects.some(r => r.left >= left && r.right <= right + 1), rects.some(r => r.left >= right - 1)]
  })).toEqual([true, true])
})

test('keeps a dragged selection on the page in an iPhone browser, and turns the page while it moves on', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 27_3 like Mac OS X)', hasTouch: true })
  const page = await context.newPage()
  const book = await openReader(page)
  await openChapter(page)
  await expect(book).toContainText('Words to read')
  await page.evaluate(() => document.fonts.ready)
  await book.dispatchEvent('pointerdown', { pointerType: 'touch' })
  await selectWords(book, 'Words')
  // As Safari does below the text: up to the end of the chapter.
  const drag = back => book.evaluate((el, back) => {
    const { anchorNode, anchorOffset } = window.getSelection(), last = [...el.querySelectorAll('p')].at(-1).firstChild
    window.getSelection().setBaseAndExtent(anchorNode, anchorOffset, last, last.length - back)
  }, back)
  const left = () => book.evaluate(el => el.scrollLeft)
  await page.waitForTimeout(100)
  await drag(0)
  await expect.poll(() => page.evaluate(() => window.getSelection().toString().length)).toBeLessThan(await book.evaluate(el => el.textContent.length / 2))
  await page.waitForTimeout(900)
  await drag(1)
  await page.waitForTimeout(100)
  expect(await left()).toBe(0)
  for (let i = 0; i < 12 && !await left(); i++) {
    await drag(i % 2)
    await page.waitForTimeout(100)
  }
  expect(await left()).toBe((await book.boundingBox()).width)
  await page.getByRole('button', { name: 'Add clipping' }).click()
  const [{ text }] = await clippings(page)
  expect(text).toMatch(/^Words to read/)
  await context.close()
})

test('saves a clipping before its note is written', async ({ page }) => {
  const book = await openReader(page, { prefs: { focus: true } })
  await openChapter(page)
  await expect(book).toContainText('Words to read')
  await book.evaluate(el => {
    const p = [...el.querySelectorAll('p')].find(p => p.textContent.startsWith('Words'))
    window.getSelection().selectAllChildren(p)
  })
  await page.getByRole('button', { name: 'Add note' }).click()
  await page.getByRole('button', { name: 'Cancel' }).click()
  expect(await clippings(page)).toMatchObject([{ text: expect.stringContaining('Words to read'), pending: true }])
  // A click that only clears a selection does not turn the page.
  const before = await book.evaluate(el => el.scrollLeft)
  await selectWords(book, 'tence')
  await expect(page.getByRole('toolbar', { name: 'Clipping' })).toBeVisible()
  const { x, y, width, height } = await book.boundingBox()
  await page.mouse.click(x + width - 10, y + height - 60)
  await expect(page.getByRole('toolbar', { name: 'Clipping' })).toHaveCount(0)
  expect(await book.evaluate(el => el.scrollLeft)).toBe(before)
})

test('keeps the page when TalkBack enters the text', async ({ page }) => {
  await page.addInitScript(() => { window.CrossPointReader = { configure() {} } })
  const book = await openReader(page, { query: '?loose' })
  const offset = () => book.evaluate(el => el.scrollLeft)
  const button = name => page.getByRole('button', { name }).evaluate(el => el.click())
  await openChapter(page)
  await expect(book.getByText('Passage 1.')).toBeVisible()
  // The button does nothing while the chapter loads.
  await expect(async () => {
    await button('Next page')
    expect(await offset()).toBeGreaterThan(0)
  }).toPass()
  await expect(book).toBeFocused()
  const before = await offset()
  // TalkBack goes to the first paragraph it is offered and scrolls it into view.
  await book.getByRole('paragraph').first().evaluate(el => el.scrollIntoView({ block: 'nearest', inline: 'nearest' }))
  expect(await offset()).toBe(before)
  for (const text of ['Loose text', 'Section text', 'Span text']) await expect(book.getByText(text)).toHaveAttribute('aria-hidden', 'true')
  await button('Previous page')
  await expect.poll(offset).toBeLessThan(before)
  await expect(book.getByRole('paragraph').first()).toBeInViewport()
  // A paragraph that began on the page before is read whole, also with each part in a block of its own.
  await book.getByText('Passage 2.').evaluate(p => {
    p.style.fontSize = '3em'
    for (const part of [...p.childNodes]) {
      const span = document.createElement('span')
      span.style.display = 'block'
      part.replaceWith(span)
      span.append(part)
    }
  })
  await button('Next page')
  await expect.poll(offset).toBe(before)
  await expect(book.getByRole('paragraph').first()).toContainText('Passage 2.')
  await expect(book.locator('p [aria-hidden]')).toHaveCount(0)
  // TalkBack centers a short text, which would leave half of two pages on the screen.
  await book.evaluate((el, page) => { el.scrollLeft = page * 1.66 }, before)
  await expect.poll(offset).toBe(before * 2)
})

test('closes only the book when the reader fails, and opens it again', async ({ page }) => {
  const book = await openReader(page)
  await openChapter(page)
  await page.getByRole('button', { name: 'Close reader' }).click()
  const place = await guestPlace(page), key = await guestKey(page) + ':bookmarks'
  await page.evaluate(key => localStorage.setItem(key, '[null]'), key) // fails while the page is drawn
  const read = page.getByRole('button', { name: 'Read Book.epub', exact: true })
  await read.click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  expect(await page.evaluate(() => document.documentElement.style.overflow)).toBe('')
  expect(await guestPlace(page)).toEqual(place)
  await page.evaluate(key => localStorage.removeItem(key), key)
  await read.click()
  await expect(book).toContainText('Chapter one')
})
