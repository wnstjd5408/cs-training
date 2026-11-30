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

const preview = (page: Page) => page.getByRole('region', { name: '미리보기' })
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

test('NFR 27,463자 본문에서 입력 반응 시간이 200ms 이하다', async ({ page }) => {
  // 실제 노트처럼 Mermaid는 넣지 않은 반복 단위로 prd 최대 길이를 만든다(이미지도 뺀다).
  const unit = '## 합성 제목\n\n**강조**와 *기울임*, `code` 문장입니다.\n\n- 항목 하나\n- 항목 둘\n\n```python\nprint("x")\n```\n\n| 열 1 | 열 2 |\n| --- | --- |\n| a | b |\n\n'
  const long = unit.repeat(Math.ceil(27_463 / unit.length)).slice(0, 27_463)
  await setup(page, { body: long })
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.goto('/admin/notes/21')
  await expect(body(page)).toHaveValue(long)
  await page.evaluate(() => {
    const w = window as unknown as { __durations: number[] }
    w.__durations = []
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) w.__durations.push(entry.duration)
    }).observe({ type: 'event', durationThreshold: 16, buffered: true } as PerformanceObserverInit)
  })
  await body(page).evaluate((el: HTMLTextAreaElement) => { el.focus(); el.setSelectionRange(0, 0) })
  await page.keyboard.type('성능 측정 입력 글자', { delay: 50 })
  await page.waitForTimeout(1_200)
  const durations = await page.evaluate(() => (window as unknown as { __durations: number[] }).__durations)
  expect(Math.max(0, ...durations)).toBeLessThanOrEqual(200)
  // NFR: 1만 자가 넘는 본문은 입력을 멈춘 뒤 2초 안에 미리보기에 반영한다(2026-11-30 사용자 결정 A안, 예전 목표 1초).
  await page.keyboard.type('\n## 반영 확인\n')
  await expect(preview(page).getByRole('heading', { name: '반영 확인' })).toBeVisible({ timeout: 2_000 })
})
