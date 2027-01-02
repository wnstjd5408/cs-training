import { expect, test } from '@playwright/test'
import type { Page, Route } from '@playwright/test'
import { goInApp } from './inApp.ts'
import { docOf, editor, setDoc } from './liveEditor.ts'

// MEG-356 점검 안내(M-1). 오류 코드 maintenance에만 전체 화면 안내를 보이고, 보던 화면과 입력은 남긴다.
// VITE_API_MOCK을 끈 빌드(playwright.notes.config.ts)에서 합성 응답으로 시험한다.
const APP_TITLE = 'CS Training'
const TITLE = '지금은 점검 중이에요'
const STILL = '아직 점검 중이에요.'
const NOTE_BODY = '합성 노트 본문'

type Mode = 'open' | 'maintenance' | 'service_unavailable' | 'offline'
type Role = 'visitor' | 'member' | 'operator'

const failure = (code: string) => ({ status: 503, json: { error: { code, message: 'x', request_id: 'r-1' } } })

// 모든 /api 요청을 한곳에서 답한다. mode로 서버 상태를, 경로별 overrides로 한 요청만 바꾼다.
async function server(page: Page, options: { mode?: Mode; role?: Role } = {}) {
  const state = {
    mode: options.mode ?? ('open' as Mode),
    role: options.role ?? ('visitor' as Role),
    overrides: {} as Record<string, (route: Route) => unknown>,
    calls: [] as string[],
    count: (call: string) => state.calls.filter((item) => item === call).length,
  }
  const me = () => (state.role === 'visitor' ? { authenticated: false } : { authenticated: true, role: state.role, display_name: '합성 계정' })
  const note = {
    id: 21, revision: 3, title: '합성 노트', body_markdown: NOTE_BODY, studied_on: '2026-11-01', subjects: [], sources: [], is_published: true,
    parent_note_id: null, created_at: '2026-11-01T00:00:00Z', updated_at: '2026-11-01T00:00:00Z', images: {}, glossary_terms: [], glossary_spans: [],
  }
  const item = { id: 51, kind: 'new', term: null, question: '합성 문항 51', difficulty: '하', revealed: false, answered: false, rating: null, next_review_on: null, can_request_followup: false, followups: [] }
  const bodies: Record<string, () => unknown> = {
    'GET /api/me': me,
    'GET /api/notes': () => ({ subjects: [], notes: [{ id: 21, title: '합성 노트', subjects: [], studied_on: null }] }),
    'GET /api/notes/21': () => note,
    'GET /api/admin/notes': () => ({ subjects: [], notes: [], next_cursor: null }),
    'GET /api/admin/notes/21': () => note,
    'GET /api/admin/glossary': () => ({ terms: [], next_cursor: null }),
    'GET /api/admin/reports': () => ({ reports: [], next_cursor: null }),
    'POST /api/quiz/today': () => ({ status: 'ready', quiz_date: '2026-11-03', items: [item] }),
    'POST /api/auth/login': () => {
      state.role = 'member'
      return { user: { role: 'member', display_name: '합성 계정' } }
    },
  }
  await page.route('**/api/**', (route) => {
    const call = `${route.request().method()} ${new URL(route.request().url()).pathname}`
    // 개발 서버의 소스 파일(/src/api/…)은 API가 아니다.
    if (!/ \/api\//.test(call)) return route.fallback()
    state.calls.push(call)
    const override = state.overrides[call]
    if (override) return override(route)
    if (state.mode === 'offline') return route.abort()
    if (state.mode !== 'open') return route.fulfill(failure(state.mode))
    return bodies[call] ? route.fulfill({ json: bodies[call]() }) : route.fulfill({ status: 404, json: { error: { code: 'not_found', message: 'x', request_id: 'r-1' } } })
  })
  return state
}

const heading = (page: Page) => page.getByRole('heading', { level: 2, name: TITLE })
const recheck = (page: Page) => page.getByRole('button', { name: '다시 확인' })

for (const path of ['/', '/notes/21', '/quiz', '/login', '/admin/notes/21']) {
  test(`처음 열 때 점검 중이면 안내만 보인다: ${path}`, async ({ page }) => {
    await server(page, { mode: 'maintenance' })
    await page.goto(path)
    await expect(heading(page)).toBeFocused()
    await expect(page.getByText('점검하는 동안에는 노트와 퀴즈를 쓸 수 없어요. 잠시 뒤에 다시 확인해 주세요.')).toBeVisible()
    await expect(page).toHaveTitle('점검 중 · CS 학습 노트')
    await expect(page.getByRole('banner')).toHaveText('CS 학습 노트')
    await expect(page.getByRole('link')).toHaveCount(0)
    await expect(page.getByRole('button')).toHaveCount(1)
    await expect(page.getByRole('alert')).toHaveCount(0)
    await expect(page).toHaveURL(new RegExp(`${path}$`))
  })
}

test('점검이 끝나면 보려던 주소의 화면이 열리고 문서 제목이 돌아온다', async ({ page }) => {
  const api = await server(page, { mode: 'maintenance' })
  await page.goto('/notes/21')
  await expect(heading(page)).toBeVisible()
  api.mode = 'open'
  await recheck(page).click()
  await expect(page.getByText(NOTE_BODY)).toBeVisible()
  await expect(heading(page)).toHaveCount(0)
  await expect(page).toHaveTitle(APP_TITLE)
  await expect(page).toHaveURL(/\/notes\/21$/)
})

test('아직 점검 중이면 버튼 아래에 알리고, 저절로 다시 확인하지 않는다', async ({ page }) => {
  await page.clock.install()
  const api = await server(page, { mode: 'maintenance' })
  await page.goto('/')
  await expect(page.getByRole('status')).toBeEmpty()
  await recheck(page).click()
  await expect(page.getByRole('status')).toHaveText(STILL)
  const button = (await recheck(page).boundingBox())!
  const status = (await page.getByRole('status').boundingBox())!
  expect(status.y).toBeGreaterThanOrEqual(button.y + button.height)
  expect(status.x).toBe(button.x)
  const before = api.calls.length
  await page.clock.fastForward('10:00')
  expect(api.calls.length).toBe(before)
})

test('확인하는 동안 여러 번 눌러도 요청은 한 번이다', async ({ page }) => {
  const api = await server(page, { mode: 'maintenance' })
  await page.goto('/')
  await expect(heading(page)).toBeVisible()
  const before = api.count('GET /api/me')
  let release = () => {}
  const held = new Promise<void>((resolve) => { release = resolve })
  api.overrides['GET /api/me'] = async (route) => {
    await held
    await route.fulfill(failure('maintenance'))
  }
  // 다시 그려지기 전에 연달아 눌린 경우
  await recheck(page).evaluate((button: HTMLButtonElement) => { button.click(); button.click() })
  await expect(recheck(page)).toHaveAttribute('aria-disabled', 'true')
  await recheck(page).click({ force: true })
  await recheck(page).press('Enter')
  release()
  await expect(page.getByRole('status')).toHaveText(STILL)
  await expect(recheck(page)).not.toHaveAttribute('aria-disabled')
  expect(api.count('GET /api/me')).toBe(before + 1)
})

test('확인하다 네트워크가 끊겨도 안내에 머물고, 점검 중이라고 단정하지 않는다', async ({ page }) => {
  const api = await server(page, { mode: 'maintenance' })
  await page.goto('/')
  await expect(heading(page)).toBeVisible()
  api.mode = 'offline'
  await recheck(page).click()
  await expect(page.getByRole('status')).toHaveText('잠시 뒤에 다시 시도해 주세요.')
  await expect(heading(page)).toBeVisible()
  api.mode = 'open'
  await recheck(page).click()
  await expect(page.getByRole('heading', { name: '과목' })).toBeVisible()
})

test('service_unavailable에는 안내가 나오지 않고 원래 오류가 보인다', async ({ page }) => {
  await server(page, { mode: 'service_unavailable' })
  await page.goto('/')
  await expect(page.getByRole('alert')).toContainText('노트를 불러오지 못했어요')
  await expect(heading(page)).toHaveCount(0)
  await goInApp(page, '/admin')
  await expect(page.getByRole('alert')).toContainText('로그인 상태를 불러오지 못했어요')
  await expect(heading(page)).toHaveCount(0)
})

test('점검이 끝난 뒤 다른 장애가 있으면 안내를 닫고 원래 오류를 보인다', async ({ page }) => {
  const api = await server(page, { mode: 'maintenance' })
  await page.goto('/')
  await expect(heading(page)).toBeVisible()
  api.mode = 'service_unavailable'
  await recheck(page).click()
  await expect(page.getByRole('alert')).toContainText('노트를 불러오지 못했어요')
  await expect(heading(page)).toHaveCount(0)
})

async function submitLogin(page: Page) {
  await page.getByLabel('이메일').fill('member@example.test')
  await page.getByLabel('비밀번호').fill('example-password')
  await page.getByRole('button', { name: '로그인' }).click()
}

test('로그인할 때 점검 중이면 안내가 나온다', async ({ page }) => {
  const api = await server(page)
  await page.goto('/login')
  await expect(page.getByLabel('이메일')).toBeVisible()
  api.mode = 'maintenance'
  await submitLogin(page)
  await expect(heading(page)).toBeFocused()
  await expect(page.getByText('맞지 않아요')).toHaveCount(0)
  api.mode = 'open'
  await recheck(page).click()
  await expect(page.getByRole('heading', { level: 1, name: '로그인' })).toBeVisible()
})

test('로그인 직후 점검이 시작되면, 끝난 뒤 로그인한 채로 보던 노트가 열린다', async ({ page }) => {
  const api = await server(page)
  await page.goto('/notes/21')
  await page.getByRole('banner').getByRole('link', { name: '로그인' }).click()
  await expect(page.getByLabel('이메일')).toBeVisible()
  api.overrides['GET /api/me'] = (route) => route.fulfill(failure('maintenance'))
  await submitLogin(page)
  await expect(heading(page)).toBeVisible()
  delete api.overrides['GET /api/me']
  await recheck(page).click()
  await expect(page).toHaveURL(/\/notes\/21$/)
  await expect(page.getByRole('button', { name: /^내 계정/ })).toBeVisible()
})

test('점검이 시작된 뒤 다른 노트를 열면 안내가 나온다', async ({ page }) => {
  const api = await server(page)
  await page.goto('/')
  await expect(page.getByRole('link', { name: /합성 노트/ })).toBeVisible()
  api.mode = 'maintenance'
  await page.getByRole('link', { name: /합성 노트/ }).click()
  await expect(heading(page)).toBeFocused()
  await expect(page).toHaveURL(/\/notes\/21$/)
})

test('점검이 시작된 뒤 퀴즈를 열면 안내가 나온다', async ({ page }) => {
  const api = await server(page, { role: 'member' })
  await page.goto('/')
  await expect(page.getByRole('link', { name: /합성 노트/ })).toBeVisible()
  api.mode = 'maintenance'
  await page.getByRole('link', { name: '오늘의 퀴즈' }).click()
  await expect(heading(page)).toBeFocused()
})

test('점검이 시작된 뒤 사용자 화면에서 운영자 화면을 열면 안내가 나온다', async ({ page }) => {
  const api = await server(page, { role: 'operator' })
  await page.goto('/')
  // 노트 목록 요청이 점검 모드를 켠 뒤에 처리되면 메뉴를 누르기 전에 안내로 바뀐다. 목록이 온 것을 보고 켠다.
  await expect(page.getByRole('link', { name: /합성 노트/ })).toBeVisible()
  await page.getByRole('button', { name: '내 계정(운영자)' }).click()
  api.mode = 'maintenance'
  await page.getByRole('menuitem', { name: '운영자 메뉴' }).click()
  await expect(heading(page)).toBeFocused()
  await expect(page.getByRole('navigation')).toHaveCount(0)
})

for (const path of ['/admin/notes/21', '/admin/glossary', '/admin/reports', '/admin/reports/7/correct']) {
  test(`운영자 화면 안에서 옮겨도 안내가 나온다: ${path}`, async ({ page }) => {
    const api = await server(page, { role: 'operator' })
    await page.goto('/admin')
    await expect(page.getByRole('heading', { level: 1, name: '노트' })).toBeVisible()
    api.mode = 'maintenance'
    await goInApp(page, path)
    await expect(heading(page)).toBeFocused()
  })
}

test('퀴즈 답을 저장하지 못해도 문항과 쓴 답이 남는다', async ({ page }) => {
  const api = await server(page, { role: 'member' })
  await page.goto('/quiz')
  await page.getByRole('button', { name: '적어 보기' }).click()
  await page.getByLabel('내 답').fill('쓰던 답')
  api.mode = 'maintenance'
  await page.getByRole('button', { name: '제출하고 설명 보기' }).click()
  await expect(page.getByRole('alert')).toBeVisible()
  await expect(page.getByLabel('내 답')).toHaveValue('쓰던 답')
  await expect(heading(page)).toHaveCount(0)
  await expect(page).toHaveTitle(APP_TITLE)
})

test('퀴즈를 다시 불러오다 점검 응답을 받으면 모든 문항과 쓴 답이 남고, 다른 응답이면 전처럼 바뀐다', async ({ page }) => {
  const api = await server(page, { role: 'member' })
  const items = [51, 52].map((id) => ({ id, kind: 'new', term: null, question: `합성 문항 ${id}`, difficulty: '하', revealed: false, answered: false, rating: null, next_review_on: null, can_request_followup: false, followups: [] }))
  const ready = (route: Route) => route.fulfill({ json: { status: 'ready', quiz_date: '2026-11-03', items } })
  api.overrides['POST /api/quiz/today'] = ready
  await page.goto('/quiz')
  const answer = page.getByLabel('내 답').filter({ visible: true }) // 다른 문제의 입력은 숨겨져 있다
  const write = async (text: string) => {
    await page.getByRole('button', { name: '적어 보기' }).click()
    await answer.fill(text)
  }
  const reload = page.getByRole('button', { name: '퀴즈 다시 불러오기' })
  const loading = page.getByText('오늘의 퀴즈를 불러오는 중이에요')
  await page.getByRole('button', { name: '다음 문제' }).click()
  await write('둘째 답')
  await page.getByRole('button', { name: '이전 문제' }).click()
  await write('첫 답')
  // 다시 불러와야 풀리는 오류라 다시 불러오기 버튼이 나온다
  api.overrides['POST /api/quiz/items/51/answer'] = (route) => route.fulfill({ status: 409, json: { error: { code: 'conflict', detail: 'already_answered', message: 'x', request_id: 'r-1' } } })
  await page.getByRole('button', { name: '제출하고 설명 보기' }).click()
  await expect(reload).toBeVisible()

  // 다시 불러오는 동안은 전처럼 불러오는 중만 보인다. 점검 응답이 오면 문항, 답, 실패 문구, 버튼이 모두 돌아온다. 여러 번 눌러도 같다.
  for (let round = 0; round < 2; round += 1) {
    let release = () => {}
    const held = new Promise<void>((resolve) => { release = resolve })
    api.overrides['POST /api/quiz/today'] = async (route) => {
      await held
      await route.fulfill(failure('maintenance'))
    }
    await reload.click()
    await expect(loading).toBeVisible()
    await expect(page.getByText('합성 문항 51')).toBeHidden()
    release()
    await expect(loading).toHaveCount(0)
    await expect(answer).toHaveValue('첫 답')
    await expect(page.getByRole('alert')).toContainText('이미 다른 답이 저장되어 있어요.')
    await page.getByRole('button', { name: '다음 문제' }).click()
    await expect(answer).toHaveValue('둘째 답')
    await page.getByRole('button', { name: '이전 문제' }).click()
    await expect(heading(page)).toHaveCount(0)
  }

  // 점검이 끝난 뒤 다시 불러오면 서버의 문항으로 새로 그리고, 쓰던 글은 남긴다(안내에 쓴 답은 그대로 있다고 적혀 있다).
  api.overrides['POST /api/quiz/today'] = ready
  await reload.click()
  await expect(reload).toHaveCount(0)
  await expect(answer).toHaveValue('첫 답')

  // 점검이 아닌 오류는 전처럼 오류 안내로 바뀐다. 문항이 없는 그 상태에서 점검 응답을 받으면 안내가 나온다.
  await answer.fill('다시 쓴 답')
  await page.getByRole('button', { name: '제출하고 설명 보기' }).click()
  api.overrides['POST /api/quiz/today'] = (route) => route.fulfill(failure('service_unavailable'))
  await reload.click()
  await expect(page.getByRole('alert')).toContainText('퀴즈를 불러오지 못했어요')
  await expect(answer).toHaveCount(0)
  api.overrides['POST /api/quiz/today'] = (route) => route.fulfill(failure('maintenance'))
  await page.getByRole('button', { name: '다시 시도' }).click()
  await expect(heading(page)).toBeFocused()
})

for (const stage of ['올리기', '지우기'] as const) {
  test(`용어 설명만 저장되고 이미지 ${stage}가 점검 응답을 받아도 실패 알림이 남는다`, async ({ page }) => {
    const api = await server(page, { role: 'operator' })
    const term = { id: 7, key: 'exampleterm', label: 'ExampleTerm' }
    const read = (route: Route) => route.fulfill({ json: { term_id: 7, body_markdown: '처음 설명', images: [{ id: 3, url: '/synthetic/3.png', alt: '합성 그림' }] } })
    api.overrides['GET /api/admin/glossary'] = (route) => route.fulfill({ json: { terms: [term], next_cursor: null } })
    api.overrides['GET /api/glossary/7'] = read
    // 설명은 옛 태스크가 저장하고, 그 뒤 요청은 모두 점검 응답을 받는다.
    api.overrides['POST /api/admin/glossary'] = (route) => {
      delete api.overrides['GET /api/glossary/7']
      api.mode = 'maintenance'
      return route.fulfill({ json: { term } })
    }
    await page.goto('/admin/glossary/7')
    await expect(editor(page, '설명')).toBeVisible()
    if (stage === '올리기') {
      await page.locator('input[type="file"]').setInputFiles({ name: 'a.png', mimeType: 'image/png', buffer: Buffer.from('synthetic') })
    } else {
      await page.getByRole('button', { name: /이미지 삭제/ }).click()
    }
    await page.getByRole('button', { name: '저장', exact: true }).click()
    const alert = page.getByRole('alert').filter({ hasText: stage === '올리기' ? '이미지를 올리지 못했어요.' : '이미지를 지우지 못했어요.' })
    await expect(page.getByText('용어를 불러오지 못했어요')).toBeVisible()
    await expect(alert).toBeVisible()
    await page.getByRole('button', { name: '다시 시도' }).click()
    await expect(page.getByText('용어를 불러오지 못했어요')).toBeVisible()
    await expect(alert).toBeVisible()
    await expect(heading(page)).toHaveCount(0)
    api.overrides['GET /api/glossary/7'] = read
    await page.getByRole('button', { name: '다시 시도' }).click()
    await expect(editor(page, '설명')).toBeVisible()
    await expect(alert).toBeVisible()
  })
}

test('용어를 저장한 뒤라도 다른 용어를 열다 점검 응답을 받으면 안내가 나온다', async ({ page }) => {
  const api = await server(page, { role: 'operator' })
  const terms = [7, 8].map((id) => ({ id, key: `term${id}`, label: `Term${id}` }))
  api.overrides['GET /api/admin/glossary'] = (route) => route.fulfill({ json: { terms, next_cursor: null } })
  api.overrides['GET /api/glossary/7'] = (route) => route.fulfill({ json: { term_id: 7, body_markdown: '처음 설명', images: [] } })
  api.overrides['POST /api/admin/glossary'] = (route) => route.fulfill({ json: { term: terms[0] } })
  await page.goto('/admin/glossary/7')
  await expect(editor(page, '설명')).toBeVisible()
  await page.getByRole('button', { name: '저장', exact: true }).click()
  await expect(page.getByText('사전 설명을 저장했어요.')).toBeVisible()
  api.mode = 'maintenance'
  await page.getByRole('link', { name: 'Term8' }).click()
  await expect(heading(page)).toBeFocused()
})

test('이미 연 노트를 다시 불러오다 점검 응답을 받으면 안내로 바꾸지 않는다', async ({ page }) => {
  const api = await server(page, { role: 'member' })
  api.overrides['POST /api/ai/explanations'] = (route) => route.fulfill({ status: 409, json: { error: { code: 'conflict', detail: 'stale_revision', message: 'x', request_id: 'r-1' } } })
  await page.goto('/notes/21')
  await page.getByText(NOTE_BODY).selectText()
  await page.getByRole('button', { name: 'AI 설명' }).click()
  const reload = page.getByRole('button', { name: '노트 다시 불러오기' })
  await expect(reload).toBeVisible()
  api.mode = 'maintenance'
  await reload.click()
  await expect(page.getByRole('main').getByRole('alert')).toContainText('노트를 불러오지 못했어요')
  await expect(heading(page)).toHaveCount(0)
})

test('노트를 저장하지 못해도 편집 화면과 입력이 남는다',async ({ page }) => {
  const api = await server(page, { role: 'operator' })
  await page.goto('/admin/notes/21')
  await expect(editor(page)).toBeVisible()
  await setDoc(editor(page), '쓰던 본문')
  api.mode = 'maintenance'
  await page.getByRole('region', { name: '저장 막대' }).getByRole('button', { name: '저장' }).click()
  await expect(page.getByText('저장하지 못했어요. 잠시 뒤에 다시 시도해 주세요.')).toBeVisible()
  expect(await docOf(editor(page))).toBe('쓰던 본문')
  await expect(heading(page)).toHaveCount(0)
})

test('편집 중 로그인 상태 재조회가 점검 응답을 받아도 편집 화면이 남는다', async ({ page }) => {
  const api = await server(page, { role: 'operator' })
  await page.goto('/admin/notes/21')
  await expect(editor(page)).toBeVisible()
  await setDoc(editor(page), '쓰던 본문')
  // 저장이 401을 받으면 화면이 로그인 상태를 다시 읽는다(useOperatorGuard). 그 재조회만 점검 응답을 받는다.
  api.overrides['PATCH /api/admin/notes/21'] = (route) => route.fulfill({ status: 401, json: { error: { code: 'login_required', message: 'x', request_id: 'r-1' } } })
  api.mode = 'maintenance'
  const before = api.count('GET /api/me')
  await page.getByRole('region', { name: '저장 막대' }).getByRole('button', { name: '저장' }).click()
  await expect.poll(() => api.count('GET /api/me')).toBe(before + 1)
  await expect(page.getByText('저장하지 못했어요. 잠시 뒤에 다시 시도해 주세요.')).toBeVisible()
  expect(await docOf(editor(page))).toBe('쓰던 본문')
  await expect(heading(page)).toHaveCount(0)
})

test('퀴즈를 만드는 중 자동 재조회는 화면을 안내로 바꾸지 않고, 직접 다시 부르면 안내가 나온다', async ({ page }) => {
  const api = await server(page, { role: 'member' })
  api.overrides['POST /api/quiz/today'] = (route) => route.fulfill({ json: { status: 'generating', retry_after_seconds: 1 } })
  await page.goto('/quiz')
  // 처음 불러오는 중에도 같은 역할의 안내가 있다. 만드는 중으로 바뀐 뒤에 점검을 켜야 자동 재조회를 본다.
  await expect(page.getByRole('main').getByRole('status')).toContainText('퀴즈를 만드는 중이에요')
  api.overrides['POST /api/quiz/today'] = (route) => route.fulfill(failure('maintenance'))
  await expect(page.getByRole('main').getByRole('alert')).toBeVisible()
  await expect(heading(page)).toHaveCount(0)
  await page.getByRole('button', { name: '다시 시도' }).click()
  await expect(heading(page)).toBeFocused()
})
