import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'

// MEG-374: PC 노트 목록(1024px 이상, MEG-398)의 왼쪽 사이드바. playwright.notes.config.ts(가짜 API 끔, 가이드 플래그 끔)에서 돈다.
// 가이드 영역이 있는 화면의 접기는 guides.spec.ts가 본다.
const subjects = [{ id: 1, name: '네트워크', note_count: 2 }, { id: 2, name: 'AI', note_count: 1 }, { id: 3, name: '빈 과목', note_count: 0 }]
const [network, ai] = subjects
const notes = [
  { id: 11, title: '합성 네트워크 노트', studied_on: '2026-10-14', subjects: [network] },
  { id: 12, title: '합성 AI 노트', studied_on: null, subjects: [ai] },
]
type Role = 'visitor' | 'member' | 'operator'

async function setup(page: Page, role: Role = 'visitor') {
  await page.route('**/api/me', (route) => route.fulfill({ json: role === 'visitor' ? { authenticated: false } : { authenticated: true, role, display_name: '합성 사용자' } }))
  await page.route(/\/api\/notes(\?.*)?$/, (route) => {
    const subject = new URL(route.request().url()).searchParams.get('subject_id')
    if (subject === '99') return route.fulfill({ status: 422, json: { error: { code: 'validation_failed', message: '합성 오류' } } })
    // 서버는 운영자가 아니면 공개 노트가 0개인 과목을 뺀다(backend/app/notes.py).
    return route.fulfill({ json: { subjects: role === 'operator' ? subjects : subjects.filter((item) => item.note_count > 0), notes: subject ? notes.filter((note) => note.subjects.some((s) => String(s.id) === subject)) : notes } })
  })
}

const sidebar = (page: Page) => page.getByRole('complementary', { name: '사이드바' })
const toggle = (page: Page) => page.getByRole('button', { name: '사이드바', exact: true })
const list = (page: Page) => page.getByRole('region', { name: '노트 목록' })
const heading = (page: Page) => page.getByRole('heading', { level: 1 })
const quiz = (page: Page, role: Role = 'visitor') => page.getByRole(role === 'visitor' ? 'button' : 'link', { name: '오늘의 퀴즈' })
const noOverflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)

for (const width of [1024, 1110, 1200, 1520]) {
  test(`AC-1 ${width}px: 사이드바 248px과 목록이 나란히 놓이고 접으면 목록이 가운데로 온다`, async ({ page }) => {
    await setup(page)
    await page.setViewportSize({ width, height: 900 })
    await page.goto('/')
    await expect(list(page).getByRole('link')).toHaveCount(2)
    const client = await page.evaluate(() => document.documentElement.clientWidth)
    const side = (await sidebar(page).boundingBox())!
    const main = (await page.getByRole('main').boundingBox())!
    const button = await toggle(page).boundingBox()
    // 사이드바는 창 왼쪽 끝에 붙고 화면 아래까지 이어진다. 목록은 창 가운데, 좁으면 사이드바에서 48px 떨어진다(MEG-380).
    expect(side.x).toBe(0)
    expect(side.width).toBe(248)
    expect(side.y + side.height).toBeGreaterThanOrEqual(899)
    const left = Math.max(296, (client - 800) / 2)
    expect(main.width).toBe(Math.min(800, client - left - 24))
    expect(Math.abs(main.x - left)).toBeLessThanOrEqual(1)
    expect(await noOverflow(page)).toBe(true)
    await toggle(page).click()
    await expect(sidebar(page)).toBeHidden()
    await expect.poll(async () => (await page.getByRole('main').boundingBox())!.width).toBe(800)
    await expect.poll(async () => Math.abs((await page.getByRole('main').boundingBox())!.x - (client - 800) / 2)).toBeLessThanOrEqual(1)
    expect(await toggle(page).boundingBox()).toEqual(button)
    expect(await noOverflow(page)).toBe(true)
  })
}

for (const width of [390, 1023]) {
  test(`AC-1 ${width}px: 사이드바와 접기 버튼이 없고 과목 칩 배치 그대로다(접은 상태를 기억해도)`, async ({ page }) => {
    await setup(page)
    await page.addInitScript(() => localStorage.setItem('note-list.sidebar', 'closed'))
    await page.setViewportSize({ width, height: 900 })
    await page.goto('/')
    await expect(list(page).getByRole('link')).toHaveCount(2)
    await expect(toggle(page)).toHaveCount(0)
    await expect(sidebar(page)).toHaveCount(0)
    await expect(heading(page)).toHaveText('과목')
    await expect(page.getByRole('group', { name: '과목 선택' }).getByRole('button')).toHaveCount(3)
    await expect(quiz(page)).toHaveCount(1)
    expect(await noOverflow(page)).toBe(true)
  })
}

test.describe('1280px', () => {
  test.use({ viewport: { width: 1280, height: 900 } })

  test('AC-2 과목을 고르면 주소·제목·목록·고른 표시가 함께 바뀌고 뒤로 가기로 돌아온다', async ({ page }) => {
    await setup(page)
    await page.goto('/')
    await expect(heading(page)).toHaveText('전체 노트')
    const nav = page.getByRole('navigation', { name: '과목' })
    await expect(nav.getByRole('link')).toHaveText(['전체', '네트워크2개', 'AI1개'])
    await expect(nav.getByRole('link', { name: '전체' })).toHaveAttribute('aria-current', 'true')
    await nav.getByRole('link', { name: /^AI/ }).click()
    await expect(page).toHaveURL(/\?subject_id=2$/)
    await expect(heading(page)).toHaveText('AI')
    await expect(list(page).getByRole('link')).toHaveCount(1)
    await expect(nav.locator('[aria-current]')).toHaveText('AI1개')
    await page.goBack()
    await expect(heading(page)).toHaveText('전체 노트')
    await expect(list(page).getByRole('link')).toHaveCount(2)
  })

  test('AC-3 키보드로 접고 펴며, 새로 고쳐도 접은 상태로 시작한다', async ({ page }) => {
    await setup(page)
    await page.goto('/')
    await expect(toggle(page)).toHaveAttribute('aria-expanded', 'true')
    await page.keyboard.press('Tab')
    await expect(toggle(page)).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(toggle(page)).toHaveAttribute('aria-expanded', 'false')
    await expect(toggle(page)).toBeFocused()
    await expect(sidebar(page)).toBeHidden()
    await page.reload()
    await expect(list(page).getByRole('link')).toHaveCount(2)
    await expect(toggle(page)).toHaveAttribute('aria-expanded', 'false')
    await expect(sidebar(page)).toBeHidden()
    await toggle(page).focus()
    await page.keyboard.press('Space')
    await expect(sidebar(page)).toBeVisible()
    await page.reload()
    await expect(sidebar(page)).toBeVisible()
  })

  test('AC-3 저장소가 막혀 있어도 펼쳐서 시작하고, 접은 상태는 이 탭 안에서 남는다', async ({ page }) => {
    await setup(page, 'member')
    await page.addInitScript(() => {
      Storage.prototype.getItem = () => { throw new Error('막힘') }
      Storage.prototype.setItem = () => { throw new Error('막힘') }
    })
    await page.goto('/')
    await expect(sidebar(page)).toBeVisible()
    await toggle(page).click()
    await expect(sidebar(page)).toBeHidden()
    await page.getByRole('link', { name: '오늘의 퀴즈' }).click()
    await expect(page).not.toHaveURL(/\/$/)
    await page.goBack()
    await expect(toggle(page)).toHaveAttribute('aria-expanded', 'false')
  })

  test('AC-4 접은 상태의 빈 과목과 잘못된 과목에서 전체 노트로 돌아간다', async ({ page }) => {
    await setup(page)
    await page.addInitScript(() => localStorage.setItem('note-list.sidebar', 'closed'))
    const showAll = page.getByRole('button', { name: '전체 노트 보기' })
    for (const [id, message] of [['3', '이 과목에는 노트가 없어요.'], ['99', '과목을 확인할 수 없어요']]) {
      await page.goto(`/?subject_id=${id}`)
      await expect(list(page)).toContainText(message)
      await expect(heading(page)).toHaveText('노트 목록') // 서버가 이름을 주지 않는 과목
      await showAll.press('Enter')
      await expect(heading(page)).toBeFocused()
      await expect(heading(page)).toHaveText('전체 노트')
      await expect(list(page).getByRole('link')).toHaveCount(2)
      await expect(showAll).toHaveCount(0)
    }
    // 펼친 상태에는 사이드바의 '전체'가 있어 따로 두지 않는다
    await toggle(page).click()
    await page.goto('/?subject_id=3')
    await toggle(page).click()
    await expect(list(page)).toContainText('이 과목에는 노트가 없어요.')
    await expect(showAll).toHaveCount(0)
  })

  test('AC-5 비로그인: 과목과 목록이 보이고 즐겨찾기는 없으며, 퀴즈는 접든 펴든 로그인 안내를 연다', async ({ page }) => {
    await setup(page)
    await page.goto('/')
    await expect(list(page).getByRole('link')).toHaveCount(2)
    await expect(sidebar(page).getByRole('link')).toHaveCount(3)
    await expect(sidebar(page).getByText('즐겨찾기')).toHaveCount(0)
    for (const closed of [false, true]) {
      if (closed) await toggle(page).click()
      await expect(quiz(page)).toHaveCount(1)
      await quiz(page).click()
      const dialog = page.getByRole('dialog', { name: '로그인이 필요해요' })
      await expect(dialog).toBeVisible()
      await page.keyboard.press('Escape')
      await expect(dialog).toHaveCount(0)
      await expect(quiz(page)).toBeFocused()
    }
  })

  test('AC-4 운영자가 연 빈 과목은 이름이 큰 제목으로 보인다', async ({ page }) => {
    await setup(page, 'operator')
    await page.goto('/?subject_id=3')
    await expect(heading(page)).toHaveText('빈 과목')
    await expect(list(page)).toContainText('이 과목에는 노트가 없어요.')
  })

  test('접은 상태에서 긴 과목 이름이 오늘의 퀴즈와 겹치지 않고, 과목을 골라도 다른 주소 인자는 남는다', async ({ page }) => {
    await setup(page)
    const long = { id: 7, name: '아주 긴 과목 이름 '.repeat(10).trim(), note_count: 1 }
    await page.route(/\/api\/notes(\?.*)?$/, (route) => route.fulfill({ json: { subjects: [long], notes: [{ ...notes[0], subjects: [long] }] } }))
    await page.goto('/?keep=1')
    await sidebar(page).getByRole('link', { name: /긴 과목/ }).click()
    await expect(page).toHaveURL(/\?keep=1&subject_id=7$/)
    await toggle(page).click()
    const title = (await heading(page).boundingBox())!
    const link = (await page.getByRole('main').getByRole('button', { name: '오늘의 퀴즈' }).boundingBox())!
    expect(title.height).toBeGreaterThan(50) // 두 줄 이상이어야 겹침을 볼 수 있다
    expect(title.x + title.width).toBeLessThanOrEqual(link.x)
    expect(await noOverflow(page)).toBe(true)
  })

  test('AC-1 창을 1023px로 줄였다가 1024px로 늘리면 배치만 바뀌고 고른 과목과 접은 상태는 남는다', async ({ page }) => {
    await setup(page)
    await page.goto('/?subject_id=2')
    await toggle(page).click()
    await page.mouse.move(700, 500) // 다시 나온 버튼 위에 마우스가 있으면 떠서 나온다(MEG-398)
    await page.setViewportSize({ width: 1023, height: 900 })
    await expect(toggle(page)).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'AI', exact: true })).toHaveAttribute('aria-pressed', 'true')
    await page.setViewportSize({ width: 1024, height: 900 })
    await expect(toggle(page)).toHaveAttribute('aria-expanded', 'false')
    await expect(sidebar(page)).toBeHidden()
    await expect(heading(page)).toHaveText('AI')
  })

  test('AC-5 운영자: 계정 버튼과 접기 버튼이 함께 있고 퀴즈는 링크다', async ({ page }) => {
    await setup(page, 'operator')
    await page.goto('/')
    await expect(page.getByRole('banner').getByRole('button', { name: '내 계정(운영자)' })).toBeVisible()
    await expect(toggle(page)).toBeVisible()
    await expect(sidebar(page).getByRole('link', { name: '오늘의 퀴즈' })).toBeVisible()
    await toggle(page).click()
    await expect(page.getByRole('main').getByRole('link', { name: '오늘의 퀴즈' })).toBeVisible()
  })
})
