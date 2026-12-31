import { expect, test } from '@playwright/test'
import type { Page, Route } from '@playwright/test'

// MEG-393 PC 노트 읽기(1440px 이상)의 왼쪽 사이드바. playwright.notes.config.ts(가짜 API 끔)에서 합성 HTTP 응답으로 돈다.
// 'AI에게 질문' 패널·떠 있는 창·전체 화면과 함께 쓰는 경우는 agentPanelResize.spec.ts가 본다.
// 자리와 폭은 스크롤 막대를 뺀 폭(clientWidth)으로 계산해 비교한다.
type Role = 'visitor' | 'member' | 'operator'
const LABELS = ['TLS', 'DNS', '캐시']
const error = (code: string) => ({ error: { code, message: '합성 오류', request_id: 'r' } })
const subjects = [{ id: 1, name: '네트워크', note_count: 2 }, { id: 2, name: 'AI', note_count: 1 }]
const HINT = '밑줄 친 용어를 누르면 여기에 설명이 나와요.'
const LONG = Array.from({ length: 60 }, (_, index) => `긴 문단 ${index + 1}번입니다. 화면을 넘기려고 넣은 합성 문장이에요.`).join('\n\n')
const NOTES: Record<number, { title: string; body: string; term: boolean }> = {
  11: { title: '용어 노트', body: 'DNS에 물어 주소를 찾아요. 이 문장은 합성 자료이고 줄을 채우려고 조금 길게 적었어요.', term: true },
  12: { title: '용어 없는 노트', body: '강조한 용어가 없는 합성 노트예요. 줄을 채우려고 문장을 조금 길게 적었어요.', term: false },
  13: { title: '긴 노트', body: `DNS로 시작하는 긴 노트예요.\n\n${LONG}`, term: true },
}

class Server {
  role: Role = 'member'
  meStatus = 200
  subjects = subjects
  calls: string[] = []
  list: ((route: Route) => Promise<void>) | null = null
  note: ((route: Route) => Promise<void>) | null = null
  save: ((route: Route) => Promise<void>) | null = null
  term: ((route: Route) => Promise<void>) | null = null
  favorites: ((route: Route) => Promise<void>) | null = null
  count = (call: string) => this.calls.filter((item) => item === call).length

  async attach(page: Page) {
    await page.route((url) => url.pathname.startsWith('/api/'), async (route) => {
      const path = new URL(route.request().url()).pathname
      this.calls.push(`${route.request().method()} ${path}`)
      if (path === '/api/me' && this.meStatus !== 200) return route.fulfill({ status: this.meStatus, json: error('internal_error') })
      if (path === '/api/auth/logout') { this.role = 'visitor'; return route.fulfill({ status: 204 }) }
      if (path === '/api/me') return route.fulfill({ json: this.role === 'visitor' ? { authenticated: false } : { authenticated: true, role: this.role, display_name: '합성 사용자' } })
      if (path === '/api/notes') {
        if (this.list) return this.list(route)
        return route.fulfill({ json: { subjects: this.role === 'operator' ? [...this.subjects, { id: 9, name: '운영자만 보는 과목', note_count: 0 }] : this.subjects, notes: Object.entries(NOTES).map(([id, note]) => ({ id: Number(id), title: note.title, studied_on: null, subjects: [subjects[0]] })) } })
      }
      const id = Number(path.split('/').at(-1))
      if (path.startsWith('/api/notes/')) {
        if (this.note) return this.note(route)
        const note = NOTES[id]
        if (!note) return route.fulfill({ status: 404, json: error('not_found') })
        return route.fulfill({ json: {
          id, revision: 1, title: note.title, studied_on: null, subjects: [subjects[0]], sources: [], body_markdown: note.body, images: {},
          glossary_terms: note.term ? [{ term_id: 2, label: 'DNS' }] : [], glossary_spans: note.term ? [{ term_id: 2, start: 0, end: 3 }] : [],
        } })
      }
      if (path === '/api/term-views') return route.fulfill({ json: { recorded: true } })
      if (path === '/api/favorites') {
        if (this.favorites) return this.favorites(route)
        return route.fulfill({ json: { favorites: LABELS.map((label, index) => ({ term: { id: index + 1, label }, favorited_at: `2026-12-2${9 - index}T10:00:00Z` })) } })
      }
      if (path.startsWith('/api/glossary/')) {
        if (this.term) return this.term(route)
        const label = LABELS[id - 1]
        return route.fulfill({ json: { term: { id, label, key: label }, body_markdown: `${label} 합성 설명`, images: [], is_favorite: true } })
      }
      if (path.startsWith('/api/favorites/')) return this.save ? this.save(route) : route.fulfill({ json: { term_id: id, is_favorite: false } })
      return route.fulfill({ status: 404, json: error('not_found') })
    })
  }
}

const sidebar = (page: Page) => page.getByRole('complementary', { name: '사이드바' })
const toggle = (page: Page) => page.getByRole('button', { name: '사이드바', exact: true })
const fold = (page: Page) => sidebar(page).getByRole('button', { name: '즐겨찾기', exact: true })
const favorite = (page: Page, label: string) => page.locator('[data-favorite-term]').filter({ hasText: label })
const noteTerm = (page: Page) => page.locator('[data-note-body] a[data-term-id]')
const sheet = (page: Page, label: string) => page.getByRole('dialog', { name: label })
const login = (page: Page) => page.getByRole('dialog', { name: '로그인이 필요해요' })
const heading = (page: Page) => page.getByRole('heading', { level: 1 })
const noOverflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)

async function start(page: Page, path = '/notes/11', change: (server: Server) => void = () => {}) {
  const server = new Server()
  change(server)
  await server.attach(page)
  await page.goto(path)
  return server
}

async function column(page: Page) {
  const rect = (await page.locator('article').boundingBox())!
  return { x: Math.round(rect.x), width: Math.round(rect.width) }
}

async function expected(page: Page, side: number, right: number) {
  const client = await page.evaluate(() => document.documentElement.clientWidth)
  const x = Math.max(side + 40, (client - right - 640) / 2)
  return { x: Math.round(x), width: Math.round(Math.min(640, client - x - right - 40)) }
}

for (const [note, right] of [[11, 480], [12, 0], [13, 480]] as const) {
  for (const width of [1440, 1696, 1920]) {
    test(`AC-1 노트 ${note} ${width}px: 펼치든 접든 본문이 승인된 자리와 폭에 있고 가로로 넘치지 않는다`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 })
      await start(page, `/notes/${note}`)
      await expect(heading(page)).toHaveText(NOTES[note].title)
      const side = (await sidebar(page).boundingBox())!
      expect([side.x, side.width]).toEqual([0, 248])
      expect(Math.round(side.y + side.height)).toBe(900)
      expect(await column(page)).toEqual(await expected(page, 248, right))
      expect(await noOverflow(page)).toBe(true)
      const button = await toggle(page).boundingBox()
      await toggle(page).click()
      await expect(sidebar(page)).toBeHidden()
      expect(await column(page)).toEqual(await expected(page, 0, right))
      expect(await toggle(page).boundingBox()).toEqual(button)
      expect(await noOverflow(page)).toBe(true)
    })
  }
}

for (const width of [390, 1024, 1200, 1439]) {
  test(`AC-1 ${width}px: 사이드바와 접기 버튼이 없고 과목도 부르지 않는다`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 })
    const server = await start(page)
    await expect(heading(page)).toHaveText('용어 노트')
    await expect(sidebar(page)).toHaveCount(0)
    await expect(toggle(page)).toHaveCount(0)
    expect(server.count('GET /api/notes')).toBe(0)
    // 사이드바를 넣기 전과 같은 자리다(용어가 있는 노트는 1200px 이상에서 오른쪽 480px를 비운다)
    const client = await page.evaluate(() => document.documentElement.clientWidth)
    const gutter = width < 1024 ? 16 : 40
    const free = client - (width >= 1200 ? 480 : 0)
    const expectedWidth = Math.min(640, free - 2 * gutter)
    const rect = await column(page)
    expect(rect.width).toBe(expectedWidth)
    expect(Math.abs(rect.x - (free - expectedWidth) / 2)).toBeLessThanOrEqual(1)
  })
}

test.describe('1440px', () => {
  test.use({ viewport: { width: 1440, height: 900 } })

  test('AC-2 과목을 누르면 그 과목의 노트 목록이 열리고, 뒤로 가면 읽던 노트로 돌아온다. 선택 표시는 없다', async ({ page }) => {
    await start(page)
    const network = sidebar(page).getByRole('link', { name: /네트워크/ })
    await expect(network).toBeVisible()
    await expect(sidebar(page).locator('[aria-current]')).toHaveCount(0)
    await network.click()
    await expect(page).toHaveURL(/\/\?subject_id=1$/)
    await expect(heading(page)).toHaveText('네트워크')
    await page.goBack()
    await expect(page).toHaveURL(/\/notes\/11$/)
    await expect(heading(page)).toHaveText('용어 노트')
    await sidebar(page).getByRole('link', { name: '전체', exact: true }).click()
    await expect(page).toHaveURL(/\/$/)
    await expect(heading(page)).toHaveText('전체 노트')
  })

  test('AC-3 접은 상태를 노트 목록과 함께 기억한다', async ({ page }) => {
    await start(page, '/')
    await toggle(page).click()
    await page.getByRole('link', { name: /용어 노트/ }).click()
    await expect(heading(page)).toHaveText('용어 노트')
    await expect(toggle(page)).toHaveAttribute('aria-expanded', 'false')
    await expect(sidebar(page)).toBeHidden()
    await toggle(page).click()
    await expect(sidebar(page)).toBeVisible()
    await page.getByRole('link', { name: '목록', exact: true }).click()
    await expect(toggle(page)).toHaveAttribute('aria-expanded', 'true')
  })

  test('과목은 펼쳐져 있을 때만 부르고, 다른 노트로 옮겨도 다시 부르지 않는다', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('note-list.sidebar', 'closed'))
    const server = await start(page, '/notes/11')
    await expect(heading(page)).toHaveText('용어 노트')
    expect(server.count('GET /api/notes')).toBe(0)
    await toggle(page).click()
    await expect(sidebar(page).getByRole('link', { name: /네트워크/ })).toBeVisible()
    await page.evaluate(() => { history.pushState(null, '', '/notes/12'); dispatchEvent(new PopStateEvent('popstate')) })
    await expect(heading(page)).toHaveText('용어 없는 노트')
    await expect(sidebar(page).getByRole('link', { name: /네트워크/ })).toBeVisible()
    expect(server.count('GET /api/notes')).toBe(1)
  })

  test('긴 노트를 내려도 사이드바가 헤더 아래에 남고, 항목이 창보다 길면 안에서 스크롤한다', async ({ page }) => {
    await start(page, '/notes/13')
    await expect(sidebar(page).getByRole('link', { name: /네트워크/ })).toBeVisible()
    const before = await sidebar(page).boundingBox()
    await page.evaluate(() => window.scrollTo(0, 1500))
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(1500)
    expect(await sidebar(page).boundingBox()).toEqual(before)
    await page.setViewportSize({ width: 1440, height: 240 })
    await sidebar(page).getByRole('link', { name: /AI/ }).scrollIntoViewIfNeeded()
    await expect(sidebar(page).getByRole('link', { name: /AI/ })).toBeInViewport()
  })

  test('AC-4 즐겨찾기 용어와 노트 용어는 같은 자리에 하나만 열리고 본문은 그대로다', async ({ page }) => {
    await start(page)
    await expect(page.getByText(HINT)).toBeVisible()
    const before = await column(page)
    await fold(page).click()
    await favorite(page, 'TLS').click()
    await expect(sheet(page, 'TLS').getByText('TLS 합성 설명')).toBeVisible()
    await expect(page.getByText(HINT)).toHaveCount(0)
    const place = await sheet(page, 'TLS').boundingBox()
    expect(await column(page)).toEqual(before)
    // 즐겨찾기 → 노트 용어: 새 설명이 포커스를 갖는다
    await noteTerm(page).click()
    await expect(sheet(page, 'DNS').getByText('DNS 합성 설명')).toBeVisible()
    await expect(page.getByRole('dialog')).toHaveCount(1)
    await expect(sheet(page, 'DNS').getByRole('heading', { name: 'DNS' })).toBeFocused()
    expect(await sheet(page, 'DNS').boundingBox()).toEqual(place)
    expect(await column(page)).toEqual(before)
    // 노트 용어 → 즐겨찾기
    await favorite(page, '캐시').click()
    await expect(sheet(page, '캐시').getByText('캐시 합성 설명')).toBeVisible()
    await expect(page.getByRole('dialog')).toHaveCount(1)
    await expect(sheet(page, '캐시').getByRole('heading', { name: '캐시' })).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await expect(favorite(page, '캐시')).toBeFocused()
    expect(await column(page)).toEqual(before)
    // 노트 용어를 닫으면 노트 용어로 돌아간다
    await noteTerm(page).click()
    await page.keyboard.press('Escape')
    await expect(noteTerm(page)).toBeFocused()
  })

  test('같은 용어가 본문과 즐겨찾기에 있으면 양쪽에 열린 표시를 하고 aria-controls가 열린 패널을 가리킨다', async ({ page }) => {
    await start(page)
    await fold(page).click()
    for (const opener of [favorite(page, 'DNS'), noteTerm(page)]) {
      await opener.click()
      await expect(sheet(page, 'DNS')).toBeVisible()
      const id = (await sheet(page, 'DNS').getAttribute('id'))!
      for (const item of [favorite(page, 'DNS'), noteTerm(page)]) {
        await expect(item).toHaveAttribute('aria-expanded', 'true')
        await expect(item).toHaveAttribute('aria-controls', id)
      }
      await page.keyboard.press('Escape')
      await expect(noteTerm(page)).toHaveAttribute('aria-expanded', 'false')
      await expect(favorite(page, 'DNS')).toHaveAttribute('aria-expanded', 'false')
      await expect(opener).toBeFocused()
    }
  })

  test('용어가 없는 노트는 즐겨찾기 용어를 열 때만 오른쪽을 비운다', async ({ page }) => {
    await start(page, '/notes/12')
    await fold(page).click()
    await favorite(page, 'TLS').click()
    await expect(sheet(page, 'TLS')).toBeVisible()
    expect(await column(page)).toEqual(await expected(page, 248, 480))
    expect(await noOverflow(page)).toBe(true)
    await page.keyboard.press('Escape')
    await expect(sheet(page, 'TLS')).toBeHidden()
    expect(await column(page)).toEqual(await expected(page, 248, 0))
  })

  test('설명을 연 채 즐겨찾기나 사이드바를 접으면 접은 버튼으로, 창을 줄이면 본문으로 포커스가 간다', async ({ page }) => {
    await start(page)
    await fold(page).click()
    await favorite(page, 'TLS').click()
    await fold(page).click()
    await page.keyboard.press('Escape')
    await expect(fold(page)).toBeFocused()
    await fold(page).click()
    await favorite(page, 'TLS').click()
    await toggle(page).click()
    await page.keyboard.press('Escape')
    await expect(toggle(page)).toBeFocused()
    await toggle(page).click()
    await favorite(page, 'TLS').click()
    await page.setViewportSize({ width: 1300, height: 900 })
    await expect(sidebar(page)).toHaveCount(0)
    await expect(sheet(page, 'TLS')).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(sheet(page, 'TLS')).toBeHidden()
    await expect(page.locator('article')).toBeFocused()
  })

  test('AC-6 비로그인: 즐겨찾기가 없고, 퀴즈를 누르면 용어 설명을 닫고 로그인 안내를 열며 닫으면 퀴즈로 돌아온다', async ({ page }) => {
    const server = await start(page, '/notes/11', (item) => { item.role = 'visitor' })
    const quiz = sidebar(page).getByRole('button', { name: '오늘의 퀴즈' })
    await expect(quiz).toBeVisible()
    await expect(fold(page)).toHaveCount(0)
    await noteTerm(page).click()
    await expect(sheet(page, 'DNS')).toBeVisible()
    await quiz.click()
    await expect(login(page)).toBeVisible()
    await expect(sheet(page, 'DNS')).toBeHidden()
    await page.keyboard.press('Escape')
    await expect(login(page)).toBeHidden()
    await expect(quiz).toBeFocused()
    expect(server.count('GET /api/favorites')).toBe(0)
  })

  test('AC-6 과목을 불러오지 못해도 노트를 읽고, 사이드바에는 전체만 있으며 오류를 알리지 않는다', async ({ page }) => {
    await start(page, '/notes/11', (item) => { item.list = (route) => route.fulfill({ status: 503, json: error('service_unavailable') }) })
    await expect(heading(page)).toHaveText('용어 노트')
    await expect(sidebar(page).getByRole('navigation', { name: '과목' }).getByRole('link')).toHaveText(['전체'])
    await expect(page.getByRole('alert')).toHaveCount(0)
  })

  test('노트를 불러오지 못했거나 찾을 수 없어도 사이드바가 있고 안내는 본문 자리에 있다', async ({ page }) => {
    const server = await start(page, '/notes/11', (item) => { item.note = (route) => route.fulfill({ status: 500, json: error('internal_error') }) })
    const alert = page.getByRole('alert')
    await expect(alert).toContainText('노트를 불러오지 못했어요')
    const box = (await alert.boundingBox())!
    expect({ x: Math.round(box.x), width: Math.round(box.width) }).toEqual(await expected(page, 248, 0))
    // 본문이 없는 화면에서 연 설명을 닫을 때, 사이드바가 사라졌으면 안내의 버튼으로 간다
    await fold(page).click()
    await favorite(page, 'TLS').click()
    await expect(sheet(page, 'TLS')).toBeVisible()
    await page.setViewportSize({ width: 1300, height: 900 })
    await expect(sidebar(page)).toHaveCount(0)
    await page.keyboard.press('Escape')
    await expect(page.getByRole('button', { name: '다시 시도' })).toBeFocused()
    await page.setViewportSize({ width: 1440, height: 900 })
    server.note = null
    await page.goto('/notes/999')
    await expect(page.getByText('찾을 수 없는 노트예요')).toBeVisible()
    await expect(sidebar(page).getByRole('link', { name: /네트워크/ })).toBeVisible()
  })

  const expired = (route: Route) => route.fulfill({ status: 401, json: error('login_required') })
  test('로그인 만료: 즐겨찾기 목록, 즐겨찾기에서 연 설명, 노트 용어의 저장이 401이면 설명을 닫고 로그인 안내 하나만 연다', async ({ page }) => {
    const server = await start(page, '/notes/11', (item) => { item.favorites = expired })
    await noteTerm(page).click()
    await expect(sheet(page, 'DNS')).toBeVisible()
    await fold(page).click()
    await expect(login(page)).toBeVisible()
    await expect(page.getByRole('dialog')).toHaveCount(1)
    await expect(fold(page)).toHaveCount(0)

    server.favorites = null
    server.save = expired
    for (const opener of ['favorite', 'note'] as const) {
      await page.goto('/notes/11')
      await fold(page).click()
      await expect(favorite(page, 'DNS')).toBeVisible()
      await (opener === 'favorite' ? favorite(page, 'DNS') : noteTerm(page)).click()
      await sheet(page, 'DNS').getByRole('button', { name: '즐겨찾기함' }).click()
      await expect(login(page)).toBeVisible()
      await expect(page.getByRole('dialog')).toHaveCount(1)
      await expect(fold(page)).toHaveCount(0)
      await page.keyboard.press('Escape')
      await expect(login(page)).toBeHidden()
      if (opener === 'note') await expect(noteTerm(page)).toBeFocused()
    }
  })

  test('로그아웃하면 운영자의 과목이 비로그인 화면에 남지 않는다', async ({ page }) => {
    await start(page, '/notes/11', (item) => { item.role = 'operator' })
    const secret = sidebar(page).getByRole('link', { name: /운영자만 보는 과목/ })
    await expect(secret).toBeVisible()
    await page.getByRole('button', { name: '내 계정' }).click()
    await page.getByRole('menuitem', { name: '로그아웃' }).click()
    await page.goto('/notes/11')
    await expect(sidebar(page).getByRole('button', { name: '오늘의 퀴즈' })).toBeVisible()
    await expect(sidebar(page).getByRole('link', { name: /네트워크/ })).toBeVisible()
    await expect(secret).toHaveCount(0)
  })

  test('로그아웃 확인이 실패하면 설명은 닫히고 포커스는 계정 메뉴에 남으며, 과목은 새로 받을 때까지 비운다', async ({ page }) => {
    const server = await start(page, '/notes/11', (item) => { item.role = 'operator' })
    const secret = sidebar(page).getByRole('link', { name: /운영자만 보는 과목/ })
    await expect(secret).toBeVisible()
    await noteTerm(page).click()
    await fold(page).click()
    await favorite(page, 'TLS').click()
    await expect(sheet(page, 'TLS')).toBeVisible()
    server.meStatus = 500
    await page.getByRole('button', { name: '내 계정' }).click()
    await page.getByRole('menuitem', { name: '로그아웃' }).click()
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await expect(secret).toHaveCount(0)
    expect(await page.evaluate(() => document.activeElement?.closest('header') !== null && document.activeElement !== document.body)).toBe(true)
  })

  test('노트 목록이 새로 받은 노트 수를 읽기 화면도 쓴다', async ({ page }) => {
    const server = await start(page)
    await expect(sidebar(page).getByRole('link', { name: /네트워크/ })).toContainText('2')
    server.subjects = [{ id: 1, name: '네트워크', note_count: 9 }]
    await page.getByRole('link', { name: '목록', exact: true }).click()
    await expect(sidebar(page).getByRole('link', { name: /네트워크/ })).toContainText('9')
    await page.getByRole('link', { name: /용어 노트/ }).click()
    await expect(heading(page)).toHaveText('용어 노트')
    await expect(sidebar(page).getByRole('link', { name: /네트워크/ })).toContainText('9')
  })

  test('AI 설명과 즐겨찾기 설명은 하나만 열리고, 글을 고른 채 사이드바를 접으면 선택 버튼이 사라진다', async ({ page }) => {
    await start(page, '/notes/12')
    const ai = page.getByRole('button', { name: 'AI 설명', exact: true })
    const select = () => page.locator('[data-note-body] p').first().dblclick({ position: { x: 20, y: 12 } })
    await select()
    await expect(ai).toBeVisible()
    await toggle(page).click()
    await expect(ai).toHaveCount(0)
    await toggle(page).click()
    await fold(page).click()
    await favorite(page, 'TLS').click()
    await expect(sheet(page, 'TLS')).toBeVisible()
    await select()
    await ai.click()
    await expect(sheet(page, 'TLS')).toBeHidden()
    await expect(page.getByRole('dialog')).toHaveCount(1)
    await favorite(page, 'TLS').click()
    await expect(sheet(page, 'TLS')).toBeVisible()
    await expect(page.getByRole('dialog')).toHaveCount(1)
  })

  test('로그인한 사용자가 오늘의 퀴즈를 누르면 퀴즈로 간다', async ({ page }) => {
    await start(page)
    await sidebar(page).getByRole('link', { name: '오늘의 퀴즈' }).click()
    await expect(page).toHaveURL(/\/quiz$/)
  })
})
