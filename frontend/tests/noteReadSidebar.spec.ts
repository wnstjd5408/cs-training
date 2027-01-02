import { expect, test } from '@playwright/test'
import type { Page, Route } from '@playwright/test'

// MEG-393·MEG-398 PC 노트 읽기(1024px 이상)의 왼쪽 사이드바. 확대·잠시 접기·꺼내기는 아래 MEG-398 묶음이 본다. playwright.notes.config.ts(가짜 API 끔)에서 합성 HTTP 응답으로 돈다.
// 'AI에게 질문' 패널·떠 있는 창·전체 화면과 함께 쓰는 경우는 agentPanelResize.spec.ts가 본다.
// 자리와 폭은 스크롤 막대를 뺀 폭(clientWidth)으로 계산해 비교한다.
type Role = 'visitor' | 'member' | 'operator'
const LABELS = ['TLS', 'DNS', '캐시']
const error = (code: string) => ({ error: { code, message: '합성 오류', request_id: 'r' } })
const subjects = [{ id: 1, name: '네트워크', note_count: 2 }, { id: 2, name: 'AI', note_count: 1 }]
const HINT = '밑줄 친 용어를 누르면 여기에 설명이 나와요.'
const LONG = Array.from({ length: 60 }, (_, index) => `긴 문단 ${index + 1}번입니다. 화면을 넘기려고 넣은 합성 문장이에요.`).join('\n\n')
// 폭이 조금만 바뀌어도 줄 수가 달라지게 문장 길이를 조금씩 다르게 둔다.
const wrap = (name: string, count: number, mark = '', gap = '\n\n') => Array.from({ length: count }, (_, index) =>
  `${mark}${name} ${index + 1}번입니다. ${'줄바꿈을 보려고 길게 이어 쓴 합성 문장입니다. '.repeat(6 + index % 5)}`.trim()).join(gap)
const NOTES: Record<number, { title: string; body: string; term: boolean }> = {
  11: { title: '용어 노트', body: 'DNS에 물어 주소를 찾아요. 이 문장은 합성 자료이고 줄을 채우려고 조금 길게 적었어요.', term: true },
  12: { title: '용어 없는 노트', body: '강조한 용어가 없는 합성 노트예요. 줄을 채우려고 문장을 조금 길게 적었어요.', term: false },
  13: { title: '긴 노트', body: `DNS로 시작하는 긴 노트예요.\n\n${LONG}`, term: true },
  14: { title: '줄바꿈이 많은 노트', body: `${wrap('앞 문단', 20)}\n\nDNS가 가운데에 있는 문단이에요.\n\n${wrap('뒤 문단', 20)}\n\n${wrap('긴 항목', 40, '1. ', '\n')}\n\n${wrap('끝 문단', 10)}`, term: true },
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
          can_favorite: true, ...(this.role === 'visitor' ? {} : { is_favorite: false }),
          glossary_terms: note.term ? [{ term_id: 2, label: 'DNS' }] : [], glossary_spans: note.term ? [{ term_id: 2, start: note.body.indexOf('DNS'), end: note.body.indexOf('DNS') + 3 }] : [],
        } })
      }
      if (path === '/api/term-views') return route.fulfill({ json: { recorded: true } })
      if (path === '/api/note-favorites') return route.fulfill({ json: { notes: [] } })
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
  for (const width of [1360, 1440, 1696, 1920]) {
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
      await expect.poll(() => column(page)).toEqual(await expected(page, 0, right))
      expect(await toggle(page).boundingBox()).toEqual(button)
      expect(await noOverflow(page)).toBe(true)
    })
  }
}

for (const width of [390, 1023]) {
  test(`AC-1 ${width}px: 사이드바와 접기 버튼이 없고 과목도 부르지 않는다`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 })
    const server = await start(page)
    await expect(heading(page)).toHaveText('용어 노트')
    await expect(sidebar(page)).toHaveCount(0)
    await expect(toggle(page)).toHaveCount(0)
    expect(server.count('GET /api/notes')).toBe(0)
    const client = await page.evaluate(() => document.documentElement.clientWidth)
    const free = Math.min(560, client) // 모바일 배치의 최대 폭
    const rect = await column(page)
    expect(rect.width).toBe(free - 32)
    expect(Math.abs(rect.x - (client - rect.width) / 2)).toBeLessThanOrEqual(1)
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

  test('설명을 연 채 즐겨찾기나 사이드바를 접으면 접은 버튼으로 포커스가 간다', async ({ page }) => {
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
    // 본문이 없는 화면에서 연 설명을 닫아도 누른 용어로 돌아간다
    await fold(page).click()
    await favorite(page, 'TLS').click()
    await expect(sheet(page, 'TLS')).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(favorite(page, 'TLS')).toBeFocused()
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

// MEG-398 확대해도 사이드바를 유지하고(1024px 이상), 좁은 폭에서는 설명을 연 동안 잠시 접는다. 마우스를 올리면 접힌 사이드바가 떠서 나온다.
const edge = (page: Page) => page.locator('[data-sidebar-edge]')
const stored = (page: Page) => page.evaluate(() => localStorage.getItem('note-list.sidebar'))
const away = (page: Page) => page.mouse.move(700, 500)

for (const width of [1024, 1110, 1261, 1387]) {
  test(`MEG-398 ${width}px: 펼침, 설명 열기, 접힘에서 본문이 승인된 자리에 있고, 설명을 닫으면 사이드바와 포커스가 돌아온다`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 })
    await start(page)
    const roomy = width >= 1360
    await expect(sidebar(page)).toBeVisible()
    await expect.poll(() => column(page)).toEqual(await expected(page, 248, roomy ? 480 : 0))
    await expect(page.getByText(HINT)).toBeVisible({ visible: roomy })
    await noteTerm(page).click()
    await expect(sheet(page, 'DNS').getByText('DNS 합성 설명')).toBeVisible()
    await expect(sidebar(page)).toBeVisible({ visible: roomy })
    await expect(toggle(page)).toHaveAttribute('aria-expanded', String(roomy))
    await expect.poll(() => column(page)).toEqual(await expected(page, roomy ? 248 : 0, 480))
    expect(await noOverflow(page)).toBe(true)
    await page.keyboard.press('Escape')
    await expect(sidebar(page)).toBeVisible()
    await expect(noteTerm(page)).toBeFocused()
    await expect.poll(() => column(page)).toEqual(await expected(page, 248, roomy ? 480 : 0))
    expect(await stored(page)).toBeNull() // 잠시 접힌 것은 기억하지 않는다
    // 직접 접으면 1200px 이상에서 오른쪽 자리를 비우고, 설명을 여닫아도 접힌 채다
    await toggle(page).click()
    await expect(sidebar(page)).toBeHidden()
    await expect.poll(() => column(page)).toEqual(await expected(page, 0, width >= 1200 ? 480 : 0))
    await expect(page.getByText(HINT)).toBeVisible({ visible: width >= 1200 })
    await noteTerm(page).click()
    await expect.poll(() => column(page)).toEqual(await expected(page, 0, 480))
    await page.keyboard.press('Escape')
    await expect(sidebar(page)).toBeHidden()
    expect(await stored(page)).toBe('closed')
    expect(await noOverflow(page)).toBe(true)
  })
}

test.describe('MEG-398 1261px', () => {
  test.use({ viewport: { width: 1261, height: 900 } })

  test('버튼이나 왼쪽 끝에 마우스를 올리면 본문을 움직이지 않고 떠서 나오고, 벗어나면 들어가며, 누르면 고정된다', async ({ page }) => {
    const server = await start(page, '/notes/11')
    await toggle(page).click()
    await expect(sidebar(page)).toBeHidden()
    // 방금 눌러 접은 버튼 위에 마우스가 그대로 있으면 나오지 않는다
    await page.waitForTimeout(400)
    await expect(sidebar(page)).toBeHidden()
    await away(page)
    const body = await column(page)
    const lists = server.count('GET /api/notes')
    for (const place of ['button', 'edge'] as const) {
      if (place === 'button') await toggle(page).hover()
      else await page.mouse.move(3, 500)
      await expect(sidebar(page)).toBeVisible()
      await expect.poll(async () => { const box = (await sidebar(page).boundingBox())!; return [box.x, box.y, box.width, box.height] }).toEqual([8, 64, 248, 828])
      await expect(toggle(page)).toHaveAttribute('aria-expanded', 'false')
      expect(await column(page)).toEqual(body)
      await sidebar(page).getByRole('link', { name: /네트워크/ }).hover()
      await page.waitForTimeout(400)
      await expect(sidebar(page)).toBeVisible()
      await away(page)
      await expect(sidebar(page)).toBeHidden()
    }
    expect(server.count('GET /api/notes')).toBe(lists)
    await toggle(page).hover()
    await expect(sidebar(page)).toBeVisible()
    await toggle(page).click()
    await away(page)
    await page.waitForTimeout(400)
    await expect(sidebar(page)).toBeVisible()
    await expect(toggle(page)).toHaveAttribute('aria-expanded', 'true')
    await expect.poll(async () => (await sidebar(page).boundingBox())!.x).toBe(0)
  })

  test('떠 있는 사이드바에서 용어를 열면 마우스가 벗어난 뒤 들어가고, 설명을 닫으면 버튼으로 포커스가 간다', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('note-list.sidebar', 'closed'))
    await start(page)
    await expect(heading(page)).toHaveText('용어 노트')
    await toggle(page).hover()
    await fold(page).click()
    await favorite(page, 'TLS').click()
    await expect(sheet(page, 'TLS')).toBeVisible()
    await expect(sidebar(page)).toBeVisible()
    await away(page)
    await expect(sidebar(page)).toBeHidden()
    await page.keyboard.press('Escape')
    await expect(sheet(page, 'TLS')).toBeHidden()
    await expect(toggle(page)).toBeFocused()
  })

  test('Esc는 떠 있는 사이드바를 먼저 닫고 그다음 설명을 닫는다. 안에 키보드 포커스가 있으면 마우스가 벗어나도 남는다', async ({ page }) => {
    await start(page)
    await noteTerm(page).click()
    await expect(sidebar(page)).toBeHidden()
    await toggle(page).hover()
    await expect(sidebar(page)).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(sidebar(page)).toBeHidden()
    await expect(sheet(page, 'DNS')).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(sheet(page, 'DNS')).toBeHidden()
    await expect(sidebar(page)).toBeVisible()

    await toggle(page).click()
    await away(page)
    await expect(sidebar(page)).toBeHidden()
    await toggle(page).focus()
    await page.keyboard.press('Tab')
    expect(await page.evaluate(() => document.activeElement?.closest('aside'))).toBeNull() // 접힌 안으로 가지 않는다
    await toggle(page).hover()
    await fold(page).focus()
    await page.keyboard.press('Shift+Tab')
    await page.keyboard.press('Tab')
    await expect(fold(page)).toBeFocused()
    await away(page)
    await page.waitForTimeout(500)
    await expect(sidebar(page)).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(sidebar(page)).toBeHidden()
    await expect(toggle(page)).toBeFocused()
  })

  test('설명을 연 채 접힌 버튼을 누르면 설명을 닫고 펼치며 포커스는 버튼에 남는다', async ({ page }) => {
    await start(page)
    await toggle(page).click()
    await noteTerm(page).click()
    await expect(sheet(page, 'DNS')).toBeVisible()
    await toggle(page).click()
    await expect(sheet(page, 'DNS')).toBeHidden()
    await expect(sidebar(page)).toBeVisible()
    await expect(toggle(page)).toBeFocused()
    expect(await stored(page)).toBe('open')
  })

  test('비로그인: 떠 있는 사이드바의 오늘의 퀴즈로 연 로그인 안내를 닫으면 버튼으로 포커스가 간다', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('note-list.sidebar', 'closed'))
    await start(page, '/notes/11', (item) => { item.role = 'visitor' })
    for (const path of ['/notes/11', '/']) {
      await page.goto(path)
      await expect(heading(page)).toBeVisible()
      await away(page)
      await toggle(page).hover()
      await sidebar(page).getByRole('button', { name: '오늘의 퀴즈' }).click()
      await expect(login(page)).toBeVisible()
      await page.keyboard.press('Escape')
      await expect(login(page)).toBeHidden()
      await expect(toggle(page)).toBeFocused()
    }
  })

  // 접는 동안 본문의 왼쪽 자리를 프레임마다 모은다.
  const watch = (page: Page) => page.evaluate(() => {
    const seen: number[] = []
    Object.assign(window, { seen })
    const until = performance.now() + 700
    const step = () => {
      seen.push(Math.round(document.querySelector('main')!.getBoundingClientRect().x))
      if (performance.now() < until) requestAnimationFrame(step)
    }
    step()
  })
  const places = async (page: Page) => {
    await page.waitForTimeout(800)
    return page.evaluate(() => [...new Set((window as unknown as { seen: number[] }).seen)])
  }

  test('접을 때는 부드럽게 옮겨 가고, 창 폭이 바뀌거나 「동작 줄이기」를 켜면 바로 바뀐다', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    await start(page)
    await expect(heading(page)).toHaveText('용어 노트')
    await watch(page)
    await toggle(page).click()
    expect((await places(page)).length).toBeGreaterThan(3)
    await toggle(page).click()
    await page.waitForTimeout(400)
    await watch(page)
    await page.setViewportSize({ width: 1387, height: 900 })
    expect((await places(page)).length).toBeLessThanOrEqual(2)
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await watch(page)
    await toggle(page).click()
    expect((await places(page)).length).toBeLessThanOrEqual(2)
    await expect(sidebar(page)).toBeHidden()
  })
})

// 폭 550px과 640px에서 줄 수가 달라지는 긴 노트로 본다. 재는 곳은 글자 높이 하나(약 28px)보다 적게 움직여야 한다.
test.describe('MEG-398 읽던 자리', () => {
  test.beforeEach(({ page }) => page.emulateMedia({ reducedMotion: 'no-preference' }))
  const topOf = (page: Page, text: string) => page.locator('[data-note-body] :is(p, li)').filter({ hasText: text }).last().evaluate((element) => element.getBoundingClientRect().top)
  const bodyHeight = (page: Page) => page.locator('[data-note-body]').evaluate((element) => element.getBoundingClientRect().height)
  // 글꼴이 늦게 오면 사이드바와 상관없이 줄바꿈이 바뀌므로, 글꼴을 다 불러온 뒤에 높이를 잰다(MEG-422).
  async function startWithFonts(page: Page, change?: (server: Server) => void) {
    const server = await start(page, '/notes/14', change)
    await expect(noteTerm(page)).toBeVisible()
    await page.evaluate(async () => { await document.fonts.ready })
    return server
  }
  // 본문의 움직임이 끝나고 자리 맞추기도 끝날 때까지 기다린다.
  const settled = (page: Page) => page.evaluate(async () => {
    const main = document.querySelector('main')!
    const frame = () => new Promise(requestAnimationFrame)
    const until = performance.now() + 500 // 자리 맞추기가 적어도 이어지는 시간(0.3초)보다 길다
    while (performance.now() < until || main.getAnimations().length > 0) await frame()
    await frame()
  })

  // 고른 문단을 헤더 조금 아래에 두고, 바꾼 뒤 움직임이 끝났을 때 얼마나 옮겨졌는지 잰다.
  async function moved(page: Page, text: string, change: () => Promise<void>) {
    await page.locator('[data-note-body] :is(p, li)').filter({ hasText: text }).last().evaluate((element) => window.scrollBy({ top: element.getBoundingClientRect().top - 90, behavior: 'instant' }))
    await page.waitForTimeout(100)
    const before = await topOf(page, text)
    const height = await bodyHeight(page)
    await change()
    await settled(page)
    expect(Math.abs((await bodyHeight(page)) - height)).toBeGreaterThan(100) // 줄바꿈이 실제로 바뀌었다
    return Math.abs((await topOf(page, text)) - before)
  }

  for (const close of ['Esc', '닫기'] as const) {
    test(`1110px: 누른 용어는 열고 ${close}로 닫아도 같은 높이에 있고, 멀리 내려가 읽었으면 읽던 문단을 지킨다`, async ({ page }) => {
      await page.setViewportSize({ width: 1110, height: 900 })
      await startWithFonts(page)
      const closeIt = async () => {
        if (close === 'Esc') await page.keyboard.press('Escape')
        else await sheet(page, 'DNS').getByRole('button', { name: '닫기' }).click()
        await expect(sheet(page, 'DNS')).toBeHidden()
      }
      await noteTerm(page).evaluate((element) => element.scrollIntoView({ block: 'center' }))
      const top = async () => (await noteTerm(page).boundingBox())!.y
      const before = await top()
      const height = await bodyHeight(page)
      await noteTerm(page).click()
      await expect(sheet(page, 'DNS')).toBeVisible()
      await settled(page)
      expect(Math.abs((await bodyHeight(page)) - height)).toBeGreaterThan(100)
      expect(Math.abs((await top()) - before)).toBeLessThanOrEqual(2)
      await closeIt()
      await settled(page)
      expect(Math.abs((await top()) - before)).toBeLessThanOrEqual(2)

      await noteTerm(page).click()
      await expect(sheet(page, 'DNS')).toBeVisible()
      await settled(page)
      expect(await moved(page, '긴 항목 25번', closeIt)).toBeLessThanOrEqual(28) // 긴 목록의 가운데
    })
  }

  test('1370px: 버튼으로 접고 펼 때 읽던 문단을 지키고, 그 사이 다른 스크롤은 되돌리지 않는다', async ({ page }) => {
    await page.setViewportSize({ width: 1370, height: 900 })
    await startWithFonts(page)
    for (const text of ['뒤 문단 9번', '긴 항목 20번']) {
      for (let count = 0; count < 2; count += 1) expect(await moved(page, text, () => toggle(page).click())).toBeLessThanOrEqual(28)
    }
    await toggle(page).click()
    await page.evaluate(() => window.scrollTo({ top: 900, behavior: 'instant' }))
    await settled(page)
    expect(await page.evaluate(() => window.scrollY)).toBe(900)
  })

  test('1110px: 저장하다 세션이 끝나 열린 로그인 안내를 닫아도 읽던 문단을 지킨다', async ({ page }) => {
    await page.setViewportSize({ width: 1110, height: 900 })
    const server = await startWithFonts(page)
    server.save = (route) => route.fulfill({ status: 401, json: error('login_required') })
    await noteTerm(page).click()
    await sheet(page, 'DNS').getByRole('button', { name: /^즐겨찾기/ }).click()
    await expect(login(page)).toBeVisible()
    await expect(sidebar(page)).toBeHidden() // 로그인 안내가 오른쪽에 있는 동안에도 잠시 접힌다
    await settled(page)
    expect(await moved(page, '뒤 문단 9번', async () => {
      await page.keyboard.press('Escape')
      await expect(sidebar(page)).toBeVisible()
    })).toBeLessThanOrEqual(28)
  })

  test('비로그인: 퀴즈 안내를 닫고 더 내려 읽다가 접어도 옛 자리로 돌아가지 않는다', async ({ page }) => {
    await page.setViewportSize({ width: 1370, height: 900 })
    await startWithFonts(page, (item) => { item.role = 'visitor' })
    await page.evaluate(() => window.scrollTo({ top: 800, behavior: 'instant' }))
    await sidebar(page).getByRole('button', { name: '오늘의 퀴즈' }).click()
    await page.keyboard.press('Escape')
    await expect(login(page)).toBeHidden()
    expect(await moved(page, '긴 항목 25번', () => toggle(page).click())).toBeLessThanOrEqual(28)
  })

  // 느린 기기를 CPU 감속으로 흉내 낸다. 0.3초가 지나도 본문이 움직이고 있는 경우다(MEG-422).
  const slowDown = async (page: Page, rate: number) => {
    const session = await page.context().newCDPSession(page)
    await session.send('Emulation.setCPUThrottlingRate', { rate })
  }
  test('MEG-422 1110px: 화면이 느려도 누른 용어는 열고 닫은 뒤 같은 높이에 있다', async ({ page }) => {
    test.slow()
    await page.setViewportSize({ width: 1110, height: 900 })
    await startWithFonts(page)
    await noteTerm(page).evaluate((element) => element.scrollIntoView({ block: 'center' }))
    const top = async () => (await noteTerm(page).boundingBox())!.y
    const before = await top()
    const height = await bodyHeight(page)
    await slowDown(page, 6)
    for (let count = 0; count < 2; count += 1) {
      await noteTerm(page).click()
      await expect(sheet(page, 'DNS')).toBeVisible()
      await settled(page)
      expect(Math.abs((await bodyHeight(page)) - height)).toBeGreaterThan(100)
      expect(Math.abs((await top()) - before)).toBeLessThanOrEqual(2)
      await page.keyboard.press('Escape')
      await expect(sheet(page, 'DNS')).toBeHidden()
      await settled(page)
      expect(Math.abs((await top()) - before)).toBeLessThanOrEqual(2)
    }
  })

  // 움직임을 3초로 늘려, 기기 속도와 상관없이 0.3초가 지난 뒤의 동작을 본다.
  const SLOW_MOTION = 'main { transition-duration: 3s !important; }'
  const isMoving = (page: Page) => page.evaluate(() => document.querySelector('main')!.getAnimations().length > 0)
  for (const scroll of [false, true]) {
    test(`MEG-422 1110px: 움직임이 0.3초보다 길 때 ${scroll ? '스크롤하면 맞추기를 멈추고 되돌리지 않는다' : '끝날 때까지 같은 높이를 지킨다'}`, async ({ page }) => {
      await page.setViewportSize({ width: 1110, height: 900 })
      await startWithFonts(page)
      await page.addStyleTag({ content: SLOW_MOTION })
      await noteTerm(page).evaluate((element) => element.scrollIntoView({ block: 'center' }))
      const top = async () => (await noteTerm(page).boundingBox())!.y
      const before = await top()
      const height = await bodyHeight(page)
      await noteTerm(page).click()
      await expect(sheet(page, 'DNS')).toBeVisible()
      await page.waitForTimeout(800)
      expect(await isMoving(page)).toBe(true)
      if (scroll) await page.evaluate(() => window.scrollTo({ top: 300, behavior: 'instant' }))
      await settled(page)
      expect(Math.abs((await bodyHeight(page)) - height)).toBeGreaterThan(100)
      if (scroll) expect(await page.evaluate(() => window.scrollY)).toBe(300)
      else expect(Math.abs((await top()) - before)).toBeLessThanOrEqual(2)
      expect(await page.evaluate(() => document.documentElement.style.overflowAnchor)).toBe('') // 끝나면 브라우저 기본 동작으로 돌아온다
    })
  }

  // 설명을 닫으면 본문이 넓어지며 문서가 짧아진다. 그동안 끝에 걸린 것과 사용자가 끝으로 간 것을 구별해야 한다.
  test('MEG-422 1110px: 문서가 짧아지는 동안 끝으로 스크롤하면 끌려 올라가지 않는다', async ({ page }) => {
    await page.setViewportSize({ width: 1110, height: 900 })
    await startWithFonts(page)
    await noteTerm(page).evaluate((element) => element.scrollIntoView({ block: 'center' }))
    await noteTerm(page).click()
    await expect(sheet(page, 'DNS')).toBeVisible()
    await settled(page)
    await page.addStyleTag({ content: SLOW_MOTION })
    await page.keyboard.press('Escape')
    await expect(sheet(page, 'DNS')).toBeHidden()
    await page.waitForTimeout(800)
    expect(await isMoving(page)).toBe(true)
    await page.evaluate(() => window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'instant' }))
    await settled(page)
    expect(await page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight - window.scrollY)).toBeLessThanOrEqual(2)
  })
})

test('MEG-398 1110px: AI 설명을 열어도 사이드바가 잠시 접혔다가 돌아온다', async ({ page }) => {
  await page.setViewportSize({ width: 1110, height: 900 })
  await start(page, '/notes/12')
  await page.locator('[data-note-body] p').first().click({ clickCount: 3 })
  await page.getByRole('button', { name: 'AI 설명', exact: true }).click()
  await expect(page.getByRole('dialog')).toBeVisible()
  await expect(sidebar(page)).toBeHidden()
  await page.keyboard.press('Escape')
  await expect(sidebar(page)).toBeVisible()
})

test('MEG-398 접힌 채 인쇄해도 사이드바 자리가 남지 않고, 글을 끌어 왼쪽 끝에 닿아도 나오지 않는다', async ({ page }) => {
  await page.setViewportSize({ width: 1110, height: 900 })
  await page.addInitScript(() => localStorage.setItem('note-list.sidebar', 'closed'))
  await start(page)
  await expect(heading(page)).toHaveText('용어 노트')
  await page.mouse.move(700, 500)
  await page.mouse.down()
  await page.mouse.move(5, 500, { steps: 5 })
  await page.waitForTimeout(300)
  await expect(sidebar(page)).toBeHidden()
  await page.mouse.up()
  await page.emulateMedia({ media: 'print' })
  await page.setViewportSize({ width: 720, height: 1000 })
  const banner = (await page.getByRole('banner').boundingBox())!
  expect((await page.getByRole('main').boundingBox())!.y).toBeLessThanOrEqual(banner.y + banner.height + 1)
})

test('MEG-398 1110px: 창이 좁아져 접히면 사이드바 안의 포커스는 버튼으로 간다', async ({ page }) => {
  await page.setViewportSize({ width: 1400, height: 900 })
  await start(page)
  await noteTerm(page).click()
  await expect(sheet(page, 'DNS')).toBeVisible()
  await fold(page).focus()
  await page.setViewportSize({ width: 1110, height: 900 })
  await expect(sidebar(page)).toBeHidden()
  await expect(toggle(page)).toBeFocused()
})

test('MEG-398 노트 목록 1110px: 즐겨찾기 용어를 열면 잠시 접히고, 꺼내 볼 수 있으며, 닫으면 돌아온다', async ({ page }) => {
  await page.setViewportSize({ width: 1110, height: 900 })
  await start(page, '/')
  await fold(page).click()
  await favorite(page, 'TLS').click()
  await expect(sheet(page, 'TLS')).toBeVisible()
  await expect(sidebar(page)).toBeHidden()
  const main = page.getByRole('main')
  await expect.poll(async () => (await main.boundingBox())!.x).toBe(24)
  await away(page)
  await page.mouse.move(3, 500)
  await expect(sidebar(page)).toBeVisible()
  await favorite(page, '캐시').click()
  await expect(sheet(page, '캐시')).toBeVisible()
  await away(page)
  await expect(sidebar(page)).toBeHidden()
  await page.keyboard.press('Escape')
  await expect(sidebar(page)).toBeVisible()
  await expect(favorite(page, '캐시')).toBeFocused()
  await expect.poll(async () => (await main.boundingBox())!.x).toBe(296)
  expect(await noOverflow(page)).toBe(true)
})

test('MEG-398 노트 목록: 내려도 사이드바가 남고, 접으면 버튼이 가로줄로 바뀌며 목록이 부드럽게 옮겨 간다', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await page.setViewportSize({ width: 1110, height: 500 })
  const server = new Server()
  server.list = (route) => route.fulfill({ json: { subjects, notes: Array.from({ length: 40 }, (_, index) => ({ id: index + 100, title: `합성 노트 ${index}`, studied_on: null, subjects: [subjects[0]] })) } })
  await server.attach(page)
  await page.goto('/')
  await expect(page.getByRole('link', { name: /합성 노트 39/ })).toBeAttached()
  await page.evaluate(() => window.scrollTo({ top: 1200, behavior: 'instant' }))
  await expect.poll(async () => (await sidebar(page).boundingBox())!.y).toBe(56)
  const icon = () => toggle(page).locator('svg').innerHTML()
  const open = await icon()
  const seen = page.evaluate(() => new Promise<number>((resolve) => {
    const places = new Set<number>()
    const until = performance.now() + 700
    const step = () => {
      places.add(Math.round(document.querySelector('main')!.getBoundingClientRect().x))
      if (performance.now() < until) requestAnimationFrame(step)
      else resolve(places.size)
    }
    step()
  }))
  await toggle(page).click()
  expect(await seen).toBeGreaterThan(3)
  await expect(sidebar(page)).toBeHidden()
  expect(await icon()).not.toBe(open)
})

test.describe('MEG-398 터치 기기', () => {
  test.use({ viewport: { width: 1110, height: 800 }, hasTouch: true, isMobile: true })

  test('줄 높이가 44px이고, 버튼을 누르면 떠서 나오지 않고 바로 접고 펼친다', async ({ page }) => {
    await start(page)
    expect((await fold(page).boundingBox())!.height).toBe(44)
    await toggle(page).tap()
    await expect(sidebar(page)).toBeHidden()
    await expect(edge(page)).toHaveCount(1)
    await page.touchscreen.tap(4, 400)
    await page.waitForTimeout(400)
    await expect(sidebar(page)).toBeHidden()
    await toggle(page).tap()
    await expect(toggle(page)).toHaveAttribute('aria-expanded', 'true')
    await expect(sidebar(page)).toBeVisible()
  })
})
