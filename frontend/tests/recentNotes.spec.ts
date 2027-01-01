import { expect, test } from '@playwright/test'
import type { Page, Route } from '@playwright/test'
import { goInApp } from './inApp.ts'

// MEG-416 최근 본 노트(E37~E39). playwright.notes.config.ts(가짜 API 끔)에서 합성 HTTP 응답으로 돈다.
// 번호는 최근 본 노트 PRD v0.2의 AC다. 20개 보관, 정렬, 비공개 제외, 권한은 백엔드 시험이 본다.
type Role = 'visitor' | 'member' | 'operator'
type Handler = (route: Route) => Promise<void> | void
const title = (id: number) => `합성 노트 ${id}`
const error = (code: string) => ({ error: { code, message: '합성 오류', request_id: 'r' } })
const subject = { id: 1, name: '네트워크', note_count: 3 }

class Server {
  role: Role = 'member'
  // 앞이 가장 최근이다.
  views: number[] = []
  hidden = new Set<number>()
  calls: string[] = []
  me: Handler | null = null
  note: Handler | null = null
  list: Handler | null = null
  record: Handler | null = null
  remove: Handler | null = null
  count = (call: string) => this.calls.filter((item) => item === call).length

  listBody = () => ({ notes: this.views.filter((id) => !this.hidden.has(id)).map((id) => ({ id, title: title(id) })) })
  store(route: Route) {
    const id = Number(new URL(route.request().url()).pathname.split('/').at(-1))
    this.views = this.views.filter((each) => each !== id)
    if (route.request().method() === 'PUT') this.views = [id, ...this.views].slice(0, 20)
    return route.fulfill({ status: 204 })
  }

  async attach(page: Page) {
    await page.route((url) => url.pathname.startsWith('/api/'), async (route) => {
      const method = route.request().method()
      const path = new URL(route.request().url()).pathname
      this.calls.push(`${method} ${path}`)
      if (path === '/api/me') {
        if (this.me) return this.me(route)
        return route.fulfill({ json: this.meBody() })
      }
      if (path === '/api/auth/logout') { this.role = 'visitor'; return route.fulfill({ status: 204 }) }
      if (path === '/api/auth/login') { this.role = 'member'; return route.fulfill({ json: { user: { role: 'member', display_name: '합성 사용자' } } }) }
      if (path === '/api/ai/explanations') return route.fulfill({ status: 409, json: { error: { ...error('conflict').error, detail: 'stale_revision' } } })
      if (path === '/api/note-favorites') return route.fulfill({ json: { notes: [] } })
      if (path === '/api/favorites') return route.fulfill({ json: { favorites: [{ term: { id: 2, label: 'DNS' }, favorited_at: '2026-12-29T10:00:00Z' }] } })
      if (path === '/api/notes') return route.fulfill({ json: { subjects: [subject], notes: [11, 12, 13].map((id) => ({ id, title: title(id), studied_on: null, subjects: [subject] })) } })
      if (path.startsWith('/api/notes/')) {
        if (this.note) return this.note(route)
        return this.read(route)
      }
      if (path.startsWith('/api/recent-notes')) {
        const handler = method === 'GET' ? this.list : method === 'PUT' ? this.record : this.remove
        if (handler) return handler(route)
        if (this.role === 'visitor') return route.fulfill({ status: 401, json: error('login_required') })
        return method === 'GET' ? route.fulfill({ json: this.listBody() }) : this.store(route)
      }
      return route.fulfill({ status: 404, json: error('not_found') })
    })
  }

  meBody = () => this.role === 'visitor' ? { authenticated: false } : { authenticated: true, role: this.role, display_name: '합성 사용자' }
  read(route: Route) {
    const id = Number(new URL(route.request().url()).pathname.split('/').at(-1))
    if (this.hidden.has(id)) return route.fulfill({ status: 404, json: error('not_found') })
    return route.fulfill({ json: { id, revision: 1, title: title(id), studied_on: null, subjects: [subject], sources: [], body_markdown: `본문 ${id}`, images: {}, glossary_terms: [], glossary_spans: [] } })
  }
}

const sidebar = (page: Page) => page.getByRole('complementary', { name: '사이드바' })
const fold = (page: Page) => sidebar(page).getByRole('button', { name: '최근 본 노트', exact: true })
const rows = (page: Page) => page.locator('[data-recent-note]')
const more = (page: Page) => sidebar(page).getByRole('button', { name: /개 더 보기$/ })
const removeButton = (page: Page, id: number) => sidebar(page).getByRole('button', { name: `${title(id)} 기록 지우기`, exact: true })
const heading = (page: Page) => page.getByRole('heading', { level: 1 })
const login = (page: Page) => page.getByRole('dialog', { name: '로그인이 필요해요' })
const removeError = (page: Page) => sidebar(page).getByText('기록을 지우지 못했어요')
const range = (from: number, count: number) => Array.from({ length: count }, (_, index) => from + index)
// × 연타를 막는 0.5초를 넘긴다.
const pause = (page: Page) => page.waitForTimeout(600)
function gate() {
  let open = () => {}
  const opened = new Promise<void>((resolve) => { open = resolve })
  return { opened, open }
}

async function start(page: Page, path: string, change: (server: Server) => void = () => {}) {
  const server = new Server()
  change(server)
  await server.attach(page)
  await page.goto(path)
  return server
}
async function unfold(page: Page, ids: number[]) {
  await fold(page).click()
  await expect(rows(page)).toHaveText(ids.map(title))
}
const recorded = (server: Server, id: number) => expect.poll(() => server.count(`PUT /api/recent-notes/${id}`))

async function logout(page: Page) {
  await page.getByRole('button', { name: '내 계정' }).click()
  await page.getByRole('menuitem', { name: '로그아웃' }).click()
}
// 새로 고치지 않고 로그인한다. 합성 서버는 계정을 가리지 않는다.
async function loginInApp(page: Page) {
  await goInApp(page, '/login')
  await page.getByLabel('이메일').fill('member@example.test')
  await page.getByLabel('비밀번호').fill('example-password')
  await page.getByRole('main').getByRole('button', { name: '로그인' }).click()
  await expect(page.getByRole('button', { name: '내 계정' })).toBeVisible()
}

test.use({ viewport: { width: 1520, height: 900 } })

test.describe('기록', () => {
  test('AC-1 본문이 뜨면 한 번 기록하고, 노트를 불러오지 못하면 기록하지 않는다', async ({ page }) => {
    const held = gate()
    const server = await start(page, '/notes/11', (each) => { each.note = async (route) => { await held.opened; return each.read(route) } })
    await expect(fold(page)).toBeVisible()
    expect(server.count('PUT /api/recent-notes/11')).toBe(0)
    held.open()
    await expect(heading(page)).toHaveText(title(11))
    await recorded(server, 11).toBe(1)
    server.hidden.add(12)
    await goInApp(page, '/notes/12')
    await expect(page.getByText('찾을 수 없는 노트예요')).toBeVisible()
    server.note = (route) => route.fulfill({ status: 500, json: error('internal_error') })
    await goInApp(page, '/notes/13')
    await expect(page.getByText('노트를 불러오지 못했어요')).toBeVisible()
    // 다시 시도해 본문이 뜨면 기록한다.
    server.note = null
    await page.getByRole('main').getByRole('button', { name: '다시 시도' }).click()
    await recorded(server, 13).toBe(1)
    expect(server.count('PUT /api/recent-notes/12')).toBe(0)
  })

  test('AC-1 로그인 확인이 본문보다 늦으면 확인이 끝난 뒤 기록한다', async ({ page }) => {
    const held = gate()
    const server = await start(page, '/notes/11', (each) => { each.me = async (route) => { await held.opened; return route.fulfill({ json: each.meBody() }) } })
    await expect(heading(page)).toHaveText(title(11))
    expect(server.count('PUT /api/recent-notes/11')).toBe(0)
    held.open()
    await recorded(server, 11).toBe(1)
  })

  test('AC-1 휴대폰 폭에서도 기록하고 목록은 부르지 않는다', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    const server = await start(page, '/notes/11')
    await recorded(server, 11).toBe(1)
    await expect(page.getByText('최근 본 노트')).toHaveCount(0)
    expect(server.count('GET /api/recent-notes')).toBe(0)
  })

  test('AC-1 뒤로 가기로 돌아오면 다시 기록한다', async ({ page }) => {
    const server = await start(page, '/notes/11')
    await recorded(server, 11).toBe(1)
    await goInApp(page, '/notes/12')
    await recorded(server, 12).toBe(1)
    await page.goBack()
    await recorded(server, 11).toBe(2)
    expect(server.views).toEqual([11, 12])
  })

  test('AC-1 같은 화면에서 노트를 다시 불러와도 기록은 한 번이다', async ({ page }) => {
    const server = await start(page, '/notes/11')
    await recorded(server, 11).toBe(1)
    await page.locator('[data-note-body] p').first().click({ clickCount: 3 })
    await page.getByRole('button', { name: 'AI 설명', exact: true }).click()
    await expect(page.getByRole('button', { name: '노트 다시 불러오기' })).toBeVisible()
    const before = server.count('GET /api/notes/11') // 개발 모드는 처음에 두 번 부른다
    await page.getByRole('button', { name: '노트 다시 불러오기' }).click()
    await expect.poll(() => server.count('GET /api/notes/11')).toBeGreaterThan(before)
    await expect(page.locator('[data-note-body]')).toBeVisible()
    await page.waitForTimeout(200)
    expect(server.count('PUT /api/recent-notes/11')).toBe(1)
  })

  test('AC-1 비로그인으로 읽다가 로그인하고 노트로 돌아오면 한 번 기록한다', async ({ page }) => {
    const server = await start(page, '/notes/11', (each) => { each.role = 'visitor' })
    await expect(heading(page)).toHaveText(title(11))
    await loginInApp(page)
    await goInApp(page, '/notes/11')
    await recorded(server, 11).toBe(1)
    await page.waitForTimeout(200)
    expect(server.count('PUT /api/recent-notes/11')).toBe(1)
  })

  test('MEG-407 노트의 로그인 버튼으로 로그인하면 그 노트로 돌아와 한 번 기록한다', async ({ page }) => {
    const server = await start(page, '/notes/11', (each) => { each.role = 'visitor' })
    await expect(heading(page)).toHaveText(title(11))
    await page.getByRole('banner').getByRole('link', { name: '로그인', exact: true }).click()
    await page.getByLabel('이메일').fill('member@example.test')
    await page.getByLabel('비밀번호').fill('example-password')
    await page.getByRole('main').getByRole('button', { name: '로그인' }).click()
    await expect(page).toHaveURL(/\/notes\/11$/)
    await expect(heading(page)).toHaveText(title(11))
    await recorded(server, 11).toBe(1)
    await page.waitForTimeout(200)
    expect(server.count('PUT /api/recent-notes/11')).toBe(1)
  })

  for (const [status, code] of [[401, 'login_required'], [429, 'rate_limited'], [503, 'maintenance'], [500, 'internal_error']] as const) {
    test(`AC-7 기록이 ${status} ${code}로 실패해도 본문은 그대로이고 알리지 않는다`, async ({ page }) => {
      const server = await start(page, '/notes/11', (each) => { each.record = (route) => route.fulfill({ status, json: error(code) }) })
      await recorded(server, 11).toBe(1)
      await page.waitForTimeout(200)
      await expect(heading(page)).toHaveText(title(11))
      await expect(page.getByRole('alert')).toHaveCount(0)
      await expect(login(page)).toHaveCount(0)
      expect(server.count('PUT /api/recent-notes/11')).toBe(1)
    })
  }

  test('AC-8 비로그인이면 기록하지 않고 최근 본 노트도 없다', async ({ page }) => {
    const server = await start(page, '/notes/11', (each) => { each.role = 'visitor' })
    await expect(heading(page)).toHaveText(title(11))
    await expect(sidebar(page).getByRole('button', { name: '오늘의 퀴즈' })).toBeVisible()
    await expect(fold(page)).toHaveCount(0)
    await goInApp(page, '/')
    await expect(heading(page)).toHaveText('전체 노트')
    await expect(fold(page)).toHaveCount(0)
    expect(server.calls.filter((call) => call.includes('recent-notes'))).toEqual([])
  })
})

test.describe('목록', () => {
  test('AC-4 즐겨찾기 아래에 접혀 있고, 펼치면 최신순 5개와 더 보기가 나온다', async ({ page }) => {
    const server = await start(page, '/', (each) => { each.views = range(21, 20) })
    await expect(fold(page)).toHaveAttribute('aria-expanded', 'false')
    expect(server.count('GET /api/recent-notes')).toBe(0)
    const favorites = (await sidebar(page).getByRole('button', { name: '즐겨찾기', exact: true }).boundingBox())!
    expect((await fold(page).boundingBox())!.y).toBe(favorites.y + favorites.height)
    await unfold(page, range(21, 5))
    await expect(more(page)).toHaveText('15개 더 보기')
    await more(page).press('Enter')
    await expect(rows(page)).toHaveText(range(21, 20).map(title))
    await expect(rows(page).nth(5)).toBeFocused()
    await expect(more(page)).toHaveCount(0)
    // 접었다 펴면 다시 5개다.
    await fold(page).click()
    await expect(rows(page)).toHaveCount(0)
    await unfold(page, range(21, 5))
  })

  for (const [count, shown, label] of [[1, 1, null], [5, 5, null], [6, 5, '1개 더 보기']] as const) {
    test(`AC-4 기록이 ${count}개면 ${shown}개가 나온다`, async ({ page }) => {
      await start(page, '/', (each) => { each.views = range(21, count) })
      await unfold(page, range(21, shown))
      await expect(more(page)).toHaveCount(label ? 1 : 0)
      if (label) await expect(more(page)).toHaveText(label)
    })
  }

  test('AC-4 읽기 화면에서는 지금 읽는 노트를 목록과 개수에서 뺀다', async ({ page }) => {
    const server = await start(page, '/notes/11', (each) => { each.views = [11, ...range(21, 6)] })
    await recorded(server, 11).toBe(1)
    await unfold(page, range(21, 5))
    await expect(more(page)).toHaveText('1개 더 보기')
  })

  test('AC-4 본 노트가 없거나 지금 읽는 노트뿐이면 화면에 맞는 안내가 나온다', async ({ page }) => {
    const server = await start(page, '/')
    await fold(page).click()
    await expect(sidebar(page).getByText('최근 본 노트가 없어요')).toBeVisible()
    await expect(sidebar(page).getByText('노트를 읽으면 여기에 모여요.', { exact: true })).toBeVisible()
    await goInApp(page, '/notes/11')
    await recorded(server, 11).toBe(1)
    await fold(page).click()
    await expect(sidebar(page).getByText('다른 노트를 읽으면 여기에 모여요.')).toBeVisible()
  })

  test('AC-5 노트를 누르면 펼친 채로 열리고, 읽던 노트가 맨 위로 온다', async ({ page }) => {
    const server = await start(page, '/notes/11', (each) => { each.views = range(21, 8) })
    await recorded(server, 11).toBe(1)
    await unfold(page, range(21, 5))
    await more(page).click()
    await rows(page).filter({ hasText: title(23) }).click()
    await expect(page).toHaveURL(/\/notes\/23$/)
    await expect(heading(page)).toHaveText(title(23))
    await expect(fold(page)).toHaveAttribute('aria-expanded', 'true')
    await expect(rows(page)).toHaveText([11, 21, 22, 24, 25].map(title)) // 더 보기는 5개로 돌아간다
    await expect(more(page)).toHaveText('3개 더 보기')
    // 키보드로도 같다.
    await rows(page).first().press('Enter')
    await expect(heading(page)).toHaveText(title(11))
    await expect(rows(page)).toHaveText([23, 21, 22, 24, 25].map(title))
    // 다른 길로 옮기면 접힌다.
    await goInApp(page, '/notes/12')
    await expect(heading(page)).toHaveText(title(12))
    await expect(fold(page)).toHaveAttribute('aria-expanded', 'false')
  })

  test('AC-5 노트 목록에서 눌러도 펼친 채로 열리고, 새로 고치면 접힌다', async ({ page }) => {
    await start(page, '/', (each) => { each.views = [21, 22] })
    await unfold(page, [21, 22])
    await rows(page).first().click()
    await expect(heading(page)).toHaveText(title(21))
    await expect(rows(page)).toHaveText([title(22)])
    await page.reload()
    await expect(fold(page)).toHaveAttribute('aria-expanded', 'false')
  })

  test('AC-5 새 탭으로 연 노트는 이 화면의 펼침을 이어받지 않는다', async ({ page, context }) => {
    await start(page, '/', (each) => { each.views = [21, 22] })
    await unfold(page, [21, 22])
    const opened = context.waitForEvent('page')
    await rows(page).first().click({ modifiers: ['ControlOrMeta'] })
    await (await opened).close()
    await goInApp(page, '/notes/21')
    await expect(heading(page)).toHaveText(title(21))
    await expect(fold(page)).toHaveAttribute('aria-expanded', 'false')
  })

  test('AC-5·AC-7 기록이 실패해도 옮겨 간 화면의 목록은 다시 불러온다', async ({ page }) => {
    const server = await start(page, '/', (each) => { each.views = [21, 22]; each.record = (route) => route.fulfill({ status: 500, json: error('internal_error') }) })
    await unfold(page, [21, 22])
    server.views = [23, 21, 22]
    await rows(page).first().click()
    await expect(rows(page)).toHaveText([23, 22].map(title))
  })

  test('AC-7 목록을 불러오지 못하면 그 자리에서 다시 시도한다', async ({ page }) => {
    const server = await start(page, '/', (each) => { each.views = [21]; each.list = (route) => route.fulfill({ status: 503, json: error('maintenance') }) })
    await fold(page).click()
    await expect(sidebar(page).getByRole('alert')).toContainText('최근 본 노트를 불러오지 못했어요')
    await expect(heading(page)).toHaveText('전체 노트') // 점검 화면으로 바꾸지 않는다
    server.list = (route) => route.fulfill({ status: 429, json: error('rate_limited') })
    await sidebar(page).getByRole('button', { name: '다시 시도' }).click()
    await expect(sidebar(page).getByRole('alert')).toContainText('요청이 많아요. 잠시 뒤에 다시 시도해 주세요.')
    server.list = null
    await sidebar(page).getByRole('button', { name: '다시 시도' }).click()
    await expect(rows(page)).toHaveText([title(21)])
    await expect(fold(page)).toBeFocused()
  })

  test('AC-7 불러오는 중에는 안내가 나오고, 저절로 다시 부른 목록이 실패하면 보던 목록을 둔다', async ({ page }) => {
    const held = gate()
    const server = await start(page, '/', (each) => { each.views = [21, 22]; each.list = async (route) => { await held.opened; return route.fulfill({ json: each.listBody() }) } })
    await fold(page).click()
    await expect(sidebar(page).getByText('최근 본 노트를 불러오는 중이에요')).toBeVisible()
    held.open()
    await expect(rows(page)).toHaveCount(2)
    server.list = (route) => route.fulfill({ status: 500, json: error('internal_error') })
    const before = server.count('GET /api/recent-notes')
    await rows(page).first().click()
    await expect.poll(() => server.count('GET /api/recent-notes')).toBeGreaterThan(before)
    await page.waitForTimeout(200)
    await expect(rows(page)).toHaveText([title(22)])
    await expect(sidebar(page).getByRole('alert')).toHaveCount(0)
  })

  test('AC-10 목록을 연 뒤 비공개가 된 노트를 누르면 찾을 수 없다는 화면이 나오고 목록에서 빠진다', async ({ page }) => {
    const server = await start(page, '/', (each) => { each.views = [21, 22] })
    await unfold(page, [21, 22])
    server.hidden.add(21)
    await rows(page).first().click()
    await expect(page.getByText('찾을 수 없는 노트예요')).toBeVisible()
    await expect(rows(page)).toHaveText([title(22)])
    expect(server.count('PUT /api/recent-notes/21')).toBe(0)
  })
})

test.describe('지우기', () => {
  test('AC-6 ×를 누르면 바로 없어지고 다음 노트가 빈자리를 채운다', async ({ page }) => {
    const server = await start(page, '/', (each) => { each.views = range(21, 7) })
    await unfold(page, range(21, 5))
    await removeButton(page, 22).click()
    await expect(rows(page)).toHaveText([21, 23, 24, 25, 26].map(title))
    await expect(more(page)).toHaveText('1개 더 보기')
    await expect(sidebar(page).getByText('기록을 지웠어요')).toHaveCount(1)
    await expect(removeButton(page, 23)).toBeFocused()
    expect(server.views).not.toContain(22)
    expect(server.calls.filter((call) => call.startsWith('PUT'))).toEqual([]) // 즐겨찾기는 건드리지 않는다
  })

  test('AC-6 키보드로 모두 지우면 포커스가 다음 줄, 앞 줄, 최근 본 노트 순으로 간다', async ({ page }) => {
    await start(page, '/', (each) => { each.views = [21, 22, 23] })
    await unfold(page, [21, 22, 23])
    await removeButton(page, 22).press('Enter')
    await expect(removeButton(page, 23)).toBeFocused()
    await pause(page)
    await page.keyboard.press('Enter')
    await expect(removeButton(page, 21)).toBeFocused()
    await pause(page)
    await page.keyboard.press('Enter')
    await expect(fold(page)).toBeFocused()
    await expect(sidebar(page).getByText('최근 본 노트가 없어요')).toBeVisible()
  })

  test('AC-6 응답 전에 다시 눌러도 한 번만 보내고, 줄이 없어진 직후의 ×는 받지 않는다', async ({ page }) => {
    const held = gate()
    const server = await start(page, '/', (each) => { each.views = [21, 22]; each.remove = async (route) => { await held.opened; return each.store(route) } })
    await unfold(page, [21, 22])
    await removeButton(page, 21).click()
    await expect(removeButton(page, 21)).toHaveAttribute('aria-disabled', 'true')
    await removeButton(page, 21).click({ force: true })
    expect(server.count('DELETE /api/recent-notes/21')).toBe(1)
    held.open()
    await expect(rows(page)).toHaveText([title(22)])
    await removeButton(page, 22).evaluate((button: HTMLElement) => button.click())
    await page.waitForTimeout(100)
    expect(server.count('DELETE /api/recent-notes/22')).toBe(0)
    await pause(page)
    await removeButton(page, 22).click()
    await expect(rows(page)).toHaveCount(0)
  })

  for (const [status, code, reload] of [[429, 'rate_limited', false], [503, 'maintenance', false], [403, 'origin_not_allowed', false], [500, 'internal_error', true]] as const) {
    test(`AC-6 지우기가 ${status} ${code}로 실패하면 줄 아래에 안내가 나오고 줄은 남는다`, async ({ page }) => {
      const server = await start(page, '/', (each) => { each.views = [21, 22]; each.remove = (route) => route.fulfill({ status, json: error(code) }) })
      await unfold(page, [21, 22])
      const before = server.count('GET /api/recent-notes')
      await removeButton(page, 21).click()
      await expect(removeError(page)).toBeVisible()
      await page.waitForTimeout(200)
      await expect(rows(page)).toHaveCount(2)
      // 지워졌는지 알 수 없을 때만 목록을 다시 부른다.
      expect(server.count('GET /api/recent-notes') - before).toBe(reload ? 1 : 0)
      server.remove = null
      await removeButton(page, 21).click()
      await expect(removeError(page)).toHaveCount(0)
      await expect(rows(page)).toHaveText([title(22)])
    })
  }

  test('AC-6 지우기 전에 보낸 목록 응답이 늦게 와도 지운 노트가 돌아오지 않는다', async ({ page }) => {
    const held = gate()
    const server = await start(page, '/', (each) => { each.views = [21, 22] })
    await unfold(page, [21, 22])
    const old = server.listBody()
    let first = true
    server.list = async (route) => {
      if (!first) return route.fulfill({ json: server.listBody() })
      first = false
      await held.opened
      return route.fulfill({ json: old })
    }
    await fold(page).click()
    await fold(page).click()
    await expect.poll(() => first).toBe(false)
    await removeButton(page, 21).click()
    await expect(rows(page)).toHaveText([title(22)])
    held.open()
    await page.waitForTimeout(200)
    await expect(rows(page)).toHaveText([title(22)])
  })

  test('AC-6 그 노트의 기록 요청이 늦으면 끝난 뒤에 지운다', async ({ page }) => {
    const held = gate()
    const server = await start(page, '/notes/11', (each) => { each.views = [11, 21] })
    await recorded(server, 11).toBe(1)
    await unfold(page, [21])
    server.record = async (route) => {
      if (route.request().url().endsWith('/21')) await held.opened
      return server.store(route)
    }
    await rows(page).first().click() // 21을 열고 기록이 늦는 사이 11로 돌아온다
    await recorded(server, 21).toBe(1)
    await expect(rows(page)).toHaveText([title(11)])
    await rows(page).first().click()
    await expect(heading(page)).toHaveText(title(11))
    await removeButton(page, 21).click()
    await page.waitForTimeout(200)
    expect(server.count('DELETE /api/recent-notes/21')).toBe(0)
    held.open()
    await expect(rows(page)).toHaveCount(0)
    await expect.poll(() => server.views).toEqual([11])
  })
})

test.describe('지우기가 겹칠 때', () => {
  test('AC-1·AC-6 지우는 중인 노트를 열면 지우기가 끝난 뒤에 기록해 목록에 남는다', async ({ page }) => {
    const held = gate()
    const server = await start(page, '/notes/11', (each) => { each.views = [21, 22]; each.remove = async (route) => { await held.opened; return each.store(route) } })
    await recorded(server, 11).toBe(1)
    await unfold(page, [21, 22])
    await removeButton(page, 21).click()
    await rows(page).first().click()
    await expect(heading(page)).toHaveText(title(21))
    await page.waitForTimeout(200)
    expect(server.count('PUT /api/recent-notes/21')).toBe(0)
    held.open()
    await recorded(server, 21).toBe(1)
    await expect.poll(() => server.views).toEqual([21, 11, 22])
    await expect(rows(page)).toHaveText([11, 22].map(title))
  })

  test('AC-6 Enter를 누르고 있어도 한 줄만 지운다', async ({ page }) => {
    const server = await start(page, '/', (each) => { each.views = [21, 22, 23] })
    await unfold(page, [21, 22, 23])
    await removeButton(page, 21).focus()
    await page.keyboard.down('Enter')
    await expect(removeButton(page, 22)).toBeFocused()
    await pause(page)
    await page.keyboard.down('Enter') // 누르고 있을 때의 되풀이(repeat)다
    await page.keyboard.down('Enter')
    await page.waitForTimeout(200)
    await page.keyboard.up('Enter')
    expect(server.views).toEqual([22, 23])
  })

  test('AC-6 이어서 누른 두 줄의 응답이 거꾸로 와도 포커스를 잃지 않는다', async ({ page }) => {
    const held = gate()
    const server = await start(page, '/', (each) => { each.views = [21, 22]; each.remove = async (route) => { if (route.request().url().endsWith('/21')) await held.opened; return each.store(route) } })
    await unfold(page, [21, 22])
    await removeButton(page, 21).click()
    await removeButton(page, 22).click()
    await expect(rows(page)).toHaveText([title(21)])
    await expect(fold(page)).toBeFocused()
    held.open()
    await expect(rows(page)).toHaveCount(0)
    await expect(fold(page)).toBeFocused()
    expect(server.views).toEqual([])
  })

  test('AC-6 새 줄이 위에 끼어들어 줄이 밀린 직후의 ×는 받지 않는다', async ({ page }) => {
    const server = await start(page, '/', (each) => { each.views = [21, 22] })
    await unfold(page, [21, 22])
    server.views = [23, 21, 22] // 다른 기기에서 본 노트
    // 줄이 밀리는 순간 그 자리(첫 줄)의 ×를 누른다.
    await page.evaluate(() => new MutationObserver((_, observer) => {
      const first = document.querySelector<HTMLElement>('[data-remove-note]')
      if (first?.dataset.removeNote === '23') { observer.disconnect(); setTimeout(() => first.click(), 50) }
    }).observe(document.body, { childList: true, subtree: true }))
    await rows(page).nth(1).click()
    await expect(rows(page)).toHaveText([23, 21].map(title))
    await page.waitForTimeout(300)
    expect(server.calls.filter((call) => call.startsWith('DELETE'))).toEqual([])
  })

  test('AC-6 지우는 사이 목록을 접었다 펴도 지운 노트가 돌아오지 않는다', async ({ page }) => {
    const listed = gate()
    const removed = gate()
    const server = await start(page, '/', (each) => { each.views = [21, 22] })
    await unfold(page, [21, 22])
    const old = server.listBody()
    server.remove = async (route) => { await removed.opened; return server.store(route) }
    await removeButton(page, 21).click()
    server.list = async (route) => { await listed.opened; return route.fulfill({ json: old }) }
    await fold(page).click()
    await fold(page).click()
    await expect.poll(() => server.count('GET /api/recent-notes')).toBe(2)
    await fold(page).click()
    removed.open()
    await expect.poll(() => server.views).toEqual([22])
    await page.waitForTimeout(200)
    listed.open()
    await page.waitForTimeout(200)
    // 다시 펼쳤을 때 새 응답이 오기 전에도 지난 목록에 21이 없다.
    server.list = () => new Promise(() => {})
    await fold(page).click()
    await expect(rows(page)).toHaveText([title(22)])
  })

  test('AC-6 터치로 누르면 지운다', async ({ browser }) => {
    const page = await browser.newPage({ baseURL: 'http://127.0.0.1:4184', viewport: { width: 1100, height: 900 }, hasTouch: true, isMobile: true })
    const server = await start(page, '/', (each) => { each.views = [21, 22] })
    await fold(page).tap()
    await removeButton(page, 21).tap()
    await expect(rows(page)).toHaveText([title(22)])
    expect(server.views).toEqual([22])
    await page.close()
  })
})

test.describe('계정', () => {
  for (const late of ['목록', '기록', '지우기'] as const) {
    test(`AC-9 계정을 바꾼 뒤 늦게 온 이전 계정의 ${late} 응답은 새 계정의 목록을 바꾸지 않는다`, async ({ page }) => {
      const held = gate()
      const server = await start(page, '/notes/11', (each) => {
        each.views = [21, 22]
        if (late === '기록') each.record = async (route) => { await held.opened; return route.fulfill({ status: 204 }) }
      })
      await recorded(server, 11).toBe(1)
      const old = server.listBody()
      await unfold(page, server.views.filter((id) => id !== 11))
      if (late === '목록') {
        server.list = async (route) => { await held.opened; return route.fulfill({ json: old }) }
        await fold(page).click()
        await fold(page).click()
        await expect.poll(() => server.count('GET /api/recent-notes')).toBe(2)
      }
      if (late === '지우기') {
        server.remove = async (route) => { await held.opened; return route.fulfill({ status: 204 }) }
        await removeButton(page, 21).click()
        await expect.poll(() => server.count('DELETE /api/recent-notes/21')).toBe(1)
      }
      await logout(page)
      await expect(page.getByRole('button', { name: '내 계정' })).toHaveCount(0)
      // 새 계정도 21을 봤다. 이전 계정의 지우기가 이 줄을 빼면 안 된다.
      server.views = [21, 31]
      server.record = null
      const pending = gate()
      server.list = async (route) => { if (late === '목록') await pending.opened; return route.fulfill({ json: server.listBody() }) }
      await loginInApp(page)
      await goInApp(page, '/')
      await expect(heading(page)).toHaveText('전체 노트')
      await fold(page).click()
      if (late !== '목록') await expect(rows(page)).toHaveText([21, 31].map(title))
      const lists = server.count('GET /api/recent-notes')
      held.open()
      await page.waitForTimeout(300)
      await expect(page.getByText(title(22))).toHaveCount(0)
      expect(server.count('GET /api/recent-notes')).toBe(lists)
      pending.open()
      await expect(rows(page)).toHaveText([21, 31].map(title))
    })
  }

  test('AC-9 로그아웃하면 목록이 바로 비고, 늦게 온 응답도 보이지 않는다', async ({ page }) => {
    const held = gate()
    const server = await start(page, '/notes/11', (each) => { each.views = [21, 22] })
    await recorded(server, 11).toBe(1)
    await unfold(page, [21, 22])
    const old = server.listBody()
    server.list = async (route) => { await held.opened; return route.fulfill({ json: old }) }
    await fold(page).click()
    await fold(page).click()
    const me = gate()
    server.me = async (route) => { await me.opened; return route.fulfill({ json: server.meBody() }) }
    await page.getByRole('button', { name: '내 계정' }).click()
    await page.getByRole('menuitem', { name: '로그아웃' }).click()
    await expect.poll(() => server.count('POST /api/auth/logout')).toBe(1)
    await expect(rows(page)).toHaveCount(0) // 로그인 상태(E03)를 다시 읽기 전이다
    held.open()
    await page.waitForTimeout(200)
    await expect(page.getByText(title(21))).toHaveCount(0)
    me.open()
    await expect(fold(page)).toHaveCount(0)
    // 이전 사용자의 역할로 새 기록을 보내지 않는다.
    expect(server.count('PUT /api/recent-notes/11')).toBe(1)
  })

  test('AC-9 로그아웃한 뒤 이전 목록 요청이 늦게 401로 끝나도 로그인 안내를 열지 않는다', async ({ page }) => {
    const held = gate()
    const server = await start(page, '/notes/11', (each) => { each.views = [21, 22] })
    await recorded(server, 11).toBe(1)
    await unfold(page, [21, 22])
    server.list = async (route) => { await held.opened; return route.fulfill({ status: 401, json: error('login_required') }) }
    await fold(page).click()
    await fold(page).click()
    await expect.poll(() => server.count('GET /api/recent-notes')).toBe(2)
    server.me = () => new Promise(() => {}) // 로그인 상태를 다시 읽는 중이라 사이드바에 항목이 아직 있다
    await logout(page)
    await expect.poll(() => server.count('POST /api/auth/logout')).toBe(1)
    await expect(rows(page)).toHaveCount(0)
    held.open()
    await page.waitForTimeout(300)
    await expect(login(page)).toHaveCount(0)
    await expect(fold(page)).toBeVisible()
  })

  for (const action of ['목록', '지우기'] as const) {
    test(`AC-8 ${action}에서 로그인이 풀린 것을 알면 비우고 로그인 안내를 연다`, async ({ page }) => {
      const server = await start(page, '/notes/11', (each) => { each.views = [21, 22] })
      await recorded(server, 11).toBe(1)
      if (action === '지우기') await unfold(page, [21, 22])
      server.role = 'visitor'
      await (action === '지우기' ? removeButton(page, 21) : fold(page)).click()
      await expect(login(page)).toBeVisible()
      await expect(rows(page)).toHaveCount(0)
      await expect(fold(page)).toHaveCount(0)
      await page.keyboard.press('Escape')
      await expect(page.getByRole('button', { name: '사이드바', exact: true })).toBeFocused()
    })
  }
})

test('시안 두 줄까지 보이는 제목 옆에 ×가 있고, 좁은 폭의 터치에서는 모두 44px다', async ({ browser }) => {
  const long = '아주 긴 합성 노트 제목이 사이드바의 두 줄을 넘어가면 나머지는 말줄임표로 줄인다는 것을 확인하는 문장'
  for (const touch of [false, true]) {
    const page = await browser.newPage({ baseURL: 'http://127.0.0.1:4184', viewport: { width: touch ? 1100 : 1520, height: 900 }, hasTouch: touch, isMobile: touch, reducedMotion: 'reduce' })
    const server = new Server()
    server.list = (route) => route.fulfill({ json: { notes: [{ id: 21, title: long }, { id: 22, title: '짧은 제목' }] } })
    await server.attach(page)
    await page.goto('/')
    await fold(page).click()
    const size = touch ? 44 : 36
    const tall = (await rows(page).first().boundingBox())!
    expect(tall.height).toBe(58) // 22px 두 줄과 위아래 7px
    expect((await rows(page).nth(1).boundingBox())!.height).toBe(size)
    const button = (await page.locator('[data-remove-note="21"]').boundingBox())!
    expect([button.width, button.height, button.y]).toEqual([size, size, tall.y])
    expect(button.x + button.width).toBe(tall.x + tall.width)
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true)
    await page.close()
  }
})
