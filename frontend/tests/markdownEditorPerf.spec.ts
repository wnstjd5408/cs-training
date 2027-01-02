import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'

// MEG-225 속도 목표(spec NFR), MEG-316 AC-8. 개발 서버는 React 개발 모드라 느리고, 다른 시험과 함께 돌면 CPU를 나눠 써서 값이 흔들린다.
// 그래서 운영 빌드를 혼자(workers 1) 띄우는 playwright.editor-perf.config.ts에서만 돈다. 본문은 합성 자료다.
async function setup(page: Page, bodyMarkdown: string) {
  await page.route('**/api/me', (route) => route.fulfill({ json: { authenticated: true, role: 'operator', display_name: '합성 운영자' } }))
  await page.route('**/api/notes', (route) => route.fulfill({ json: { subjects: [], notes: [] } }))
  await page.route('**/api/admin/notes/21', (route) => route.fulfill({ json: {
    id: 21, revision: 3, title: '합성 노트', body_markdown: bodyMarkdown, studied_on: '2026-11-01', subjects: [], sources: [],
    is_published: true, parent_note_id: null, created_at: '2026-11-01T00:00:00Z', updated_at: '2026-11-01T00:00:00Z', images: {},
  } }))
}

const preview = (page: Page) => page.getByRole('region', { name: '미리보기', exact: true })
const body = (page: Page) => page.getByRole('textbox', { name: '본문', exact: true })

test('NFR 27,463자 본문에서 입력 반응 시간이 200ms 이하다', async ({ page }) => {
  // 실제 노트처럼 Mermaid는 넣지 않은 반복 단위로 prd 최대 길이를 만든다(이미지도 뺀다).
  const unit = '## 합성 제목\n\n**강조**와 *기울임*, `code` 문장입니다.\n\n- 항목 하나\n- 항목 둘\n\n```python\nprint("x")\n```\n\n| 열 1 | 열 2 |\n| --- | --- |\n| a | b |\n\n'
  const long = unit.repeat(Math.ceil(27_463 / unit.length)).slice(0, 27_463)
  await setup(page, long)
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.goto('/admin/notes/21')
  // 운영 빌드라 편집기 내부 상태를 읽지 않는다. 첫 제목이 서식으로 그려졌는지로 원문이 들어왔음을 본다.
  await expect(page.locator('.cm-lp-h2').first()).toHaveText('합성 제목')
  await page.evaluate(() => {
    const w = window as unknown as { __durations: number[] }
    w.__durations = []
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) w.__durations.push(entry.duration)
    }).observe({ type: 'event', durationThreshold: 16, buffered: true } as PerformanceObserverInit)
  })
  await page.locator('.cm-lp-h2').first().click()
  await page.keyboard.press('End')
  await page.keyboard.type(' 성능 측정 입력 글자', { delay: 50 })
  await page.waitForTimeout(1_200)
  const durations = await page.evaluate(() => (window as unknown as { __durations: number[] }).__durations)
  expect(Math.max(0, ...durations)).toBeLessThanOrEqual(200)
  console.log(`입력 반응 최댓값: ${Math.max(0, ...durations)}ms`)
  // 전환 시간은 입력 반응과 따로 잰다(MEG-432 AC-6). 누른 때부터 본문이 그려진 화면이 나올 때까지다. 반영 목표는 2초(2026-11-30 사용자 결정 A안).
  await body(page).focus()
  await page.keyboard.type('\n## 반영 확인\n')
  const radios = page.getByRole('radiogroup', { name: '보기', exact: true })
  for (const round of [1, 2, 3]) {
    const started = Date.now()
    await radios.getByRole('radio', { name: '미리보기', exact: true }).check()
    await expect(preview(page).getByRole('heading', { name: '반영 확인' })).toBeVisible({ timeout: 2_000 })
    const shown = Date.now() - started
    const back = Date.now()
    await radios.getByRole('radio', { name: '편집', exact: true }).check()
    await expect(body(page)).toBeVisible()
    console.log(`전환 ${round}회: 미리보기 ${shown}ms, 편집 ${Date.now() - back}ms`)
  }
})

test('MEG-434 AC-7 표 10개가 든 27,463자 본문의 칸에서 입력 반응 시간이 200ms 이하다', async ({ page }) => {
  const rows = Array.from({ length: 10 }, (_, i) => `| 항목 ${i} | **굵게** 쓴 설명 | \`code\` |`).join('\n')
  const filler = '합성 문장입니다. '.repeat(200)
  const unit = `## 합성 제목\n\n| 이름 | 하는 일 | 비고 |\n| --- | --- | --- |\n${rows}\n\n${filler}\n\n`
  await setup(page, unit.repeat(10).slice(0, 27_463).replace(/\n\|[^\n]*$/, ''))
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.goto('/admin/notes/21')
  await page.locator('.cm-lp-tablebox td').nth(1).click()
  await expect(page.locator('.cm-lp-tablebox textarea')).toBeFocused()
  await page.evaluate(() => {
    const w = window as unknown as { __durations: number[] }
    w.__durations = []
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) w.__durations.push(entry.duration)
    }).observe({ type: 'event', durationThreshold: 16 } as PerformanceObserverInit)
  })
  for (let i = 0; i < 4; i += 1) {
    await page.keyboard.type(' 칸에 쓰는 글', { delay: 50 })
    await page.keyboard.press('Tab')
  }
  await page.waitForTimeout(1_200)
  const longest = Math.max(0, ...(await page.evaluate(() => (window as unknown as { __durations: number[] }).__durations)))
  console.log(`표 칸 입력 반응 최댓값: ${longest}ms`)
  expect(longest).toBeLessThanOrEqual(200)
})
