import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'

// MEG-225 미리보기. VITE_API_MOCK을 끈 빌드(playwright.notes.config.ts)에서 합성 응답으로 운영자 노트 편집 화면을 시험한다.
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

const preview = (page: Page) => page.locator('section[aria-label="미리보기"]')
const body = (page: Page) => page.getByRole('textbox', { name: '본문' })

test('AC-6.1·AC-6.2·AC-6.4·AC-6.6 넓은 화면은 나란히 그리고 이미지·Mermaid가 보이며 용어 링크는 없다', async ({ page }) => {
  await setup(page)
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.goto('/admin/notes/21')
  await expect(body(page)).toBeVisible()
  await expect(preview(page)).toBeVisible()
  await expect(preview(page).getByRole('heading', { name: '합성 제목' })).toBeVisible()
  await expect(preview(page).locator('img[alt="합성 그림"]')).toBeVisible()
  // AC-6.4는 구조로 보장한다: 미리보기는 용어 위치(spans)를 넘기지 않는다(E15에도 없다). 시험은 회귀만 막는다.
  await expect(preview(page).locator('[data-term-id]')).toHaveCount(0)
  // Mermaid 다이어그램은 보기 방식 선택과 그려진 <img>로 확인한다. 만료 그림은 실패 뒤 role=img 대체 문구(span)가 되므로 img 태그로 세지 않는다.
  await expect(preview(page).getByText('이미지를 불러오지 못했어요 (만료 그림)')).toBeVisible()
  await expect(preview(page).getByRole('radio', { name: '다이어그램만' })).toBeVisible()
  await expect(preview(page).locator('img')).toHaveCount(2, { timeout: 10_000 })
  await body(page).press('End')
  await body(page).evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(0, 0))
  await page.keyboard.type('# 새 머리\n')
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
  await expect(preview(page).getByText('Mermaid 문법 오류로 다이어그램을 표시할 수 없어요.')).toBeVisible({ timeout: 10_000 })
})

test('좁은 화면 미리보기 탭에서 빈 본문을 저장하면 편집 탭으로 돌아가 필수 입력을 알린다', async ({ page }) => {
  await setup(page, { body: '' })
  await page.setViewportSize({ width: 375, height: 812 })
  await page.goto('/admin/notes/21')
  const tabs = page.getByRole('tablist', { name: '보기' })
  await tabs.getByRole('tab', { name: '미리보기' }).click()
  await page.getByRole('button', { name: '저장' }).click()
  await expect(tabs.getByRole('tab', { name: '편집' })).toHaveAttribute('aria-selected', 'true')
  await expect(body(page)).toBeVisible()
  await expect(body(page)).toBeFocused()
})

test('AC-6.7·AC-6.8 375px에서는 탭으로 바꿔 보고, 서식 버튼으로 고쳐 저장한다', async ({ page }) => {
  const saved = await setup(page, { body: 'abc' })
  await page.setViewportSize({ width: 375, height: 812 })
  await page.goto('/admin/notes/21')
  const tabs = page.getByRole('tablist', { name: '보기' })
  await expect(tabs.getByRole('tab', { name: '편집' })).toHaveAttribute('aria-selected', 'true')
  await expect(preview(page)).toBeHidden()
  await body(page).evaluate((el: HTMLTextAreaElement) => { el.focus(); el.setSelectionRange(0, 3) })
  await page.getByRole('group', { name: '서식' }).getByRole('button', { name: '굵게', exact: true }).click()
  await tabs.getByRole('tab', { name: '미리보기' }).click()
  await expect(body(page)).toBeHidden()
  await expect(preview(page).locator('strong')).toHaveText('abc')
  await tabs.getByRole('tab', { name: '편집' }).click()
  await page.getByRole('button', { name: '저장' }).click()
  await expect.poll(() => saved.status).toBe(200)
  expect((saved.body as { body_markdown: string }).body_markdown).toBe('**abc**')
})

test('AC-7.1 바꾸지 않고 저장하면 원문이 글자 단위로 같다', async ({ page }) => {
  const saved = await setup(page)
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.goto('/admin/notes/21')
  await expect(body(page)).toHaveValue(SAMPLE)
  await page.getByRole('button', { name: '저장' }).click()
  await expect.poll(() => saved.status).toBe(200)
  expect((saved.body as { body_markdown: string }).body_markdown).toBe(SAMPLE)
})

test('AC-7.3·AC-7.4 충돌 안내와 무효화 안내는 그대로다', async ({ page }) => {
  await setup(page, { conflict: true })
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.goto('/admin/notes/21')
  await expect(page.getByText('안내: 제목이나 본문을 저장하면 이 노트로 만든 AI 설명은 더 이상 보이지 않아요.')).toBeVisible()
  await page.getByRole('button', { name: '저장' }).click()
  await expect(page.getByText('이 노트가 다른 곳에서 바뀌었어요.', { exact: false })).toBeVisible()
  await expect(page.getByRole('button', { name: '다시 불러오기' })).toBeVisible()
  await expect(body(page)).toHaveValue(SAMPLE)
})

test('리뷰 반영: 1만 자를 넘는 순간 예전 본문을 보이지 않는다', async ({ page }) => {
  await setup(page, { body: '## 처음 본문' })
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.goto('/admin/notes/21')
  await expect(preview(page).getByRole('heading', { name: '처음 본문' })).toBeVisible()
  await body(page).fill('## 바뀐 본문')
  await expect(preview(page).getByRole('heading', { name: '바뀐 본문' })).toBeVisible()
  // 1만 자를 넘기면 300ms 동안은 직전 미리보기를 그대로 둔다. 그 사이 처음 본문으로 돌아가면 안 된다.
  const seen = await body(page).evaluate(async (el: HTMLTextAreaElement, text) => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(el, text)
    el.dispatchEvent(new Event('input', { bubbles: true }))
    const section = document.querySelector('section[aria-label="미리보기"]')!
    const texts: string[] = []
    for (let i = 0; i < 10; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20))
      texts.push(section.textContent ?? '')
    }
    return texts
  }, '## 바뀐 본문\n\n' + 'a'.repeat(11_000))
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

test('AC-3 편집기 미리보기와 학습자 노트 화면이 같은 모양으로 그린다', async ({ page }, testInfo) => {
  const markdown = SAMPLE.replace('\n![만료 그림](note-image:blk2)', '')
  await setup(page, { body: markdown })
  await learnerNote(page, markdown)
  await page.setViewportSize({ width: 1280, height: 900 })

  await page.goto('/notes/21')
  const learner = page.locator('[data-note-body]')
  await expect(learner.locator('img')).toHaveCount(2, { timeout: 10_000 })
  const learnerShape = await renderedShape(learner)
  await testInfo.attach('학습자 화면', { body: await learner.screenshot(), contentType: 'image/png' })

  await page.goto('/admin/notes/21')
  const operator = preview(page).locator('[data-note-body]')
  await expect(operator.locator('img')).toHaveCount(2, { timeout: 10_000 })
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
