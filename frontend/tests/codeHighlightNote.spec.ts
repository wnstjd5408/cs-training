import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'

// MEG-315 노트 화면 코드 블록 구문 강조. VITE_API_MOCK을 끈 빌드(playwright.notes.config.ts)에서 합성 노트로 시험한다.
// 본문은 합성 자료다(prd 노트 원문을 쓰지 않는다).
const LONG_URL = `https://example.test/${'path/'.repeat(30)}`
const BODY = [
  '## 코드 강조',
  '',
  '```python',
  'def connect(host: str, port: int = 443):',
  '    # 이름으로 주소를 찾는다',
  '    return "addr" + str(port)',
  '```',
  '',
  '```',
  '$ ping -c 1 example.test',
  '```',
  '',
  '```go',
  'func main() {}',
  '```',
  '',
  '```mermaid',
  'graph LR; A-->B',
  '```',
  '',
  '```bash',
  `curl -I "${LONG_URL}"`,
  '```',
  '',
  '- 목록 안 코드',
  '',
  '  ```sql',
  '  SELECT 1;',
  '  ```',
].join('\n')

async function open(page: Page, width: number) {
  await page.route('**/api/me', (route) => route.fulfill({ json: { authenticated: false } }))
  await page.route('**/api/notes', (route) => route.fulfill({ json: { subjects: [], notes: [] } }))
  await page.route('**/api/notes/11', (route) => route.fulfill({ json: {
    id: 11, revision: 1, title: '합성 코드 노트', studied_on: null, subjects: [], sources: [],
    body_markdown: BODY, images: {}, glossary_terms: [], glossary_spans: [],
  } }))
  await page.setViewportSize({ width, height: 900 })
  await page.goto('/notes/11')
  const root = page.locator('[data-note-body]')
  await expect(root.locator('pre[data-code-language="python"] span[class]').first()).toBeVisible()
  return root
}

// 화면에서 잰 강조 색과 코드 상자 바탕의 대비(WCAG 2.x)
async function contrasts(page: Page) {
  return page.evaluate(() => {
    const rgb = (value: string) => value.match(/\d+(\.\d+)?/g)!.slice(0, 3).map(Number)
    const lum = ([r, g, b]: number[]) => {
      const f = (c: number) => { const s = c / 255; return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4 }
      return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b)
    }
    const ratio = (a: number[], b: number[]) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05) }
    const pre = document.querySelector('[data-note-body] pre[data-code-language="python"]')!
    const bg = rgb(getComputedStyle(pre).backgroundColor)
    const out: Record<string, number> = {}
    for (const span of pre.querySelectorAll('span[class]')) {
      out[span.className] = Math.round(ratio(rgb(getComputedStyle(span).color), bg) * 100) / 100
    }
    return out
  })
}

for (const width of [375, 1366]) {
  test(`AC-1·AC-3·AC-5 언어 있는 블록만 색을 입히고 넘치지 않는다 (${width}px)`, async ({ page }, testInfo) => {
    const root = await open(page, width)
    const python = root.locator('pre[data-code-language="python"]')
    // AC-1: 키워드·함수·형·주석·문자열·숫자에 색 클래스가 붙는다
    await expect(python.locator('span[class]')).toHaveText(['def', 'connect', 'str', 'int', '443', '# 이름으로 주소를 찾는다', 'return', '"addr"', 'str'])
    // 글자는 그대로다
    await expect(python.locator('code')).toHaveText('def connect(host: str, port: int = 443):\n    # 이름으로 주소를 찾는다\n    return "addr" + str(port)')
    // AC-1: 언어 없음·목록 밖 언어(go)는 한 가지 색이다
    const plain = root.locator('pre:not([data-code-language])')
    await expect(plain).toHaveCount(2)
    await expect(plain.locator('span[class]')).toHaveCount(0)
    await expect(plain.nth(0)).toHaveText('$ ping -c 1 example.test')
    await expect(plain.nth(1)).toHaveText('func main() {}')
    // AC-3: mermaid는 보기 방식이 그대로이고, 코드 보기에서도 색을 입히지 않는다
    await expect(root.getByRole('radio', { name: '다이어그램만' })).toHaveAttribute('aria-checked', 'true')
    await root.getByRole('radio', { name: '코드만' }).click()
    await expect(root.locator('pre:not([data-code-language])')).toHaveCount(3)
    await expect(root.locator('pre:not([data-code-language])').nth(2)).toHaveText('graph LR; A-->B')
    await expect(root.locator('pre:not([data-code-language]) span[class]')).toHaveCount(0)
    // AC-5: 화면은 가로로 넘치지 않고, 긴 줄은 코드 상자 안에서 가로로 넘겨 본다
    const bash = root.locator('pre[data-code-language="bash"]')
    await expect(bash.locator('span[class]').first()).toBeVisible()
    const layout = await page.evaluate(() => {
      const pres = [...document.querySelectorAll('[data-note-body] pre')]
      return {
        page: document.documentElement.scrollWidth <= window.innerWidth,
        boxes: pres.every((pre) => pre.getBoundingClientRect().right <= window.innerWidth + 0.5),
        bashScrolls: (() => { const pre = document.querySelector('pre[data-code-language="bash"]')!; return pre.scrollWidth > pre.clientWidth && getComputedStyle(pre).overflowX === 'auto' })(),
      }
    })
    expect(layout).toEqual({ page: true, boxes: true, bashScrolls: true })
    // 목록 안에서 들여쓴 울타리도 색을 입힌다. 원문 위치는 지금처럼 모른다고 표시한다.
    const sql = root.locator('li pre[data-code-language="sql"]')
    await expect(sql.locator('span[class]').first()).toHaveText('SELECT')
    await expect(sql.locator('span:not([data-src-unmapped])')).toHaveCount(0)
    await testInfo.attach(`코드 강조 ${width}px`, { body: await page.screenshot({ fullPage: true }), contentType: 'image/png' })
  })
}

test('MEG-372 AC-5 지원 언어 블록에만 이름표가 보이고, 코드의 한글은 Pretendard이며 주석을 기울이지 않는다', async ({ page }) => {
  const root = await open(page, 1366)
  await expect(root.locator('[data-code-label]')).toHaveCount(3)
  expect(await root.locator('[data-code-label]').evaluateAll((items) => items.map((item) => getComputedStyle(item, '::before').content))).toEqual(['"Python"', '"Bash"', '"SQL"'])
  const comment = root.getByText('# 이름으로 주소를 찾는다')
  await expect(comment).toHaveCSS('font-style', 'normal')
  // 실제로 그린 글꼴을 브라우저에 묻는다
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('DOM.enable')
  await cdp.send('CSS.enable')
  await page.evaluate(() => document.fonts.ready)
  const { root: doc } = await cdp.send('DOM.getDocument', { depth: 0 })
  const { nodeIds } = await cdp.send('DOM.querySelectorAll', { nodeId: doc.nodeId, selector: '[data-note-body] pre[data-code-language="python"] span[class]' })
  const { fonts } = await cdp.send('CSS.getPlatformFontsForNode', { nodeId: nodeIds[5] }) // 주석 조각
  expect(fonts.some((font) => /Pretendard/.test(font.familyName) && font.isCustomFont)).toBe(true)
  expect(fonts.filter((font) => font.isCustomFont).reduce((sum, font) => sum + font.glyphCount, 0)).toBe(10) // 한글 10자만
})

test('MEG-372 AC-2 사전 용어가 없는 노트는 1200px 이상에서도 여백과 안내가 없고 본문이 화면 가운데다', async ({ page }) => {
  await open(page, 1366)
  await expect(page.getByText('밑줄 친 용어를 누르면 여기에 설명이 나와요.')).toHaveCount(0)
  const rect = (await page.locator('article').boundingBox())!
  const client = await page.evaluate(() => document.documentElement.clientWidth)
  expect(Math.round(rect.width)).toBe(640)
  expect(Math.abs(rect.x - (client - rect.width) / 2)).toBeLessThanOrEqual(1)
})

test('AC-5 밝은·어두운 테마에서 강조 색이 코드 상자 바탕 대비 4.5:1 이상이다', async ({ page }, testInfo) => {
  await open(page, 1366)
  const light = await contrasts(page)
  await page.evaluate(() => { document.documentElement.dataset.theme = 'dark' })
  const dark = await contrasts(page)
  await testInfo.attach('대비', { body: JSON.stringify({ light, dark }, null, 2), contentType: 'application/json' })
  await testInfo.attach('어두운 테마', { body: await page.screenshot({ fullPage: true }), contentType: 'image/png' })
  for (const values of [light, dark]) {
    expect(Object.keys(values).length).toBeGreaterThanOrEqual(6)
    for (const value of Object.values(values)) expect(value).toBeGreaterThanOrEqual(4.5)
  }
})

async function openBody(page: Page, body: string, term?: string) {
  const at = term ? [...body.slice(0, body.indexOf(term))].length : 0
  await page.route('**/api/me', (route) => route.fulfill({ json: { authenticated: false } }))
  await page.route('**/api/notes', (route) => route.fulfill({ json: { subjects: [], notes: [] } }))
  await page.route('**/api/notes/11', (route) => route.fulfill({ json: {
    id: 11, revision: 1, title: '합성 노트', studied_on: null, subjects: [], sources: [], body_markdown: body, images: {},
    glossary_terms: term ? [{ term_id: 7, key: 'term', label: term }] : [],
    glossary_spans: term ? [{ term_id: 7, start: at, end: at + [...term].length }] : [],
  } }))
  await page.setViewportSize({ width: 1366, height: 900 })
  await page.goto('/notes/11')
  await expect(page.locator('[data-note-body]')).toBeVisible()
}

test('MEG-372 AC-5 강조를 함께 쓰는 다른 언어는 원래 언어 이름으로 보인다(xml·svg를 HTML로 부르지 않는다)', async ({ page }) => {
  await openBody(page, ['```xml', '<a/>', '```', '', '```SVG', '<svg/>', '```', '', '```yml', 'a: 1', '```'].join('\n'))
  const blocks = page.locator('[data-note-body] [data-code-label]')
  await expect(blocks).toHaveCount(3)
  expect(await blocks.evaluateAll((items) => items.map((item) => item.getAttribute('data-code-label')))).toEqual(['XML', 'SVG', 'YAML'])
})

test('MEG-372 AC-2 용어가 접힌 다이어그램 원문에만 있으면 여백과 안내가 없고, 코드를 펴서 용어가 보이면 생긴다', async ({ page }) => {
  await openBody(page, '첫 문장입니다.\n\n```mermaid\ngraph LR; ExampleTerm-->B\n```', 'ExampleTerm')
  const hint = page.getByText('밑줄 친 용어를 누르면 여기에 설명이 나와요.')
  // 본문 오른쪽에 남은 폭. 용어 자리를 비우면 480px에 여백 40px를 더한 만큼 남는다.
  const free = () => page.locator('main').evaluate((element) => Math.round(document.documentElement.clientWidth - element.getBoundingClientRect().right))
  await expect(page.getByRole('radio', { name: '다이어그램만' })).toHaveAttribute('aria-checked', 'true')
  await expect(hint).toBeHidden()
  expect(await free()).toBeLessThan(519)
  await page.getByRole('radio', { name: '코드만' }).click()
  await expect(hint).toBeVisible()
  expect(await free()).toBeGreaterThanOrEqual(519)
})
