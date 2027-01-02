import { expect, test } from '@playwright/test'
import type { Locator, Page } from '@playwright/test'

// MEG-372 노트 읽기 배치와 열린 용어 표시(캔버스 F1-2·F1-3 비교 시안, 2026-12-28 승인).
// 가짜 응답(방문자)의 용어가 있는 노트로 시험한다. 용어가 없는 노트는 codeHighlightNote.spec.ts에서 본다.
const HINT = '밑줄 친 용어를 누르면 여기에 설명이 나와요.'
const hint = (page: Page) => page.getByText(HINT, { exact: true })
const panel = (page: Page) => page.getByRole('dialog', { name: 'ExampleTerm' })
const terms = (page: Page) => page.locator('[data-note-body] a[data-term-id]')

async function columnOf(page: Page) {
  const rect = (await page.locator('article').boundingBox())!
  return { x: Math.round(rect.x * 10) / 10, width: Math.round(rect.width * 10) / 10 }
}

const styleOf = (locator: Locator) => locator.evaluate((element) => {
  const style = getComputedStyle(element)
  return { image: style.backgroundImage, color: style.color, thickness: style.textDecorationThickness }
})

for (const width of [1200, 1280, 1440, 1920]) {
  test(`AC-1 ${width}px: 용어를 열고 닫아도 본문 위치와 폭이 같고 640px를 넘지 않는다`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 })
    // 1360px보다 좁으면 사이드바를 접었을 때만 자리를 비워 둔다(MEG-398). 펼쳤을 때는 noteReadSidebar.spec.ts가 본다.
    if (width < 1360) await page.addInitScript(() => localStorage.setItem('note-list.sidebar', 'closed'))
    await page.goto('/notes/12')
    await expect(hint(page)).toBeVisible()
    const before = await columnOf(page)
    expect(before.width).toBeLessThanOrEqual(640)
    expect(before.width).toBeGreaterThanOrEqual(620)
    await terms(page).first().click()
    await expect(panel(page)).toBeVisible()
    await expect(hint(page)).toHaveCount(0) // 안내는 설명으로 바뀐다
    expect(await columnOf(page)).toEqual(before)
    const sheet = (await panel(page).boundingBox())!
    expect(before.x + before.width).toBeLessThanOrEqual(sheet.x)
    await page.keyboard.press('Escape')
    await expect(panel(page)).toBeHidden()
    await expect(hint(page)).toBeVisible()
    expect(await columnOf(page)).toEqual(before)
  })
}

test('AC-1 안내 문구는 패널이 열릴 자리 안에 있고 본문과 겹치지 않는다', async ({ page }) => {
  await page.setViewportSize({ width: 1400, height: 800 })
  await page.goto('/notes/12')
  const text = (await hint(page).boundingBox())!
  const column = await columnOf(page)
  const client = await page.evaluate(() => document.documentElement.clientWidth)
  expect(Math.round(text.x)).toBe(client - 480)
  expect(column.x + column.width).toBeLessThanOrEqual(text.x)
  const header = (await page.getByRole('banner').boundingBox())!
  expect(text.y).toBeGreaterThan(header.y + header.height)
})

for (const width of [1024, 1199]) {
  test(`AC-2 ${width}px 사이드바를 접었을 때: 여백과 안내가 없고 용어를 열 때 본문이 패널 옆으로 옮겨 간다`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 })
    await page.addInitScript(() => localStorage.setItem('note-list.sidebar', 'closed'))
    await page.goto('/notes/12')
    await expect(page.locator('article')).toBeVisible()
    await expect(hint(page)).toBeHidden()
    const before = await columnOf(page)
    const client = await page.evaluate(() => document.documentElement.clientWidth)
    expect(before.width).toBe(640)
    expect(Math.abs(before.x - (client - before.width) / 2)).toBeLessThanOrEqual(1)
    await terms(page).first().click()
    await expect(panel(page)).toBeVisible()
    const after = await columnOf(page)
    expect(after.x).toBeLessThan(before.x)
    expect(after.x + after.width).toBeLessThanOrEqual((await panel(page).boundingBox())!.x)
  })
}

test('AC-2·AC-3 1023px: 안내가 없고, 바텀시트를 열어도 본문 용어와 제목은 노란색 그대로다', async ({ page }) => {
  await page.setViewportSize({ width: 1023, height: 800 })
  await page.goto('/notes/12')
  await expect(terms(page).first()).toBeVisible()
  await expect(hint(page)).toHaveCount(0)
  const closed = await styleOf(terms(page).first())
  await terms(page).first().click()
  await expect(panel(page)).toBeVisible()
  expect(await styleOf(terms(page).first())).toEqual(closed)
  const title = await styleOf(panel(page).getByRole('heading').locator('span'))
  expect(title.image).toBe(closed.image)
  await expect(panel(page).getByText('합성 설명 문장입니다.')).toHaveCSS('font-size', '14px')
})

// 형광펜 칠의 가운데 색과 글자색의 대비(WCAG 2.x)
function contrast(image: string, color: string) {
  const colors = [...image.matchAll(/rgba?\(([^)]+)\)/g)].map((match) => match[1].split(',').map(Number)).filter((c) => c[3] !== 0)
  const lum = (c: number[]) => {
    const f = (v: number) => { const s = v / 255; return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4 }
    return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2])
  }
  const [a, b] = [lum(colors[0]), lum(color.match(/\d+(\.\d+)?/g)!.map(Number))].sort((p, q) => q - p)
  return (a + 0.05) / (b + 0.05)
}

for (const [theme, sky] of [['light', 'rgb(156, 207, 255)'], ['dark', 'rgb(31, 95, 153)']] as const) {
  test(`AC-3 ${theme}: 열린 용어는 본문의 모든 자리와 패널 제목이 하늘색·4px 밑줄이고, 닫으면 돌아온다`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 1280, height: 800 })
    await page.goto('/notes/12')
    await page.evaluate((value) => { document.documentElement.dataset.theme = value }, theme)
    await expect(terms(page)).toHaveCount(4) // 본문·목록·인라인 코드·코드 블록
    // 구문 강조가 입혀질 때 코드 속 용어 링크가 새로 그려진다. 그 뒤에 재야 떨어져 나간 요소를 재지 않는다.
    await expect(page.locator('[data-code-label] span[class]').first()).toBeVisible()
    const closed = await styleOf(terms(page).first())
    expect(closed.image).not.toContain(sky)
    expect(closed.thickness).toBe('2px')
    expect(contrast(closed.image, closed.color)).toBeGreaterThanOrEqual(4.5)
    await terms(page).first().click()
    await expect(panel(page)).toBeVisible()
    for (const element of [...await terms(page).all(), panel(page).getByRole('heading').locator('span')]) {
      const open = await styleOf(element)
      expect(open.image).toContain(sky)
      expect(open.thickness).toBe('4px')
      expect(contrast(open.image, open.color)).toBeGreaterThanOrEqual(4.5)
    }
    await expect(panel(page).getByText('합성 설명 문장입니다.')).toHaveCSS('font-size', '16px')
    await testInfo.attach(`열린 용어 ${theme}`, { body: await page.screenshot(), contentType: 'image/png' })
    await page.keyboard.press('Escape')
    await expect(panel(page)).toBeHidden()
    expect(await styleOf(terms(page).first())).toEqual(closed)
  })
}

test('AC-5 언어 이름표를 지나 선택해도 원문 위치가 맞고, 이름표는 선택한 글에 들어가지 않는다', async ({ page }) => {
  await page.goto('/notes/12')
  const block = page.locator('[data-code-label]')
  await expect(block).toHaveAttribute('data-code-label', 'JavaScript')
  await expect(block.locator('span[class]').first()).toHaveText('const')
  const result = await page.evaluate(async () => {
    const { sourceRangeOfSelection } = await import('/src/notes/selection.ts')
    const root = document.querySelector('[data-note-body]')!
    const range = document.createRange()
    range.setStart(root.querySelector('ul')!, 0)
    range.setEndAfter(root.querySelector('pre')!)
    const selection = document.getSelection()!
    selection.removeAllRanges()
    selection.addRange(range)
    return { source: sourceRangeOfSelection(root, range), text: selection.toString() }
  })
  expect(result.source).not.toBeNull()
  expect(result.text).toContain('const a = ExampleTerm')
  expect(result.text).not.toContain('JavaScript')
})

test('AC-1 안내가 보일 때 마지막 문단을 세 번 눌러 골라도 AI 설명 버튼이 나온다', async ({ page }) => {
  await page.setViewportSize({ width: 1400, height: 800 })
  await page.goto('/notes/12')
  await expect(hint(page)).toBeVisible()
  await page.getByText('끝 줄입니다.', { exact: true }).click({ clickCount: 3 })
  await expect(page.getByRole('button', { name: 'AI 설명', exact: true })).toBeVisible()
  expect(await page.evaluate(() => document.getSelection()!.toString())).not.toContain(HINT)
})

test('AC-1 로그인 안내 패널이 열려도 본문은 그대로이고 안내 문구를 숨긴다', async ({ page }) => {
  await page.setViewportSize({ width: 1400, height: 800 })
  await page.goto('/notes/12')
  await expect(hint(page)).toBeVisible()
  const before = await columnOf(page)
  await terms(page).first().click()
  await panel(page).getByRole('button', { name: '즐겨찾기', exact: true }).click()
  await expect(panel(page)).toBeHidden()
  await expect(page.getByRole('dialog')).toBeVisible()
  await expect(hint(page)).toHaveCount(0)
  expect(await columnOf(page)).toEqual(before)
})

test('PC 패널의 "사전"은 테두리 없는 글자이고 헤더의 로그인 테두리는 연한 선이다', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.goto('/notes/12')
  const line = await page.evaluate(() => {
    const probe = document.body.appendChild(document.createElement('i'))
    probe.style.color = 'var(--line-strong)'
    const color = getComputedStyle(probe).color
    probe.remove()
    return color
  })
  await expect(page.getByRole('link', { name: '로그인' })).toHaveCSS('border-top-color', line)
  await terms(page).first().click()
  await expect(panel(page).getByText('사전', { exact: true })).toHaveCSS('border-top-width', '0px')
})
