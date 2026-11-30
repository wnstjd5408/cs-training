import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'

// MEG-225 속도 목표(spec NFR). 개발 서버는 React 개발 모드라 느리고, 다른 시험과 함께 돌면 CPU를 나눠 써서 값이 흔들린다.
// 그래서 운영 빌드를 혼자(workers 1) 띄우는 playwright.editor-perf.config.ts에서만 돈다. 본문은 합성 자료다.
async function setup(page: Page, bodyMarkdown: string) {
  await page.route('**/api/me', (route) => route.fulfill({ json: { authenticated: true, role: 'operator', display_name: '합성 운영자' } }))
  await page.route('**/api/notes', (route) => route.fulfill({ json: { subjects: [], notes: [] } }))
  await page.route('**/api/admin/notes/21', (route) => route.fulfill({ json: {
    id: 21, revision: 3, title: '합성 노트', body_markdown: bodyMarkdown, studied_on: '2026-11-01', subjects: [], sources: [],
    is_published: true, parent_note_id: null, created_at: '2026-11-01T00:00:00Z', updated_at: '2026-11-01T00:00:00Z', images: {},
  } }))
}

const preview = (page: Page) => page.locator('section[aria-label="미리보기"]')
const body = (page: Page) => page.getByRole('textbox', { name: '본문' })

test('NFR 27,463자 본문에서 입력 반응 시간이 200ms 이하다', async ({ page }) => {
  // 실제 노트처럼 Mermaid는 넣지 않은 반복 단위로 prd 최대 길이를 만든다(이미지도 뺀다).
  const unit = '## 합성 제목\n\n**강조**와 *기울임*, `code` 문장입니다.\n\n- 항목 하나\n- 항목 둘\n\n```python\nprint("x")\n```\n\n| 열 1 | 열 2 |\n| --- | --- |\n| a | b |\n\n'
  const long = unit.repeat(Math.ceil(27_463 / unit.length)).slice(0, 27_463)
  await setup(page, long)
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
