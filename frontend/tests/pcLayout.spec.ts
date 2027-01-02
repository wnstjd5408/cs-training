import { expect, test } from '@playwright/test'
import type { Locator, Page } from '@playwright/test'

// MEG-144 PC 배치(1024px 이상). playwright.config.ts가 VITE_API_MOCK=true로 서버를 띄우므로 가짜 응답(방문자, E05 예시 1)으로 시험한다.
// 기본 뷰포트는 390×844(설정)라, PC 시험은 폭을 따로 지정한다. 실제 Windows 브라우저와의 대조(AC-6)는 구현 뒤에 따로 한다.
const PC = { width: 1280, height: 800 }
const appName = (page: Page) => page.getByRole('banner').getByText('CS 학습 노트', { exact: true })
const backLink = (page: Page) => page.getByRole('banner').getByRole('link', { name: '목록' })

// 스크롤바가 자리를 차지하는 환경에서도 맞도록 화면의 실제 가용 폭을 기준으로 한다
const clientWidth = (page: Page) => page.evaluate(() => document.documentElement.clientWidth)

async function box(locator: Locator) {
  const result = await locator.boundingBox()
  if (!result) throw new Error('보이지 않는 요소다')
  return result
}

test.describe('1280px(PC)', () => {
  test.use({ viewport: PC })

  test('AC-1 노트 읽기: 본문 열이 최대 640px로 용어 설명 자리(오른쪽 480px)를 뺀 영역의 가운데에 놓인다(MEG-372, 사이드바를 접었을 때)', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('note-list.sidebar', 'closed'))
    await page.goto('/notes/11')
    const article = page.locator('article')
    await expect(article).toBeVisible()
    const rect = await box(article)
    expect(Math.round(rect.width)).toBe(640)
    expect(Math.abs(rect.x - ((await clientWidth(page)) - 480 - rect.width) / 2)).toBeLessThanOrEqual(2) // 1280px 화면에서 x 80~720
  })

  test('노트 읽기 헤더는 화면 전체 폭이고 왼쪽에 앱 이름과 "목록"을 함께 둔다', async ({ page }) => {
    await page.goto('/notes/11')
    await expect(appName(page)).toBeVisible()
    await expect(backLink(page)).toBeVisible()
    const header = await box(page.getByRole('banner'))
    expect(Math.round(header.width)).toBe(await clientWidth(page))
    expect((await box(appName(page))).x).toBeLessThan(100) // 왼쪽에는 사이드바 버튼(44px)만 있다(MEG-398)
    // 앱 이름이 "목록"보다 왼쪽에 있다
    expect((await box(appName(page))).x).toBeLessThan((await box(backLink(page))).x)
    await expect(page.getByRole('banner').getByRole('link', { name: '로그인' })).toBeVisible()
  })

  // 노트 목록의 배치(사이드바, 1024px 미만의 과목 칩)는 noteListSidebar.spec.ts가 본다(MEG-374·MEG-398).
})

test.describe('1023px(모바일 경계)와 1024px(PC 시작)', () => {
  test('1023px에서는 기존 모바일 배치다(헤더에 "목록"만, 본문 열이 화면을 채움)', async ({ page }) => {
    await page.setViewportSize({ width: 1023, height: 800 })
    await page.goto('/notes/11')
    await expect(page.locator('article')).toBeVisible()
    await expect(backLink(page)).toBeVisible()
    await expect(appName(page)).toBeHidden()
    const article = await box(page.locator('article'))
    expect(Math.round(article.width)).toBeLessThanOrEqual(560 - 32) // 기존 560px 열에서 좌우 여백 16px씩
  })

  test('1024px부터 PC 배치다(헤더에 앱 이름과 "목록", 본문 열 640px)', async ({ page }) => {
    await page.setViewportSize({ width: 1024, height: 800 })
    await page.goto('/notes/11')
    await expect(page.locator('article')).toBeVisible()
    await expect(appName(page)).toBeVisible()
    await expect(backLink(page)).toBeVisible()
    const article = await box(page.locator('article'))
    expect(Math.round(article.width)).toBe(640)
  })
})

test.describe('다른 화면은 PC 폭에서도 기존 헤더를 유지한다', () => {
  test.use({ viewport: PC })

  test('로그인 화면의 헤더는 PC 폭에서도 560px 열 안의 기존 앱 이름 헤더 그대로다', async ({ page }) => {
    await page.goto('/login')
    await expect(page.getByRole('banner').getByText('CS 학습 노트', { exact: true })).toBeVisible() // 로그인 화면은 앱 이름 헤더 그대로
    const header = await box(page.getByRole('banner'))
    expect(Math.round(header.width)).toBeLessThanOrEqual(560) // 로그인 화면은 560px 열 안에 머문다
  })
})
