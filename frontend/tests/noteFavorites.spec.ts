import { expect, test } from '@playwright/test'
import type { Page, Route } from '@playwright/test'
import { goInApp } from './inApp.ts'

// MEG-421 노트 즐겨찾기(E35·E36): 노트 읽기 상단의 별, 사이드바와 전체 목록의 노트·용어 묶음, 목록에서 해제하기.
// playwright.notes.config.ts(가짜 API 끔)에서 합성 HTTP 응답으로 돈다. 번호는 노트 즐겨찾기 PRD v0.3의 AC다.
// 정렬·비공개 제외·계정별 권한(AC-5·AC-8·AC-9의 서버 쪽)은 백엔드 시험이 본다.
type Role = 'visitor' | 'member' | 'operator'
const TERMS = ['TLS', 'CORS', 'DNS', '공개키', '캐시', '세션']
const title = (id: number) => `합성 노트 ${id}`
const error = (code: string) => ({ error: { code, message: '합성 오류', request_id: 'r' } })
const subject = { id: 1, name: '보안' }
const PRIVATE = 90
const LONG = Array.from({ length: 60 }, (_, index) => `긴 문단 ${index + 1}번입니다. 화면을 넘기려고 넣은 합성 문장이에요.`).join('\n\n')

type Handler = ((route: Route) => Promise<void> | void) | null

// 저장한 노트와 용어를 기억하는 합성 서버. notes·terms는 최근에 저장한 순서의 id다.
class Server {
  role: Role = 'member'
  notes: number[] = []
  terms: number[] = []
  calls: string[] = []
  readNote: Handler = null
  listNotes: Handler = null
  listTerms: Handler = null
  saveNote: Handler = null
  saveTerm: Handler = null
  count = (call: string) => this.calls.filter((item) => item === call).length

  async attach(page: Page) {
    await page.route((url) => url.pathname.startsWith('/api/'), async (route) => {
      const path = new URL(route.request().url()).pathname
      const call = `${route.request().method()} ${path}`
      this.calls.push(call)
      const id = Number(path.split('/').at(-1))
      if (path === '/api/me') return route.fulfill({ json: this.role === 'visitor' ? { authenticated: false } : { authenticated: true, role: this.role, display_name: '합성 사용자' } })
      if (path === '/api/auth/login') { this.role = 'member'; return route.fulfill({ json: { user: { role: 'member', display_name: '합성 사용자' } } }) }
      if (path === '/api/auth/logout') { this.role = 'visitor'; return route.fulfill({ status: 204 }) }
      if (path === '/api/notes') return route.fulfill({ json: { subjects: [{ ...subject, note_count: 1 }], notes: [{ id: 11, title: title(11), studied_on: null, subjects: [subject] }] } })
      if (path.startsWith('/api/notes/')) return this.readNote ? this.readNote(route) : this.sendNote(route)
      if (path === '/api/term-views') return route.fulfill({ json: { recorded: true } })
      if (path.startsWith('/api/glossary/')) return route.fulfill({ json: { term: { id, label: TERMS[id - 1], key: TERMS[id - 1] }, body_markdown: `${TERMS[id - 1]} 합성 설명`, images: [], is_favorite: this.terms.includes(id) } })
      if (path === '/api/recent-notes') return route.fulfill({ json: { notes: [] } })
      if (path.startsWith('/api/recent-notes/')) return route.fulfill({ status: 204 })
      if (this.role === 'visitor') return route.fulfill({ status: 401, json: error('login_required') })
      if (path === '/api/note-favorites') return this.listNotes ? this.listNotes(route) : this.sendNotes(route)
      if (path === '/api/favorites') return this.listTerms ? this.listTerms(route) : this.sendTerms(route)
      if (path.startsWith('/api/note-favorites/')) return this.saveNote ? this.saveNote(route) : this.storeNote(route)
      if (path.startsWith('/api/favorites/')) return this.saveTerm ? this.saveTerm(route) : this.storeTerm(route)
      return route.fulfill({ status: 404, json: error('not_found') })
    })
  }

  sendNote(route: Route) {
    const id = Number(new URL(route.request().url()).pathname.split('/').at(-1))
    if (id === 404 || (id === PRIVATE && this.role !== 'operator')) return route.fulfill({ status: 404, json: error('not_found') })
    return route.fulfill({ json: {
      id, revision: 1, title: title(id), studied_on: null, subjects: [subject], sources: [], body_markdown: `DNS로 시작해요.\n\n${LONG}`, images: {},
      glossary_terms: [{ term_id: 3, key: 'dns', label: 'DNS' }], glossary_spans: [{ term_id: 3, start: 0, end: 3 }],
      can_favorite: id !== PRIVATE, ...(this.role === 'visitor' ? {} : { is_favorite: this.notes.includes(id) }),
    } })
  }
  notesBody = () => ({ notes: this.notes.map((id) => ({ note: { id, title: title(id), subjects: [subject, { id: 2, name: '네트워크' }] }, favorited_at: '2026-12-30T15:30:00Z' })) }) // 한국 시각으로는 31일이다
  sendNotes(route: Route) { return route.fulfill({ json: this.notesBody() }) }
  sendTerms(route: Route) { return route.fulfill({ json: { favorites: this.terms.map((id) => ({ term: { id, label: TERMS[id - 1] }, favorited_at: '2026-12-29T15:30:00Z' })) } }) }
  private store(list: number[], route: Route) {
    const id = Number(new URL(route.request().url()).pathname.split('/').at(-1))
    const { favorited } = route.request().postDataJSON() as { favorited: boolean }
    return { id, favorited, next: [...(favorited ? [id] : []), ...list.filter((item) => item !== id)] }
  }
  storeNote(route: Route) {
    const { id, favorited, next } = this.store(this.notes, route)
    this.notes = next
    return route.fulfill({ json: { note_id: id, is_favorite: favorited } })
  }
  storeTerm(route: Route) {
    const { id, favorited, next } = this.store(this.terms, route)
    this.terms = next
    return route.fulfill({ json: { term_id: id, is_favorite: favorited } })
  }
}

const star = (page: Page) => page.getByRole('banner').getByRole('button', { name: '이 노트 즐겨찾기' })
const notice = (page: Page) => page.getByRole('banner').getByRole('alert')
const sidebar = (page: Page) => page.getByRole('complementary', { name: '사이드바' })
const fold = (page: Page) => sidebar(page).getByRole('button', { name: '즐겨찾기', exact: true })
const notes = (page: Page) => page.locator('[data-favorite-note]')
const terms = (page: Page) => page.locator('[data-favorite-term]')
const remove = (page: Page, name: string) => page.getByRole('button', { name: `${name} 즐겨찾기 해제`, exact: true })
const loginDialog = (page: Page) => page.getByRole('dialog', { name: '로그인이 필요해요' })
const pressed = (page: Page, value: boolean) => expect(star(page)).toHaveAttribute('aria-pressed', String(value))
// 줄의 자리가 바뀐 뒤 잠시 누르기를 받지 않는 시간을 넘긴다.
const settle = (page: Page) => page.waitForTimeout(550)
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
async function logout(page: Page) {
  await page.getByRole('button', { name: '내 계정' }).click()
  await page.getByRole('menuitem', { name: '로그아웃' }).click()
  await expect(page.getByRole('button', { name: '내 계정' })).toHaveCount(0)
}
// 새로 고치지 않고 로그인한다. 합성 서버는 계정을 가리지 않는다.
async function loginInApp(page: Page) {
  await goInApp(page, '/login')
  await submitLogin(page)
}
async function submitLogin(page: Page) {
  await page.getByLabel('이메일').fill('member@example.test')
  await page.getByLabel('비밀번호').fill('example-password')
  await page.getByRole('main').getByRole('button', { name: '로그인' }).click()
  await expect(page.getByRole('button', { name: '내 계정' })).toBeVisible()
}
async function unfold(page: Page) {
  await fold(page).click()
  await expect(sidebar(page).getByText('용어', { exact: true })).toBeVisible()
}

test.use({ viewport: { width: 1520, height: 900 } })

test.describe('상단의 별', () => {
  for (const [name, viewport] of [['휴대폰', { width: 390, height: 844 }], ['PC', { width: 1520, height: 900 }]] as const) {
    test(`AC-1 ${name}: 누르면 저장되고 다시 누르면 해제되며, 새로 고쳐도 같다${name === 'PC' ? '. 읽던 위치도 그대로다' : ''}`, async ({ page }) => {
      await page.setViewportSize(viewport)
      const server = await start(page, '/notes/11')
      await pressed(page, false)
      if (name === 'PC') await page.evaluate(() => scrollTo(0, 700)) // 휴대폰의 헤더는 스크롤하면 화면 밖이다
      const before = await page.evaluate(() => scrollY)
      await star(page).click()
      await pressed(page, true)
      expect(await page.evaluate(() => scrollY)).toBe(before)
      expect(server.notes).toEqual([11])
      await page.reload()
      await pressed(page, true)
      await star(page).click()
      await pressed(page, false)
      expect(server.notes).toEqual([])
      const box = (await star(page).boundingBox())!
      expect([box.width, box.height]).toEqual([44, 44])
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true)
    })
  }

  test('AC-7 기다리는 동안 모양이 그대로이고 다시 눌러도 한 번만 보낸다', async ({ page }) => {
    const held = gate()
    const server = await start(page, '/notes/11', (each) => { each.saveNote = async (route) => { await held.opened; await each.storeNote(route) } })
    await star(page).click()
    await expect(star(page)).toHaveAttribute('aria-disabled', 'true')
    await pressed(page, false)
    await star(page).click({ force: true })
    held.open()
    await pressed(page, true)
    await expect(star(page)).not.toHaveAttribute('aria-disabled')
    expect(server.count('PUT /api/note-favorites/11')).toBe(1)
  })

  for (const saved of [false, true]) {
    test(`AC-7 ${saved ? '해제' : '저장'}에 실패하면 안내가 나오고 별은 이전 상태로 남는다`, async ({ page }) => {
      const server = await start(page, '/notes/11', (each) => {
        each.notes = saved ? [11] : []
        each.saveNote = (route) => route.fulfill({ status: 500, json: error('internal_error') })
      })
      await star(page).click()
      await expect(notice(page)).toContainText(saved ? '즐겨찾기를 해제하지 못했어요' : '즐겨찾기를 저장하지 못했어요')
      await pressed(page, saved)
      await expect(page.getByRole('heading', { name: title(11) })).toBeVisible()
      await notice(page).getByRole('button', { name: '닫기' }).click()
      await expect(notice(page)).toHaveCount(0)
      await expect(star(page)).toBeFocused()
      server.saveNote = null
      await star(page).click()
      await pressed(page, !saved)
    })
  }

  test('AC-7 저장됐는데 응답만 실패했으면 별을 서버 상태에 맞추고 안내를 거둔다', async ({ page }) => {
    await start(page, '/notes/11', (each) => {
      each.saveNote = (route) => { each.notes = [11]; return route.fulfill({ status: 503, json: error('service_unavailable') }) }
    })
    await star(page).click()
    await pressed(page, true)
    await expect(notice(page)).toHaveCount(0)
  })

  test('AC-7 요청이 많아 거절되면 목록을 다시 부르지 않는다', async ({ page }) => {
    const server = await start(page, '/notes/11', (each) => { each.saveNote = (route) => route.fulfill({ status: 429, json: error('rate_limited') }) })
    await star(page).click()
    await expect(notice(page)).toBeVisible()
    expect(server.count('GET /api/note-favorites')).toBe(0)
  })

  test('AC-5 비로그인이 누르면 로그인 안내만 나오고 저장하지 않으며, 로그인해도 저절로 저장되지 않는다', async ({ page }) => {
    const server = await start(page, '/notes/11', (each) => { each.role = 'visitor' })
    await star(page).click()
    await expect(loginDialog(page)).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(loginDialog(page)).toHaveCount(0)
    await expect(star(page)).toBeFocused()
    await star(page).click()
    await loginDialog(page).getByRole('link', { name: '로그인', exact: true }).click()
    await submitLogin(page)
    await expect(page).toHaveURL(/\/notes\/11$/) // 보던 노트로 돌아온다(MEG-407)
    await pressed(page, false)
    expect(server.calls.filter((call) => call.startsWith('PUT /api/note-favorites'))).toEqual([])
  })

  test('AC-7 저장된 뒤 거둔 실패 안내는 목록에서 해제해도 다시 나오지 않는다', async ({ page }) => {
    const server = await start(page, '/notes/11', (each) => {
      each.saveNote = (route) => { each.notes = [11]; return route.fulfill({ status: 503, json: error('service_unavailable') }) }
    })
    await unfold(page)
    const before = server.count('GET /api/note-favorites')
    await star(page).click()
    await pressed(page, true)
    expect(server.count('GET /api/note-favorites')).toBe(before + 1) // 목록과 별을 한 번에 맞춘다
    server.saveNote = null
    await remove(page, title(11)).click()
    await pressed(page, false)
    await expect(notice(page)).toHaveCount(0)
  })

  test('Enter를 누르고 있어도 한 번만 저장한다', async ({ page }) => {
    const server = await start(page, '/notes/11')
    await star(page).focus()
    await page.keyboard.down('Enter')
    await pressed(page, true)
    for (let index = 0; index < 3; index++) { await page.keyboard.down('Enter'); await page.waitForTimeout(60) }
    await page.keyboard.up('Enter')
    await pressed(page, true)
    expect(server.count('PUT /api/note-favorites/11')).toBe(1)
  })

  test('저장보다 먼저 보낸 노트 읽기(E05) 응답이 늦게 와도 별을 되돌리지 않는다', async ({ page }) => {
    const held = gate()
    let imageFailed = false
    let refreshes = 0
    await page.route('https://storage.example.test/**', (route) => { imageFailed = true; return route.abort() })
    await start(page, '/notes/11', (each) => {
      // 그림을 열지 못하면 화면이 새 주소를 받으려고 E05를 다시 부른다. 그 응답을 붙잡는다.
      // 처음 부르는 횟수는 StrictMode와 취소 시점에 따라 달라지므로, 그림이 실패한 뒤의 요청인지로 가린다.
      each.readNote = async (route) => {
        const again = imageFailed
        if (again) refreshes += 1
        const json = { id: 11, revision: 1, title: title(11), studied_on: null, subjects: [subject], sources: [], body_markdown: '![그림](note-image:blk-1)',
          images: { 'blk-1': { url: `https://storage.example.test/${again ? 'new' : 'old'}.png`, alt: '그림', expires_at: '2027-01-02T00:00:00Z' } }, glossary_terms: [], glossary_spans: [], can_favorite: true, is_favorite: false }
        if (again) await held.opened
        return route.fulfill({ json })
      }
    })
    await expect.poll(() => refreshes).toBe(1)
    await star(page).click()
    await pressed(page, true)
    const late = page.waitForResponse('**/api/notes/11')
    held.open()
    await late
    await settle(page)
    await pressed(page, true)
  })

  for (const unfolded of [false, true]) {
    test(`AC-6 저장하다 로그인이 풀린 것을 알면 별을 비우고 로그인 안내를 연다 (즐겨찾기 ${unfolded ? '펼침' : '접힘'})`, async ({ page }) => {
      await start(page, '/notes/11', (each) => {
        each.notes = [11]
        each.saveNote = (route) => route.fulfill({ status: 401, json: error('login_required') })
      })
      await pressed(page, true)
      if (unfolded) await unfold(page)
      await star(page).click()
      await expect(loginDialog(page)).toBeVisible()
      await pressed(page, false)
      await expect(notice(page)).toHaveCount(0)
      await expect(notes(page)).toHaveCount(0)
    })
  }

  test('AC-8 운영자가 연 비공개 노트에는 별이 없고, 공개 노트에는 있다', async ({ page }) => {
    await start(page, `/notes/${PRIVATE}`, (each) => { each.role = 'operator' })
    await expect(page.getByRole('heading', { name: title(PRIVATE) })).toBeVisible()
    await expect(page.getByRole('button', { name: '내 계정' })).toBeVisible()
    await expect(star(page)).toHaveCount(0)
    await goInApp(page, '/notes/11')
    await pressed(page, false)
  })

  test('찾을 수 없는 노트에는 별이 없다', async ({ page }) => {
    await start(page, '/notes/404')
    await expect(page.getByRole('heading', { name: '찾을 수 없는 노트예요' })).toBeVisible()
    await expect(star(page)).toHaveCount(0)
  })
})

test.describe('사이드바의 목록', () => {
  for (const [count, shown, all] of [[0, 0, null], [1, 1, null], [5, 5, null], [6, 5, '12개 모두 보기']] as const) {
    test(`AC-2 노트와 용어가 ${count}개씩이면 ${shown}개씩 나뉘어 나온다`, async ({ page }) => {
      const ids = Array.from({ length: count }, (_, index) => index + 1)
      const server = await start(page, '/', (each) => { each.notes = ids.map((id) => id + 20); each.terms = ids })
      expect(server.count('GET /api/note-favorites')).toBe(0)
      await unfold(page)
      await expect(sidebar(page).getByRole('list', { name: '노트' }).locator('[data-favorite-note]')).toHaveCount(shown)
      await expect(sidebar(page).getByRole('list', { name: '용어' }).locator('[data-favorite-term]')).toHaveCount(shown)
      await expect(notes(page)).toHaveText(ids.slice(0, shown).map((id) => title(id + 20)))
      await expect(sidebar(page).getByText('아직 즐겨찾기한 노트가 없어요')).toHaveCount(count === 0 ? 1 : 0)
      await expect(sidebar(page).getByText('아직 즐겨찾기한 용어가 없어요')).toHaveCount(count === 0 ? 1 : 0)
      const link = sidebar(page).getByRole('link', { name: /모두 보기/ })
      if (!all) return expect(link).toHaveCount(0)
      await expect(link).toHaveText(all)
      await link.click()
      await expect(page).toHaveURL(/\/favorites$/)
      await expect(notes(page)).toHaveCount(6)
      await expect(terms(page)).toHaveCount(6)
    })
  }

  test('AC-2 별을 누르면 펼쳐 둔 목록의 맨 위에 바로 나오고, 해제하면 바로 빠진다', async ({ page }) => {
    await start(page, '/notes/11', (each) => { each.notes = [21]; each.terms = [1] })
    await unfold(page)
    await star(page).click()
    await expect(notes(page)).toHaveText([title(11), title(21)])
    await expect(notes(page).first()).toHaveAttribute('aria-current', 'page')
    await expect(notes(page).nth(1)).not.toHaveAttribute('aria-current')
    await star(page).click()
    await expect(notes(page)).toHaveText([title(21)])
  })

  test('AC-4 노트를 누르면 그 노트가 열리고 별이 채워져 있으며, 용어를 누르면 설명이 열린다', async ({ page }) => {
    await start(page, '/notes/11', (each) => { each.notes = [21]; each.terms = [1] })
    await unfold(page)
    await notes(page).first().focus()
    await page.keyboard.press('Enter')
    await expect(page).toHaveURL(/\/notes\/21$/)
    await expect(page.getByRole('heading', { name: title(21) })).toBeVisible()
    await pressed(page, true)
    await unfold(page)
    await terms(page).first().click()
    await expect(page.getByRole('dialog', { name: 'TLS' }).getByText('TLS 합성 설명')).toBeVisible()
  })

  test('목록을 연 뒤 비공개가 된 노트를 누르면 찾을 수 없다는 화면이 나온다', async ({ page }) => {
    await start(page, '/', (each) => { each.notes = [404] })
    await unfold(page)
    await notes(page).first().click()
    await expect(page.getByRole('heading', { name: '찾을 수 없는 노트예요' })).toBeVisible()
  })

  for (const broken of ['listNotes', 'listTerms'] as const) {
    test(`AC-7 ${broken === 'listNotes' ? '노트' : '용어'} 목록만 실패해도 안내 하나가 나오고, 다시 시도하면 둘 다 부른다`, async ({ page }) => {
      const server = await start(page, '/notes/11', (each) => {
        each.notes = [21]; each.terms = [1]
        each[broken] = (route) => route.fulfill({ status: 500, json: error('internal_error') })
      })
      await fold(page).click()
      await expect(sidebar(page).getByRole('alert')).toHaveCount(1)
      await expect(sidebar(page).getByRole('alert')).toContainText('즐겨찾기를 불러오지 못했어요')
      await expect(page.getByRole('heading', { name: title(11) })).toBeVisible()
      server[broken] = null
      await sidebar(page).getByRole('button', { name: '다시 시도' }).click()
      await expect(notes(page)).toHaveCount(1)
      await expect(terms(page)).toHaveCount(1)
      await expect(fold(page)).toBeFocused()
      expect([server.count('GET /api/note-favorites'), server.count('GET /api/favorites')]).toEqual([2, 2])
    })
  }

  test('저장보다 먼저 보낸 목록 응답이 늦게 와도 별과 목록을 되돌리지 않는다', async ({ page }) => {
    const held = gate()
    const server = await start(page, '/notes/11', (each) => {
      each.listNotes = async (route) => { const old = each.notesBody(); await held.opened; await route.fulfill({ json: old }) }
    })
    await fold(page).click()
    await expect.poll(() => server.count('GET /api/note-favorites')).toBe(1)
    server.listNotes = null
    await star(page).click()
    await pressed(page, true)
    await expect(notes(page)).toHaveText([title(11)])
    const late = page.waitForResponse((response) => response.url().endsWith('/api/note-favorites'))
    held.open()
    await late
    await settle(page)
    await pressed(page, true)
    await expect(notes(page)).toHaveText([title(11)])
  })
})

test.describe('목록에서 해제하기', () => {
  test('AC-10 읽고 있는 노트를 해제하면 바로 빠지고 상단의 별도 바뀌며, 여섯 번째가 올라온다', async ({ page }) => {
    const server = await start(page, '/notes/11', (each) => { each.notes = [11, 21, 22, 23, 24, 25]; each.terms = [1] })
    await unfold(page)
    await pressed(page, true)
    await remove(page, title(11)).click()
    await expect(notes(page)).toHaveText([21, 22, 23, 24, 25].map(title))
    await pressed(page, false)
    await expect(page).toHaveURL(/\/notes\/11$/) // 노트를 열지 않는다
    await expect(sidebar(page).getByRole('link', { name: /모두 보기/ })).toHaveCount(0)
    await expect(sidebar(page).getByRole('status').filter({ hasText: '즐겨찾기를 해제했어요' })).toBeAttached()
    expect(server.notes).toEqual([21, 22, 23, 24, 25])
  })

  test('AC-10 키보드로 용어를 모두 해제하면 포커스가 다음 줄, 앞 줄, 즐겨찾기 줄로 간다', async ({ page }) => {
    const server = await start(page, '/', (each) => { each.notes = [21]; each.terms = [1, 2, 3] })
    await unfold(page)
    await remove(page, 'CORS').focus()
    for (const next of [remove(page, 'DNS'), remove(page, 'TLS'), fold(page)]) {
      await page.keyboard.press('Enter')
      await expect(next).toBeFocused()
      await settle(page)
    }
    expect(server.terms).toEqual([])
    expect(server.notes).toEqual([21]) // 노트 묶음은 건드리지 않는다
    await expect(sidebar(page).getByText('아직 즐겨찾기한 용어가 없어요')).toBeVisible()
  })

  test('AC-10 기다리는 동안 다시 눌러도 한 번만 보내고, 줄이 당겨진 직후의 누르기는 받지 않는다', async ({ page }) => {
    const held = gate()
    const server = await start(page, '/', (each) => {
      each.notes = [21, 22, 23]
      each.saveNote = async (route) => { await held.opened; await each.storeNote(route) }
    })
    await unfold(page)
    const box = (await remove(page, title(21)).boundingBox())!
    const press = () => page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
    await press()
    await expect(remove(page, title(21))).toHaveAttribute('aria-disabled', 'true')
    await press()
    expect(server.count('PUT /api/note-favorites/21')).toBe(1)
    held.open()
    await expect(notes(page)).toHaveCount(2)
    await press() // 같은 자리에 22가 왔다
    await settle(page)
    expect(server.notes).toEqual([22, 23])
    await press()
    await expect(notes(page)).toHaveText([title(23)])
  })

  for (const kind of ['노트', '용어'] as const) {
    test(`AC-10 ${kind} 해제에 실패하면 줄 아래에 안내가 나오고 그대로 남으며, 다시 누르면 해제된다`, async ({ page }) => {
      const fail = (route: Route) => route.fulfill({ status: 500, json: error('internal_error') })
      const server = await start(page, '/', (each) => { each.notes = [21]; each.terms = [1]; each.saveNote = fail; each.saveTerm = fail })
      await unfold(page)
      const [button, rows] = kind === '노트' ? [remove(page, title(21)), notes(page)] : [remove(page, 'TLS'), terms(page)]
      await button.click()
      await expect(sidebar(page).getByRole('alert')).toHaveText('즐겨찾기를 해제하지 못했어요')
      await expect(rows).toHaveCount(1)
      await expect(button).toBeFocused()
      server.saveNote = null
      server.saveTerm = null
      await button.click()
      await expect(rows).toHaveCount(0)
      await expect(sidebar(page).getByRole('alert')).toHaveCount(0)
    })
  }

  for (const status of [429, 500]) {
    test(`AC-10 해제를 기다리는 노트를 열고 해제가 ${status}로 실패하면 별은 저장된 상태다`, async ({ page }) => {
      const held = gate()
      await start(page, '/favorites', (each) => {
        each.notes = [21]
        each.saveNote = async (route) => { await held.opened; await route.fulfill({ status, json: error(status === 429 ? 'rate_limited' : 'internal_error') }) }
      })
      await remove(page, title(21)).click()
      await notes(page).first().click()
      await expect(page.getByRole('heading', { name: title(21) })).toBeVisible()
      await expect(star(page)).toHaveAttribute('aria-disabled', 'true')
      held.open()
      await expect(star(page)).not.toHaveAttribute('aria-disabled')
      await pressed(page, true)
    })
  }

  test('AC-10 해제하지 못했다는 안내는 그 노트를 다시 저장해 돌아온 줄에 남지 않는다', async ({ page }) => {
    const server = await start(page, '/notes/11', (each) => { each.notes = [11]; each.saveNote = (route) => route.fulfill({ status: 429, json: error('rate_limited') }) })
    await unfold(page)
    await remove(page, title(11)).click()
    await expect(sidebar(page).getByRole('alert')).toBeVisible()
    server.saveNote = null
    await star(page).click()
    await expect(notes(page)).toHaveCount(0)
    await star(page).click()
    await expect(notes(page)).toHaveCount(1)
    await expect(sidebar(page).getByRole('alert')).toHaveCount(0)
  })

  for (const path of ['/', '/notes/11']) {
    test(`AC-6 ${path}: 해제하다 로그인이 풀린 것을 알면 목록을 비우고, 안내를 닫으면 접기 버튼으로 포커스가 간다`, async ({ page }) => {
      await start(page, path, (each) => { each.notes = [21]; each.saveNote = (route) => route.fulfill({ status: 401, json: error('login_required') }) })
      await unfold(page)
      await remove(page, title(21)).focus()
      await page.keyboard.press('Enter')
      await expect(loginDialog(page)).toBeVisible()
      await expect(notes(page)).toHaveCount(0)
      await page.keyboard.press('Escape')
      await expect(loginDialog(page)).toHaveCount(0)
      await expect(page.getByRole('button', { name: '사이드바', exact: true })).toBeFocused()
    })
  }

  test('해제 별에 포커스가 있어도 Tab을 누르고 있으면 다음으로 넘어간다', async ({ page }) => {
    await start(page, '/favorites', (each) => { each.notes = [21, 22] })
    await remove(page, title(21)).focus()
    await page.keyboard.down('Tab')
    await page.keyboard.down('Tab') // 두 번째부터는 되풀이된 누르기다
    await page.keyboard.up('Tab')
    await expect(remove(page, title(22))).toBeFocused()
  })

  test('용어 요청을 기다리는 동안 설명의 버튼과 목록의 별이 함께 막힌다', async ({ page }) => {
    const held = gate()
    const server = await start(page, '/', (each) => { each.terms = [1]; each.saveTerm = async (route) => { await held.opened; await each.storeTerm(route) } })
    await unfold(page)
    await terms(page).first().click()
    const button = page.getByRole('dialog', { name: 'TLS' }).getByRole('button', { name: '즐겨찾기함', exact: true })
    await button.click()
    await expect(button).toHaveAttribute('aria-disabled', 'true')
    await expect(remove(page, 'TLS')).toHaveAttribute('aria-disabled', 'true')
    await remove(page, 'TLS').click({ force: true })
    held.open()
    await expect(terms(page)).toHaveCount(0)
    expect(server.count('PUT /api/favorites/1')).toBe(1)
  })

  test('AC-10 용어 설명을 연 채 목록에서 해제하면 설명의 버튼도 바뀐다', async ({ page }) => {
    await start(page, '/', (each) => { each.terms = [1, 2] })
    await unfold(page)
    await terms(page).first().click()
    const sheet = page.getByRole('dialog', { name: 'TLS' })
    await expect(sheet.getByRole('button', { name: '즐겨찾기함', exact: true })).toBeVisible()
    await remove(page, 'TLS').click()
    await expect(terms(page)).toHaveText(['CORS'])
    await expect(sheet.getByRole('button', { name: '즐겨찾기', exact: true })).toBeVisible()
  })

  test('AC-10 터치로 누르면 해제된다', async ({ browser, baseURL }) => {
    const context = await browser.newContext({ baseURL, viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })
    const page = await context.newPage()
    const server = await start(page, '/favorites', (each) => { each.notes = [21, 22] })
    await remove(page, title(21)).tap()
    await expect(notes(page)).toHaveCount(1)
    expect(server.notes).toEqual([22])
    await context.close()
  })
})

test.describe('전체 목록 화면', () => {
  for (const width of [390, 1520]) {
    test(`AC-3 ${width}px: ${width === 390 ? '노트 목록의 링크로 가서 ' : ''}노트와 용어를 모두 보고 노트를 연다`, async ({ page }) => {
      await page.setViewportSize({ width, height: 844 })
      await start(page, '/', (each) => { each.notes = [21, 22, 23, 24, 25, 26]; each.terms = [1, 2] })
      if (width === 390) await page.getByRole('link', { name: '즐겨찾기', exact: true }).click()
      else await goInApp(page, '/favorites')
      await expect(page.getByRole('heading', { level: 2, name: '노트 6개' })).toBeVisible()
      await expect(page.getByRole('heading', { level: 2, name: '용어 2개' })).toBeVisible()
      await expect(notes(page)).toHaveCount(6)
      await expect(notes(page).first()).toContainText('보안 · 네트워크 · 2026-12-31 추가')
      await expect(terms(page).first()).toContainText('2026-12-30 추가')
      const box = (await remove(page, title(21)).boundingBox())!
      expect([box.width, box.height]).toEqual([44, 44])
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true)
      await notes(page).first().click()
      await expect(page).toHaveURL(/\/notes\/21$/)
      await pressed(page, true)
    })
  }

  test('AC-10 모두 해제하면 개수가 사라지고 빈 안내와 노트 목록 링크가 나온다', async ({ page }) => {
    await start(page, '/favorites', (each) => { each.notes = [21]; each.terms = [1] })
    await remove(page, title(21)).click()
    await expect(page.getByText('아직 즐겨찾기한 노트가 없어요')).toBeVisible()
    await expect(page.getByRole('link', { name: '노트 목록 보기' })).toHaveCount(0) // 용어는 남아 있다
    await expect(page.getByRole('heading', { level: 1, name: '즐겨찾기' })).toBeFocused()
    await settle(page)
    await remove(page, 'TLS').click()
    await expect(page.getByText('아직 즐겨찾기한 용어가 없어요')).toBeVisible()
    await expect(page.getByRole('heading', { level: 2, name: '노트', exact: true })).toBeVisible()
    await expect(page.getByRole('link', { name: '노트 목록 보기' })).toBeVisible()
  })
})

test.describe('계정', () => {
  test('AC-6 로그아웃하면 늦게 온 저장 응답도 별을 채우지 않고 이전 목록이 남지 않는다', async ({ page }) => {
    const held = gate()
    const server = await start(page, '/notes/11', (each) => {
      each.notes = [21]
      each.saveNote = async (route) => { await held.opened; await route.fulfill({ json: { note_id: 11, is_favorite: true } }) }
    })
    await unfold(page)
    await star(page).click()
    await logout(page)
    await expect(page.getByText(title(21))).toHaveCount(0)
    await goInApp(page, '/notes/11')
    await pressed(page, false)
    const late = page.waitForResponse('**/api/note-favorites/11')
    held.open()
    await late
    await settle(page)
    await pressed(page, false)
    await expect(star(page)).not.toHaveAttribute('aria-disabled')
    expect(server.count('PUT /api/note-favorites/11')).toBe(1)
  })

  test('AC-6 다른 계정으로 로그인하면 별과 목록이 그 계정의 것으로 바뀐다', async ({ page }) => {
    const server = await start(page, '/notes/11', (each) => { each.notes = [11, 21] })
    await pressed(page, true)
    await unfold(page)
    await logout(page)
    server.notes = [22]
    await loginInApp(page)
    await goInApp(page, '/notes/11')
    await pressed(page, false)
    await unfold(page)
    await expect(notes(page)).toHaveText([title(22)])
  })
})
