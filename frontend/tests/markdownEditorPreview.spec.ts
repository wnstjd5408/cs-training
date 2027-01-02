import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import { docOf, editor, selectText, setDoc, tool, typeText, withView } from './liveEditor.ts'

// MEG-225 미리보기, MEG-316에서 「학습자 화면으로 보기」 패널로 바뀜. VITE_API_MOCK을 끈 빌드(playwright.notes.config.ts)에서 합성 응답으로 운영자 노트 편집 화면을 시험한다.
// 본문은 합성 자료다(prd 노트 원문을 쓰지 않는다).
const PIXEL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
const SAMPLE = [
  '## 합성 제목',
  '',
  '**강조**와 *기울임*, `code`, 용어 ExampleTerm.',
  '',
  '```python',
  'print("x")',
  '```',
  '',
  '```mermaid',
  'graph LR; A-->B',
  '```',
  '',
  '| 열 1 | 열 2 |',
  '| --- | --- |',
  '| a | b |',
  '',
  '![합성 그림](note-image:blk1)',
  '![만료 그림](note-image:blk2)',
].join('\n')

type Saved = { body?: unknown; status: number }

async function setup(page: Page, options: { body?: string; conflict?: boolean } = {}) {
  const saved: Saved = { status: 0 }
  await page.route('**/api/me', (route) => route.fulfill({ json: { authenticated: true, role: 'operator', display_name: '합성 운영자' } }))
  await page.route('**/api/notes', (route) => route.fulfill({ json: { subjects: [], notes: [] } }))
  await page.route('**/expired.png', (route) => route.fulfill({ status: 403, body: '' }))
  await page.route('**/api/admin/notes/21', async (route) => {
    if (route.request().method() === 'PATCH') {
      saved.body = route.request().postDataJSON()
      if (options.conflict) return route.fulfill({ status: 409, json: { error: { code: 'conflict', message: 'stale', detail: 'stale_revision', request_id: 'r-1' } } })
      saved.status = 200
      return route.fulfill({ json: { id: 21, revision: 4, is_published: true } })
    }
    return route.fulfill({ json: {
      id: 21, revision: 3, title: '합성 노트', body_markdown: options.body ?? SAMPLE, studied_on: '2026-11-01', subjects: [], sources: [],
      is_published: true, parent_note_id: null, created_at: '2026-11-01T00:00:00Z', updated_at: '2026-11-01T00:00:00Z',
      images: {
        blk1: { url: PIXEL, alt: '합성 그림', expires_at: '2099-01-01T00:00:00Z' },
        blk2: { url: 'https://example.test/expired.png', alt: '만료 그림', expires_at: '2026-01-01T00:00:00Z' },
      },
    } })
  })
  return saved
}

const preview = (page: Page) => page.getByRole('region', { name: '학습자 화면' })
const body = (page: Page) => editor(page)
// 패널은 기본으로 닫혀 있다(MEG-316). 넓은 화면은 버튼 줄 오른쪽, 좁은 화면은 편집 칸 아래의 버튼으로 연다.
async function openPanel(page: Page) {
  await page.getByRole('button', { name: '학습자 화면으로 보기' }).filter({ visible: true }).click()
  await expect(preview(page)).toBeVisible()
}

test('AC-6.1·AC-6.2·AC-6.4·AC-6.6 넓은 화면은 나란히 그리고 이미지·Mermaid가 보이며 용어 링크는 없다', async ({ page }) => {
  await setup(page)
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.goto('/admin/notes/21')
  await expect(body(page)).toBeVisible()
  await openPanel(page)
  await expect(preview(page).getByRole('heading', { name: '합성 제목' })).toBeVisible()
  await expect(preview(page).locator('img[alt="합성 그림"]')).toBeVisible()
  // AC-6.4는 구조로 보장한다: 미리보기는 용어 위치(spans)를 넘기지 않는다(E15에도 없다). 시험은 회귀만 막는다.
  await expect(preview(page).locator('[data-term-id]')).toHaveCount(0)
  // Mermaid 다이어그램은 보기 방식 선택과 그려진 <img>로 확인한다. 만료 그림은 실패 뒤 role=img 대체 문구(span)가 되므로 img 태그로 세지 않는다.
  await expect(preview(page).getByText('이미지를 불러오지 못했어요 (만료 그림)')).toBeVisible()
  await expect(preview(page).getByRole('radio', { name: '다이어그램만' })).toBeVisible()
  await expect(preview(page).locator('img')).toHaveCount(2, { timeout: 10_000 })
  await setDoc(body(page), '# 새 머리\n' + (await docOf(body(page))))
  await expect(preview(page).getByRole('heading', { name: '새 머리' })).toBeVisible({ timeout: 1_000 })
})

test('AC-6.3 만료된 이미지는 대체 문구로 보이고 노트를 다시 부르지 않는다', async ({ page }) => {
  let reads = 0
  await setup(page)
  page.on('request', (request) => {
    if (request.url().endsWith('/api/admin/notes/21') && request.method() === 'GET') reads += 1
  })
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.goto('/admin/notes/21')
  await openPanel(page)
  await expect(preview(page).getByText('이미지를 불러오지 못했어요')).toBeVisible()
  // 개발 서버는 StrictMode라 처음 읽기가 두 번일 수 있다. 실패를 본 뒤에 더 읽지 않는지를 본다.
  const seen = reads
  await page.waitForTimeout(1_000)
  expect(reads).toBe(seen)
})

test('Error Scenario Mermaid 문법 오류는 학습자 화면과 같은 안내를 보인다', async ({ page }) => {
  await setup(page, { body: '```mermaid\ngraph ??? -->\n```' })
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.goto('/admin/notes/21')
  await openPanel(page)
  await expect(preview(page).getByText('Mermaid 문법 오류로 다이어그램을 표시할 수 없어요.')).toBeVisible({ timeout: 10_000 })
})

test('AC-7 375px에서 고른 글자 서식 메뉴로 고치고, 편집 칸 아래에서 학습자 화면을 열고, 저장한다', async ({ page }) => {
  const saved = await setup(page, { body: 'abc' })
  await page.setViewportSize({ width: 375, height: 812 })
  await page.goto('/admin/notes/21')
  await expect(body(page)).toBeVisible()
  await expect(preview(page)).toBeHidden()
  await setDoc(body(page), 'abc')
  await body(page).press(`${process.platform === 'darwin' ? 'Meta' : 'Control'}+a`)
  await tool(page, '굵게').click()
  await openPanel(page)
  const editorBox = (await body(page).boundingBox())!
  const panelBox = (await preview(page).boundingBox())!
  expect(panelBox.y).toBeGreaterThan(editorBox.y + editorBox.height)
  await expect(preview(page).locator('strong')).toHaveText('abc')
  await page.getByRole('button', { name: '저장' }).click()
  await expect.poll(() => saved.status).toBe(200)
  expect((saved.body as { body_markdown: string }).body_markdown).toBe('**abc**')
})

test('MEG-430 AC-1·AC-2 괄호로 끝나는 글자를 굵게 하면 편집 칸과 학습자 화면이 모두 괄호까지 굵게 보이고, 다시 누르면 풀린다', async ({ page }) => {
  await setup(page, { body: '출처(Origin)는 주소다' })
  await page.goto('/admin/notes/21')
  await openPanel(page)
  await selectText(body(page), '출처(Origin)')
  await tool(page, '굵게').click()
  expect(await docOf(body(page))).toBe('**출처(Origin)**는 주소다')
  await expect(preview(page).locator('strong')).toHaveText('출처(Origin)')
  await expect(body(page).locator('.cm-lp-strong').filter({ hasText: '출처(Origin)' })).toBeVisible()
  await tool(page, '굵게').click()
  expect(await docOf(body(page))).toBe('출처(Origin)는 주소다')
  await expect(preview(page).locator('strong')).toHaveCount(0)
})

test('AC-7.1 바꾸지 않고 저장하면 원문이 글자 단위로 같다', async ({ page }) => {
  const saved = await setup(page)
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.goto('/admin/notes/21')
  await expect(body(page)).toBeVisible()
  expect(await docOf(body(page))).toBe(SAMPLE)
  await page.getByRole('button', { name: '저장' }).click()
  await expect.poll(() => saved.status).toBe(200)
  expect((saved.body as { body_markdown: string }).body_markdown).toBe(SAMPLE)
})

test('AC-7.3·AC-7.4 충돌 안내와 무효화 안내는 그대로다', async ({ page }) => {
  await setup(page, { conflict: true })
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.goto('/admin/notes/21')
  await expect(page.getByText('저장하면 이 노트로 만든 AI 설명은 더 이상 보이지 않아요.')).toBeVisible()
  await page.getByRole('button', { name: '저장' }).click()
  await expect(page.getByText('이 노트가 다른 곳에서 바뀌었어요.', { exact: false })).toBeVisible()
  await expect(page.getByRole('button', { name: '다시 불러오기' })).toBeVisible()
  expect(await docOf(body(page))).toBe(SAMPLE)
})

test('리뷰 반영: 1만 자를 넘는 순간 예전 본문을 보이지 않는다', async ({ page }) => {
  await setup(page, { body: '## 처음 본문' })
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.goto('/admin/notes/21')
  await openPanel(page)
  await expect(preview(page).getByRole('heading', { name: '처음 본문' })).toBeVisible()
  await setDoc(body(page), '## 바뀐 본문')
  await expect(preview(page).getByRole('heading', { name: '바뀐 본문' })).toBeVisible()
  // 1만 자를 넘기면 300ms 동안은 직전 미리보기를 그대로 둔다. 그 사이 처음 본문으로 돌아가면 안 된다.
  await setDoc(body(page), '## 바뀐 본문\n\n' + 'a'.repeat(11_000))
  const seen = await preview(page).evaluate(async (section) => {
    const texts: string[] = []
    for (let i = 0; i < 10; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20))
      texts.push(section.textContent ?? '')
    }
    return texts
  })
  expect(seen.some((text) => text.includes('처음 본문'))).toBe(false)
})

// 학습자 노트 조회(E04) 합성 응답. 운영자 조회와 같은 본문·이미지를 주고, 비교를 위해 용어 위치는 비운다(AC-6.4).
async function learnerNote(page: Page, markdown: string) {
  await page.route('**/api/notes/21', (route) => route.fulfill({ json: {
    id: 21, revision: 3, title: '합성 노트', studied_on: '2026-11-01', subjects: [], sources: [], body_markdown: markdown,
    images: { blk1: { url: PIXEL, alt: '합성 그림', expires_at: '2099-01-01T00:00:00Z' } }, glossary_terms: [], glossary_spans: [],
  } }))
}

// 그린 결과를 비교할 수 있게 고른다: 이미지 주소와 Mermaid가 만드는 임의 id는 화면마다 달라 지운다.
const renderedShape = (root: ReturnType<Page['locator']>) => root.evaluate((element) => element.innerHTML
  .replace(/ (src|id|aria-labelledby|aria-describedby)="[^"]*"/g, '')
  .replace(/mermaid-[0-9a-z-]+/gi, 'mermaid'))

test('AC-5 학습자 화면 패널과 학습자 노트 화면이 같은 모양으로 그린다', async ({ page }, testInfo) => {
  const markdown = SAMPLE.replace('\n![만료 그림](note-image:blk2)', '')
  await setup(page, { body: markdown })
  await learnerNote(page, markdown)
  await page.setViewportSize({ width: 1280, height: 900 })

  await page.goto('/notes/21')
  const learner = page.locator('[data-note-body]')
  await expect(learner.locator('img')).toHaveCount(2, { timeout: 10_000 })
  // 구문 강조(MEG-315)는 모듈을 불러온 뒤 색을 입힌다. 두 화면 모두 색이 들어간 뒤 비교한다.
  await expect(learner.locator('pre[data-code-language] span[class]').first()).toBeVisible()
  const learnerShape = await renderedShape(learner)
  await testInfo.attach('학습자 화면', { body: await learner.screenshot(), contentType: 'image/png' })

  await page.goto('/admin/notes/21')
  await openPanel(page)
  const operator = preview(page).locator('[data-note-body]')
  await expect(operator.locator('img')).toHaveCount(2, { timeout: 10_000 })
  await expect(operator.locator('pre[data-code-language] span[class]').first()).toBeVisible()
  await testInfo.attach('편집기 미리보기', { body: await operator.screenshot(), contentType: 'image/png' })

  expect(await renderedShape(operator)).toBe(learnerShape)
  // 글자 크기·줄 간격도 같은 규칙을 쓰는지 본다(폭은 화면 배치가 달라 비교하지 않는다).
  const style = (root: typeof learner) => root.locator(':is(h1, h2, h3, h4, p, pre, table)').evaluateAll((elements) => elements.map((el) => {
    const s = getComputedStyle(el)
    return [el.tagName, s.fontSize, s.lineHeight, s.fontWeight, s.color, s.marginTop, s.marginBottom].join(' ')
  }))
  const operatorStyle = await style(operator)
  await page.goto('/notes/21')
  await expect(learner.locator('img')).toHaveCount(2, { timeout: 10_000 })
  expect(operatorStyle.length).toBeGreaterThan(3)
  expect(operatorStyle).toEqual(await style(learner))
})

// ---- MEG-315 코드 블록 언어 목록(기술 검토 8절). MEG-322부터 「코드 블록」 버튼 대신 블록의 언어 칩으로 연다(캔버스 Version 175 F5-1b-v3-lang-*) ----

const chip = (page: Page) => page.getByRole('button', { name: /^코드 블록 언어:/ })
const languageList = (page: Page) => page.getByRole('listbox', { name: /코드 블록/ })
// 원문에서 needle 위치(+offset)에 커서를 둔다. needle이 ''이면 끝이다.
const caretAt = (page: Page, needle: string, offset = 0) =>
  withView(body(page), (view, arg: { needle: string; offset: number }) => {
    const text = view.state.doc.toString()
    const index = arg.needle === '' ? text.length : text.indexOf(arg.needle) + arg.offset
    view.dispatch({ selection: { anchor: index } })
    view.focus()
  }, { needle, offset })
// 원문이 기대한 값이 될 때까지 기다린다(편집 칸은 contenteditable이라 toHaveValue를 쓸 수 없다).
const expectDoc = (page: Page, expected: string) => expect.poll(() => docOf(body(page))).toBe(expected)

test('MEG-322 언어 칩: 코드 블록마다 칩이 보이고(Mermaid 제외), 누르면 그 블록의 언어를 바꾸며 미리보기에 색이 보인다', async ({ page }, testInfo) => {
  const saved = await setup(page, { body: '앞\n\n```js\nconst a = 1\n```\n\n```\nplain\n```\n\n```mermaid\ngraph TD; A-->B\n```' })
  await page.setViewportSize({ width: 1366, height: 900 })
  await page.goto('/admin/notes/21')
  await caretAt(page, '앞')
  await expect(chip(page)).toHaveCount(2)
  await expect(chip(page).first()).toHaveText('JavaScript')
  await expect(chip(page).nth(1)).toHaveText('언어 없음')
  await chip(page).first().click()
  const list = languageList(page)
  await expect(list).toHaveAccessibleName('이 코드 블록의 언어')
  await expect(list).toBeFocused()
  const current = list.getByRole('option', { name: /JavaScript/ })
  await expect(current).toHaveAttribute('aria-selected', 'true')
  await expect(current).toContainText('지금 언어')
  // 칩 아래에 놓인다
  const chipBox = (await chip(page).first().boundingBox())!
  const box = (await list.boundingBox())!
  expect(box.y).toBeGreaterThan(chipBox.y + chipBox.height - 1)
  await testInfo.attach('언어 칩 목록(PC)', { body: await page.screenshot(), contentType: 'image/png' })
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
  await expect(list).toBeHidden()
  await expect(body(page)).toBeFocused()
  await expectDoc(page, '앞\n\n```typescript\nconst a = 1\n```\n\n```\nplain\n```\n\n```mermaid\ngraph TD; A-->B\n```')
  await expect(page.getByText('코드 블록 언어를 바꿨어요: TypeScript')).toBeAttached()
  await caretAt(page, '앞')
  await expect(chip(page).first()).toHaveText('TypeScript')
  await openPanel(page)
  await expect(preview(page).locator('pre[data-code-language="typescript"] span[class]').first()).toHaveText('const')
  await page.getByRole('button', { name: '저장' }).click()
  await expect.poll(() => saved.status).toBe(200)
})

test('MEG-322 언어 칩: Esc는 바꾸지 않고 편집 칸으로 돌아가고, 칩을 다시 누르면 닫힌다', async ({ page }) => {
  await setup(page, { body: '앞\n\n```js\nconst a = 1\n```' })
  await page.setViewportSize({ width: 1366, height: 900 })
  await page.goto('/admin/notes/21')
  await caretAt(page, '앞')
  await chip(page).click()
  const list = languageList(page)
  await expect(list).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(list).toBeHidden()
  await expect(body(page)).toBeFocused()
  await expectDoc(page, '앞\n\n```js\nconst a = 1\n```')
  await chip(page).click()
  await expect(list).toBeVisible()
  await chip(page).click()
  await expect(list).toBeHidden()
  await expect(body(page)).toBeFocused()
})

test('MEG-315 목록 밖 언어(go) 블록은 맨 위에 지금 언어(목록 밖)를 보이고, 고르면 바꾸지 않는다', async ({ page }) => {
  await setup(page, { body: '앞\n\n```go\nfunc main() {}\n```' })
  await page.setViewportSize({ width: 1366, height: 900 })
  await page.goto('/admin/notes/21')
  await caretAt(page, '앞')
  await expect(chip(page)).toHaveText('go')
  await chip(page).click()
  const first = languageList(page).getByRole('option').first()
  await expect(first).toContainText('go')
  await expect(first).toContainText('지금 언어(목록 밖)')
  await expect(first).toHaveAttribute('aria-selected', 'true')
  await page.keyboard.press('Enter')
  await expect(languageList(page)).toBeHidden()
  await expectDoc(page, '앞\n\n```go\nfunc main() {}\n```')
})

test('MEG-315 D8 / 메뉴에서 「코드 블록」을 고르면 같은 자리에 언어 목록이 이어진다(포커스는 입력 칸)', async ({ page }) => {
  await setup(page, { body: '' })
  await page.setViewportSize({ width: 1366, height: 900 })
  await page.goto('/admin/notes/21')
  await body(page).focus()
  await typeText(page, '/코드블록')
  await expect(page.getByRole('listbox', { name: '서식 고르기' })).toBeVisible()
  await page.keyboard.press('Enter')
  const list = languageList(page)
  await expect(list).toHaveAccessibleName('코드 블록 언어')
  await expect(body(page)).toBeFocused()
  await expectDoc(page, '')
  await expect(body(page)).toHaveAttribute('aria-activedescendant', /option-0$/)
  await page.keyboard.press('ArrowDown')
  await expect(page.getByText('코드 블록 언어, Bash (셸), 13개 중 2번째')).toBeAttached()
  await page.keyboard.press('Enter')
  await expect(list).toBeHidden()
  await expectDoc(page, '```bash\n\n```')
  // Esc는 아무것도 넣지 않고 닫는다
  await page.keyboard.press('Control+End')
  await page.keyboard.press('Enter')
  await page.keyboard.press('Enter')
  await typeText(page, '/코드블록')
  await page.keyboard.press('Enter')
  await expect(list).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(list).toBeHidden()
  await expectDoc(page, '```bash\n\n```\n\n')
})

test('MEG-322 375px에서 칩으로 연 언어 목록은 편집 칸 폭을 쓰고 화면을 넘지 않는다', async ({ page }, testInfo) => {
  await setup(page, { body: '앞\n\n```\nselect 1\n```' })
  await page.setViewportSize({ width: 375, height: 812 })
  await page.goto('/admin/notes/21')
  await caretAt(page, '앞')
  const chipBox = (await chip(page).boundingBox())!
  expect(chipBox.height).toBeGreaterThanOrEqual(32)
  await chip(page).click()
  const list = languageList(page)
  await expect(list).toBeVisible()
  const editorBox = (await body(page).boundingBox())!
  const box = (await list.boundingBox())!
  expect(box.x).toBeGreaterThanOrEqual(0)
  expect(box.x + box.width).toBeLessThanOrEqual(375)
  expect(box.width).toBeGreaterThan(editorBox.width - 20)
  const optionHeight = (await list.getByRole('option').first().boundingBox())!.height
  expect(optionHeight).toBeGreaterThanOrEqual(44)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  await testInfo.attach('언어 목록(375)', { body: await page.screenshot(), contentType: 'image/png' })
  await list.getByRole('option', { name: /SQL/ }).click()
  await expectDoc(page, '앞\n\n```sql\nselect 1\n```')
})

test('MEG-315 리뷰 반영: / 목록 안 제목을 눌러도 닫히지 않고, 목록 밖을 누르면 닫힌다', async ({ page }) => {
  await setup(page, { body: '' })
  await page.setViewportSize({ width: 1366, height: 900 })
  await page.goto('/admin/notes/21')
  await body(page).focus()
  await typeText(page, '/코드블록')
  await page.keyboard.press('Enter')
  const list = languageList(page)
  await expect(list).toBeVisible()
  await page.getByText('코드 블록 언어', { exact: true }).click()
  await page.getByText('위·아래로 고르고 Enter로 넣어요.', { exact: false }).click()
  await expect(list).toBeVisible()
  await expect(body(page)).toBeFocused()
  // 목록 밖(입력 칸 아닌 곳)을 누르면 닫힌다
  await page.getByRole('heading', { level: 1 }).click()
  await expect(list).toBeHidden()
})

test('MEG-322 리뷰 반영: 인용 안 코드 블록의 칩도 언어를 읽는다', async ({ page }) => {
  await setup(page, { body: '앞\n\n> ```python\n> print(1)\n> ```' })
  await page.setViewportSize({ width: 1366, height: 900 })
  await page.goto('/admin/notes/21')
  await caretAt(page, '앞')
  await expect(chip(page)).toHaveText('Python')
})
