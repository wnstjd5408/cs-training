import { expect, test } from '@playwright/test'
import type { Page, Route } from '@playwright/test'
import { goInApp } from './inApp.ts'

// MEG-380 즐겨찾기 목록(E33): PC 사이드바와 전체 목록 화면. playwright.notes.config.ts(가짜 API 끔)에서 합성 HTTP 응답으로 돈다.
// 번호는 MEG-380 이슈의 AC다. 실제 서버의 정렬·조인·권한은 백엔드 시험이 본다.
type Role = 'visitor' | 'member'
type Term = { id: number; label: string }
const LABELS = ['TLS', 'CORS', 'DNS', '공개키', '캐시', '세션', '인덱스']
const TERMS: Term[] = LABELS.map((label, index) => ({ id: index + 1, label }))
const at = (index: number) => `2026-12-${String(29 - index).padStart(2, '0')}T15:30:00Z` // 한국 시각으로는 다음 날이다
const error = (code: string) => ({ error: { code, message: '합성 오류', request_id: 'r' } })

// 서버 상태를 흉내 낸다. list·save를 바꾸면 그 요청의 응답을 시험이 직접 정한다.
class Server {
  role: Role = 'member'
  terms = [...TERMS]
  deleted = new Set<number>()
  calls: string[] = []
  meStatus = 200
  list: ((route: Route, count: number) => Promise<void> | void) | null = null
  save: ((route: Route) => Promise<void> | void) | null = null
  body = () => ({ favorites: this.terms.filter((term) => !this.deleted.has(term.id)).map((term, index) => ({ term, favorited_at: at(index) })) })
  count = (call: string) => this.calls.filter((item) => item === call).length

  async attach(page: Page) {
    await page.route((url) => url.pathname.startsWith('/api/'), async (route) => {
      const request = route.request()
      const path = new URL(request.url()).pathname
      const call = `${request.method()} ${path}`
      this.calls.push(call)
      if (path === '/api/me') {
        if (this.meStatus !== 200) return route.fulfill({ status: this.meStatus, json: error('service_unavailable') })
        return route.fulfill({ json: this.role === 'visitor' ? { authenticated: false } : { authenticated: true, role: this.role, display_name: '합성 사용자' } })
      }
      if (path === '/api/notes') return route.fulfill({ json: { subjects: [{ id: 1, name: '네트워크', note_count: 1 }], notes: [{ id: 11, title: '합성 노트', studied_on: '2026-10-14', subjects: [{ id: 1, name: '네트워크' }] }] } })
      if (path === '/api/auth/logout') { this.role = 'visitor'; return route.fulfill({ status: 204 }) }
      if (path === '/api/term-views') return route.fulfill({ json: { recorded: true } })
      if (path === '/api/note-favorites') return this.role === 'visitor' ? route.fulfill({ status: 401, json: error('login_required') }) : route.fulfill({ json: { notes: [] } })
      if (path === '/api/favorites') {
        if (this.list) return this.list(route, this.count(call))
        return this.role === 'visitor' ? route.fulfill({ status: 401, json: error('login_required') }) : route.fulfill({ json: this.body() })
      }
      const id = Number(path.split('/').at(-1))
      const term = TERMS.find((item) => item.id === id)
      if (call.startsWith('GET /api/glossary/') && term) {
        if (this.deleted.has(id)) return route.fulfill({ status: 404, json: error('not_found') })
        return route.fulfill({ json: { term: { ...term, key: term.label }, body_markdown: `${term.label} 합성 설명`, images: [], is_favorite: this.terms.some((item) => item.id === id) } })
      }
      if (call.startsWith('PUT /api/favorites/') && term) {
        if (this.save) return this.save(route)
        return this.store(route)
      }
      return route.fulfill({ status: 404, json: error('not_found') })
    })
  }

  store(route: Route) {
    const id = Number(new URL(route.request().url()).pathname.split('/').at(-1))
    const favorited = (route.request().postDataJSON() as { favorited: boolean }).favorited
    this.terms = this.terms.filter((item) => item.id !== id)
    if (favorited) this.terms.unshift(TERMS[id - 1])
    return route.fulfill({ json: { term_id: id, is_favorite: favorited } })
  }
}

const sidebar = (page: Page) => page.getByRole('complementary', { name: '사이드바' })
const fold = (page: Page) => sidebar(page).getByRole('button', { name: '즐겨찾기', exact: true })
const rows = (page: Page) => page.locator('[data-favorite-term]')
const row = (page: Page, label: string) => rows(page).filter({ hasText: label })
const sheet = (page: Page, label: string) => page.getByRole('dialog', { name: label })
const loginDialog = (page: Page) => page.getByRole('dialog', { name: '로그인이 필요해요' })
const title = (page: Page) => page.getByRole('heading', { level: 1 })
const toggleFavorite = (page: Page, pressed: boolean) => page.getByRole('dialog').getByRole('button', { name: pressed ? '즐겨찾기함' : '즐겨찾기', exact: true })
const noOverflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)
// 응답을 시험이 정한 때까지 붙잡는다.
function gate() {
  let open = () => {}
  const opened = new Promise<void>((resolve) => { open = resolve })
  return { opened, open }
}

async function start(page: Page, path = '/', change: (server: Server) => void = () => {}) {
  const server = new Server()
  change(server)
  await server.attach(page)
  await page.goto(path)
  return server
}
async function unfold(page: Page, count = 5) {
  await fold(page).click()
  await expect(rows(page)).toHaveCount(count)
}
async function openRow(page: Page, label: string) {
  await row(page, label).click()
  await expect(sheet(page, label).getByText(`${label} 합성 설명`)).toBeVisible()
}
async function logout(page: Page) {
  await page.getByRole('button', { name: '내 계정' }).click()
  await page.getByRole('menuitem', { name: '로그아웃' }).click()
}

test.describe('PC 사이드바', () => {
  test.use({ viewport: { width: 1520, height: 900 } })

  test('AC-1 오늘의 퀴즈 바로 아래에 접힌 채 있고, 펼치면 최근 5개와 모두 보기가 나온다', async ({ page }) => {
    const server = await start(page)
    await expect(fold(page)).toHaveAttribute('aria-expanded', 'false')
    expect(server.count('GET /api/favorites')).toBe(0) // 펼치기 전에는 부르지 않는다
    const quiz = (await sidebar(page).getByRole('link', { name: '오늘의 퀴즈' }).boundingBox())!
    const button = (await fold(page).boundingBox())!
    expect(button.y).toBe(quiz.y + quiz.height)
    expect(button.height).toBe(36)
    await unfold(page)
    await expect(rows(page)).toHaveText(LABELS.slice(0, 5))
    await sidebar(page).getByRole('link', { name: '7개 모두 보기' }).click()
    await expect(page).toHaveURL(/\/favorites$/)
    await expect(rows(page)).toHaveCount(7)
    await page.goBack()
    await expect(fold(page)).toHaveAttribute('aria-expanded', 'false')
  })

  test('AC-1 5개 이하면 모두 보기가 없다', async ({ page }) => {
    await start(page, '/', (server) => { server.terms = TERMS.slice(0, 5) })
    await unfold(page)
    await expect(sidebar(page).getByRole('link', { name: /모두 보기/ })).toHaveCount(0)
  })

  for (const width of [1200, 1520, 1920]) {
    test(`AC-3·AC-10 ${width}px: 용어를 누르면 오른쪽 패널이 열리고 사이드바와 목록의 왼쪽 선은 그대로다`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 })
      const server = await start(page)
      await unfold(page)
      const main = page.getByRole('main')
      const before = (await main.boundingBox())!
      const rowBefore = (await row(page, 'CORS').boundingBox())!
      await openRow(page, 'CORS')
      const panel = (await sheet(page, 'CORS').boundingBox())!
      const after = (await main.boundingBox())!
      expect(panel.width).toBe(480)
      expect(after.x).toBe(before.x)
      expect(after.x + after.width).toBeLessThanOrEqual(panel.x - 23)
      expect((await row(page, 'CORS').boundingBox())!).toEqual(rowBefore)
      await expect(row(page, 'CORS')).toHaveAttribute('aria-expanded', 'true')
      expect(await noOverflow(page)).toBe(true)
      await expect(page).toHaveURL(/\/$/)
      // AC-9 설명을 열면 열람이 한 번 기록된다
      await expect.poll(() => server.count('POST /api/term-views')).toBe(1)
      await page.keyboard.press('Escape')
      await expect(row(page, 'CORS')).toBeFocused()
      await expect(row(page, 'CORS')).toHaveAttribute('aria-expanded', 'false')
      expect((await main.boundingBox())!).toEqual(before)
    })
  }

  test('AC-4 해제하면 빠지고 여섯 번째가 올라오며, 설명은 열려 있고, 다시 추가하면 맨 위로 온다', async ({ page }) => {
    await start(page)
    await unfold(page)
    await openRow(page, 'CORS')
    await toggleFavorite(page, true).click()
    await expect(rows(page)).toHaveText(['TLS', 'DNS', '공개키', '캐시', '세션'])
    await expect(sidebar(page).getByRole('link', { name: '6개 모두 보기' })).toBeVisible()
    await expect(sheet(page, 'CORS')).toBeVisible()
    await toggleFavorite(page, false).click()
    await expect(rows(page)).toHaveText(['CORS', 'TLS', 'DNS', '공개키', '캐시'])
    await toggleFavorite(page, true).click()
    await expect(row(page, 'CORS')).toHaveCount(0)
    // 닫으면 누른 용어가 없으므로 다음 용어로 간다
    await page.keyboard.press('Escape')
    await expect(row(page, 'DNS')).toBeFocused()
    await page.reload()
    await unfold(page)
    await expect(row(page, 'CORS')).toHaveCount(0)
  })

  test('AC-3 하나뿐인 용어를 해제하고 닫으면 즐겨찾기 줄로, 접은 뒤 닫으면 접은 버튼으로 포커스가 간다', async ({ page }) => {
    await start(page, '/', (server) => { server.terms = [TERMS[0]] })
    await unfold(page, 1)
    await openRow(page, 'TLS')
    await fold(page).click()
    await page.getByRole('button', { name: '닫기' }).click()
    await expect(fold(page)).toBeFocused()
    await unfold(page, 1)
    await openRow(page, 'TLS')
    const toggle = page.getByRole('button', { name: '사이드바', exact: true })
    await toggle.click()
    await page.getByRole('button', { name: '닫기' }).click()
    await expect(toggle).toBeFocused()
    await toggle.click()
    await openRow(page, 'TLS')
    await toggleFavorite(page, true).click()
    await expect(sidebar(page)).toContainText('아직 즐겨찾기한 용어가 없어요')
    await page.keyboard.press('Escape')
    await expect(fold(page)).toBeFocused()
  })

  test('AC-4 해제하자마자 설명을 닫아도 목록에서 빠지고, 먼저 보낸 목록 응답이 늦게 와도 되살아나지 않는다', async ({ page }) => {
    const saving = gate()
    const oldList = gate()
    const server = await start(page)
    await unfold(page)
    await openRow(page, 'CORS')
    server.save = async (route) => { await saving.opened; await server.store(route) }
    await toggleFavorite(page, true).click()
    await page.keyboard.press('Escape')
    await expect(sheet(page, 'CORS')).toBeHidden()
    await expect(row(page, 'CORS')).toBeFocused()
    // 접었다 펴서 옛 상태의 목록 요청을 하나 띄워 둔다
    const old = server.body()
    server.list = async (route, count) => {
      if (count === 2) { await oldList.opened; return route.fulfill({ json: old }) }
      return route.fulfill({ json: server.body() })
    }
    await fold(page).click()
    await fold(page).click()
    await expect.poll(() => server.count('GET /api/favorites')).toBe(2)
    await row(page, 'CORS').focus()
    saving.open()
    await expect.poll(() => server.count('GET /api/favorites')).toBe(3)
    await expect(row(page, 'CORS')).toHaveCount(0)
    const late = page.waitForResponse((response) => response.url().endsWith('/api/favorites'))
    oldList.open()
    await late
    await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 50)))
    await expect(rows(page)).toHaveText(['TLS', 'DNS', '공개키', '캐시', '세션'])
  })

  test('AC-3 해제하자마자 닫아 누른 용어로 돌아간 뒤 그 줄이 빠지면 다음 용어로 포커스가 간다', async ({ page }) => {
    const saving = gate()
    const server = await start(page)
    await unfold(page)
    await openRow(page, 'CORS')
    server.save = async (route) => { await saving.opened; await server.store(route) }
    await toggleFavorite(page, true).click()
    await page.keyboard.press('Escape')
    await expect(row(page, 'CORS')).toBeFocused()
    saving.open()
    await expect(row(page, 'CORS')).toHaveCount(0)
    await expect(row(page, 'DNS')).toBeFocused()
  })

  test('AC-3 설명을 연 채 창을 1200px보다 줄이면 사이드바가 잠시 접히고 목록이 왼쪽 24px부터 놓이며, 닫으면 돌아와 누른 용어로 포커스가 간다', async ({ page }) => {
    await start(page)
    await unfold(page)
    await openRow(page, 'CORS')
    await page.setViewportSize({ width: 1100, height: 500 })
    await expect(sheet(page, 'CORS')).toBeVisible()
    await expect(page.getByRole('banner')).toHaveCSS('position', 'sticky')
    await expect(sidebar(page)).toBeHidden()
    const main = (await page.getByRole('main').boundingBox())!
    expect(main.x).toBe(24)
    expect(main.x + main.width).toBeLessThanOrEqual((await sheet(page, 'CORS').boundingBox())!.x)
    await page.keyboard.press('Escape')
    await expect(sidebar(page)).toBeVisible()
    await expect(row(page, 'CORS')).toBeFocused()
  })

  test('AC-4 저장에 실패하면 목록이 그대로고, 저장된 뒤 응답만 실패했으면 서버 상태에 맞춘다', async ({ page }) => {
    const server = await start(page)
    await unfold(page)
    await openRow(page, 'CORS')
    server.save = (route) => route.fulfill({ status: 429, json: error('rate_limited') })
    await toggleFavorite(page, true).click()
    await expect(page.getByText('즐겨찾기를 저장하지 못했어요')).toBeVisible()
    await expect(rows(page)).toHaveText(LABELS.slice(0, 5))
    expect(server.count('GET /api/favorites')).toBe(1)
    // 목록까지 실패해도 보던 목록을 오류로 바꾸지 않는다
    server.save = (route) => route.abort()
    server.list = (route) => route.abort()
    await toggleFavorite(page, true).click()
    await expect.poll(() => server.count('GET /api/favorites')).toBe(2)
    await expect(rows(page)).toHaveText(LABELS.slice(0, 5))
    await expect(sidebar(page).getByRole('alert')).toHaveCount(0)
    server.list = null
    server.save = (route) => { server.terms = server.terms.filter((term) => term.id !== 2); return route.fulfill({ status: 503, json: error('service_unavailable') }) }
    await toggleFavorite(page, true).click()
    await expect(rows(page)).toHaveText(['TLS', 'DNS', '공개키', '캐시', '세션'])
  })

  test('AC-8 연 뒤에 삭제된 용어를 해제하면(E08 404) 목록에서 빠진다', async ({ page }) => {
    const server = await start(page)
    await unfold(page)
    await openRow(page, 'CORS')
    server.deleted.add(2)
    server.save = (route) => route.fulfill({ status: 404, json: error('not_found') })
    await toggleFavorite(page, true).click()
    await expect(rows(page)).toHaveText(['TLS', 'DNS', '공개키', '캐시', '세션'])
  })

  test('점검 중에 사이드바에서 펼쳐도 보던 노트 목록은 그대로다', async ({ page }) => {
    await start(page, '/', (item) => { item.list = (route) => route.fulfill({ status: 503, json: error('maintenance') }) })
    await expect(page.getByRole('link', { name: /합성 노트/ })).toBeVisible()
    await fold(page).click()
    await expect(sidebar(page).getByRole('alert')).toContainText('즐겨찾기를 불러오지 못했어요')
    await expect(page.getByRole('link', { name: /합성 노트/ })).toBeVisible()
  })

  test('AC-4 저장은 됐는데 목록을 다시 받지 못하면 해제한 용어를 빼고 다시 시도를 보인다', async ({ page }) => {
    const server = await start(page)
    await unfold(page)
    await openRow(page, 'CORS')
    server.list = (route) => route.fulfill({ status: 500, json: error('internal') })
    await toggleFavorite(page, true).click()
    await expect(sidebar(page).getByRole('alert')).toContainText('즐겨찾기를 불러오지 못했어요')
    await expect(row(page, 'CORS')).toHaveCount(0)
    await expect(row(page, 'TLS')).toHaveCount(1)
  })

  test('AC-5 비로그인: 사이드바에도 접은 자리에도 즐겨찾기가 없고 부르지도 않는다', async ({ page }) => {
    const server = await start(page, '/', (item) => { item.role = 'visitor' })
    await expect(sidebar(page).getByRole('button', { name: '오늘의 퀴즈' })).toBeVisible()
    await expect(sidebar(page).getByText('즐겨찾기')).toHaveCount(0)
    await page.getByRole('button', { name: '사이드바', exact: true }).click()
    await expect(page.getByRole('main').getByRole('button', { name: '오늘의 퀴즈' })).toBeVisible()
    await expect(page.getByRole('main').getByText('즐겨찾기')).toHaveCount(0)
    expect(server.count('GET /api/favorites')).toBe(0)
  })

  test('AC-6 로그아웃하면 확인(E03)이 실패해도 목록과 설명이 바로 비고, 늦게 온 응답이 나타나지 않는다', async ({ page }) => {
    const held = gate()
    const server = await start(page)
    await unfold(page)
    await openRow(page, 'CORS')
    const old = server.body()
    server.list = async (route) => { await held.opened; await route.fulfill({ json: old }) }
    await fold(page).click()
    await fold(page).click()
    await expect.poll(() => server.count('GET /api/favorites')).toBe(2)
    server.meStatus = 503
    await logout(page)
    await expect(rows(page)).toHaveCount(0)
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await expect(fold(page)).toHaveAttribute('aria-expanded', 'false')
    await expect(fold(page)).not.toBeFocused() // 계정 메뉴에 남은 안내에서 포커스를 빼앗지 않는다
    expect(await page.evaluate(() => document.activeElement !== document.body)).toBe(true)
    const late = page.waitForResponse((response) => response.url().endsWith('/api/favorites'))
    held.open()
    await late
    await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 50)))
    await expect(rows(page)).toHaveCount(0)
    await expect(page.getByText('CORS')).toHaveCount(0)
  })

  for (const from of ['목록', '저장'] as const) {
    test(`AC-6 ${from} 요청이 401이면 설명을 닫고 목록을 비운 뒤 로그인 안내를 연다`, async ({ page }) => {
      const server = await start(page)
      await unfold(page)
      await openRow(page, 'CORS')
      const reject = (route: Route) => route.fulfill({ status: 401, json: error('login_required') })
      if (from === '저장') {
        server.save = reject
        await toggleFavorite(page, true).click()
      } else {
        server.list = reject
        await fold(page).click()
        await fold(page).click()
      }
      await expect(loginDialog(page)).toBeVisible()
      await expect(page.getByRole('dialog')).toHaveCount(1)
      await expect(rows(page)).toHaveCount(0)
      await expect(fold(page)).toHaveCount(0)
      await page.keyboard.press('Escape')
      await expect(loginDialog(page)).toBeHidden()
      expect(await page.evaluate(() => document.activeElement !== document.body)).toBe(true)
    })
  }

  test('AC-7 불러오는 중·오류·다시 시도·빈 목록', async ({ page }) => {
    const held = gate()
    const server = await start(page, '/', (item) => {
      item.terms = []
      item.list = async (route) => { await held.opened; await route.fulfill({ status: 500, json: error('internal') }) }
    })
    await fold(page).click()
    await expect(sidebar(page).getByRole('status').filter({ hasText: '즐겨찾기를 불러오는 중이에요' })).toBeVisible()
    held.open()
    await expect(sidebar(page).getByRole('alert')).toContainText('즐겨찾기를 불러오지 못했어요')
    server.list = null
    await sidebar(page).getByRole('button', { name: '다시 시도' }).click()
    await expect(sidebar(page)).toContainText('아직 즐겨찾기한 용어가 없어요')
    await expect(sidebar(page)).toContainText('노트에서 용어를 누른 뒤 ‘즐겨찾기’를 누르면 여기에 모여요.')
    await expect(fold(page)).toBeFocused()
  })

  test('AC-8 목록을 연 뒤 설명이 삭제된 용어는 안내가 나오고, 닫으면 빠지며 다음 용어로 포커스가 간다', async ({ page }) => {
    const server = await start(page)
    await unfold(page)
    server.deleted.add(2)
    await row(page, 'CORS').click()
    await expect(sheet(page, 'CORS')).toContainText('설명을 찾을 수 없어요')
    await expect(row(page, 'CORS')).toHaveCount(1)
    await page.keyboard.press('Escape')
    await expect(row(page, 'CORS')).toHaveCount(0)
    await expect(row(page, 'DNS')).toBeFocused()
    await expect(sidebar(page).getByRole('link', { name: '6개 모두 보기' })).toBeVisible()
    expect(server.count('POST /api/term-views')).toBe(0)
  })

  test('AC-8 삭제 안내를 닫지 않고 다른 용어를 눌러도 삭제된 용어는 목록에서 빠진다', async ({ page }) => {
    const server = await start(page)
    await unfold(page)
    server.deleted.add(2)
    await row(page, 'CORS').click()
    await expect(sheet(page, 'CORS')).toContainText('설명을 찾을 수 없어요')
    await openRow(page, 'DNS')
    await expect(row(page, 'CORS')).toHaveCount(0)
    await expect(sidebar(page).getByRole('link', { name: '6개 모두 보기' })).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(row(page, 'DNS')).toBeFocused()
  })

  test('AC-2 사이드바를 접으면 오늘의 퀴즈 옆 링크로 전체 목록에 간다', async ({ page }) => {
    await start(page)
    await page.getByRole('button', { name: '사이드바', exact: true }).click()
    await expect(page.getByRole('main').getByRole('link', { name: '오늘의 퀴즈' })).toBeVisible()
    await page.getByRole('main').getByRole('link', { name: '즐겨찾기' }).click()
    await expect(title(page)).toHaveText('즐겨찾기')
  })

  test('긴 용어는 줄을 바꾸고 가로로 넘치지 않는다', async ({ page }) => {
    const long = { id: 1, label: 'AVeryLongSyntheticTermNameWithoutAnySpaces아주긴용어'.repeat(2) }
    await start(page, '/', (server) => { server.terms = [long, TERMS[1]] })
    await unfold(page, 2)
    const first = (await rows(page).nth(0).boundingBox())!
    expect(first.height).toBeGreaterThan(50)
    expect(first.x + first.width).toBeLessThanOrEqual(248)
    expect((await rows(page).nth(1).boundingBox())!.y).toBeGreaterThanOrEqual(first.y + first.height)
    expect(await noOverflow(page)).toBe(true)
  })
})

for (const width of [390, 1100]) {
  test(`AC-2·AC-10 ${width}px: 오늘의 퀴즈 옆 링크로 전체 목록에 가서 최신순으로 모두 본다`, async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('note-list.sidebar', 'closed')) // PC 폭에서는 사이드바를 접었을 때 목록 쪽에 링크가 있다
    await page.setViewportSize({ width, height: 844 })
    const server = await start(page)
    await expect(page.getByRole('main').getByRole('link', { name: '오늘의 퀴즈' })).toBeVisible()
    expect(await noOverflow(page)).toBe(true)
    await page.getByRole('main').getByRole('link', { name: '즐겨찾기' }).click()
    await expect(title(page)).toHaveText('즐겨찾기')
    await expect(page.getByText('7개', { exact: true })).toBeVisible()
    await expect(rows(page)).toHaveCount(7)
    await expect(rows(page).first()).toHaveText('TLS2026-12-30 추가') // 한국 날짜
    expect(await noOverflow(page)).toBe(true)
    // AC-9 목록만 봐서는 열람이 기록되지 않는다
    expect(server.count('POST /api/term-views')).toBe(0)
    await openRow(page, 'DNS')
    await expect.poll(() => server.count('POST /api/term-views')).toBe(1)
    await page.getByRole('button', { name: '닫기' }).click()
    await expect(row(page, 'DNS')).toBeFocused()
    // 해제한 뒤 닫으면 다음 용어로, 마지막 용어였으면 앞 용어로 간다
    await openRow(page, 'DNS')
    await toggleFavorite(page, true).click()
    await expect(rows(page)).toHaveCount(6)
    await page.getByRole('button', { name: '닫기' }).click()
    await expect(row(page, '공개키')).toBeFocused()
    await openRow(page, '인덱스')
    await toggleFavorite(page, true).click()
    await expect(page.getByText('5개', { exact: true })).toBeAttached()
    await page.getByRole('button', { name: '닫기' }).click()
    await expect(row(page, '세션')).toBeFocused()
  })
}

test.describe('전체 목록 화면', () => {
  test('AC-5 비로그인으로 주소를 열면 로그인 안내만 나오고 목록을 부르지 않는다', async ({ page }) => {
    const server = await start(page, '/favorites', (item) => { item.role = 'visitor' })
    await expect(page.getByRole('heading', { name: '로그인이 필요해요' })).toBeVisible()
    await expect(page.getByRole('main').getByRole('link', { name: '로그인' })).toHaveAttribute('href', '/login')
    expect(server.count('GET /api/favorites')).toBe(0)
  })

  test('AC-6 쓰는 중에 로그인이 풀리면 설명과 목록을 비우고 그 자리에 로그인 안내를 보인다', async ({ page }) => {
    const server = await start(page, '/favorites')
    await openRow(page, 'TLS')
    server.save = (route) => route.fulfill({ status: 401, json: error('login_required') })
    await toggleFavorite(page, true).click()
    await expect(page.getByRole('heading', { name: '로그인이 필요해요' })).toBeVisible()
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await expect(rows(page)).toHaveCount(0)
    await expect(title(page)).toBeFocused()
  })

  test('AC-6 로그아웃 확인(E03)이 실패해도 목록이 바로 비고 다시 부르지 않는다', async ({ page }) => {
    const server = await start(page, '/favorites')
    await expect(rows(page)).toHaveCount(7)
    server.meStatus = 503
    await logout(page)
    await expect(rows(page)).toHaveCount(0)
    await expect(page.getByText('TLS')).toHaveCount(0)
    // 목록을 다시 부르지 않고 로그인 안내를 보이며, 계정 메뉴에서 포커스를 빼앗지 않는다
    await expect(page.getByRole('heading', { name: '로그인이 필요해요' })).toBeVisible()
    await expect(title(page)).not.toBeFocused()
    expect(server.count('GET /api/favorites')).toBe(1)
    server.meStatus = 200
    await goInApp(page, '/')
    await expect(page.getByText('TLS')).toHaveCount(0)
  })

  test('AC-7 로그인 확인(E03)이 실패하면 로그아웃으로 보이지 않고, 다시 시도하면 목록이 나온다', async ({ page }) => {
    const server = await start(page, '/favorites', (item) => { item.meStatus = 503 })
    await expect(page.getByRole('alert')).toContainText('즐겨찾기를 불러오지 못했어요')
    await expect(page.getByRole('heading', { name: '로그인이 필요해요' })).toHaveCount(0)
    server.meStatus = 200
    await page.getByRole('button', { name: '다시 시도' }).click()
    await expect(rows(page)).toHaveCount(7)
  })

  test('점검 중이면 처음 열 때는 점검 안내로 바뀌고, 목록을 보던 중에는 그 자리에 오류만 보인다', async ({ page }) => {
    const down = (route: Route) => route.fulfill({ status: 503, json: error('maintenance') })
    const server = await start(page, '/favorites')
    await openRow(page, 'CORS')
    server.list = down
    await toggleFavorite(page, true).click()
    await expect(page.getByRole('alert')).toContainText('즐겨찾기를 불러오지 못했어요')
    await expect(rows(page)).toHaveCount(6)
    await page.reload()
    await expect(page.getByRole('heading', { name: '지금은 점검 중이에요' })).toBeVisible()
  })

  test('AC-7 빈 목록은 노트 목록으로, 오류는 다시 시도로 이어진다', async ({ page }) => {
    const server = await start(page, '/favorites', (item) => { item.list = (route) => route.fulfill({ status: 500, json: error('internal') }) })
    await expect(page.getByRole('alert')).toContainText('즐겨찾기를 불러오지 못했어요')
    server.list = null
    server.terms = []
    await page.getByRole('button', { name: '다시 시도' }).click()
    await expect(title(page)).toBeFocused()
    await expect(page.getByRole('heading', { name: '아직 즐겨찾기한 용어가 없어요' })).toBeVisible()
    await page.getByRole('link', { name: '노트 목록 보기' }).click()
    await expect(page).toHaveURL(/\/$/)
  })
})
