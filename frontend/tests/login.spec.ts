import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import { goInApp } from './inApp.ts'

// MEG-64 로그인 화면(F4-1). playwright.config.ts가 VITE_API_MOCK=true로 서버를 띄우므로 가짜 응답과 합성 계정으로 시험한다.
// 합성 계정은 src/api/mocks/handlers.ts에 있다. 실제 계정·비밀번호가 아니다.
const PASSWORD = 'example-password'

async function submit(page: Page, email: string, password: string) {
  await page.getByLabel('이메일').fill(email)
  await page.getByLabel('비밀번호').fill(password)
  await page.getByRole('button', { name: '로그인' }).click()
}

// 로그인 상태를 읽는다. 가짜 로그인 상태는 메모리에만 있어 새로 고치면 사라지므로, 앱 안 링크로만 옮긴다.
// 앱 안에서 공통 기반 샘플(/dev/foundation)로 옮겨서 useAuth의 현재 상태 문장을 돌려준다.
async function readAuthState(page: Page) {
  const guestLink = page.getByRole('link', { name: '로그인 없이 노트 보기' })
  if (await guestLink.count()) {
    await guestLink.click()
    await expect(page.getByRole('heading', { level: 1, name: '과목' })).toBeVisible()
  }
  await goInApp(page, '/dev/foundation')
  return page.getByText('현재 상태:')
}

test('로그인 화면이 목업대로 그려지고 가로로 넘치지 않는다', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text())
  })
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/login')
  await expect(page.getByRole('heading', { level: 1, name: '로그인' })).toBeVisible()
  await expect(page.getByText('계정은 운영자가 만들어 줘요. 직접 가입하는 기능은 없어요.')).toBeVisible()
  await expect(page.getByLabel('이메일')).toHaveAttribute('autocomplete', 'username')
  await expect(page.getByLabel('비밀번호')).toHaveAttribute('autocomplete', 'current-password')
  await expect(page.getByLabel('비밀번호')).toHaveAttribute('type', 'password')
  await expect(page.getByRole('link', { name: '로그인 없이 노트 보기' })).toHaveAttribute('href', '/')
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  expect(errors).toEqual([])
})

test('AC-1·AC-3 사용자 계정으로 로그인하면 로그인 상태가 되고 과목·노트 목록으로 간다', async ({ page }) => {
  await page.goto('/login')
  await submit(page, 'member@example.test', PASSWORD)
  await expect(page).toHaveURL(/\/$/)
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('과목')
  await expect(await readAuthState(page)).toContainText('사용자')
  await expect(page.getByText('현재 상태:')).toContainText('합성 사용자')
})

test('AC-1·AC-3 운영자 계정으로 로그인하면 과목·노트 목록으로 간다', async ({ page }) => {
  await page.goto('/login')
  await submit(page, 'operator@example.test', PASSWORD)
  await expect(page).toHaveURL(/\/$/)
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('과목')
  await expect(page.getByRole('button', { name: '내 계정(운영자)' })).toBeVisible()
  await expect(await readAuthState(page)).toContainText('운영자')
})

test('AC-2 로그인에 실패하면 임시 문구가 보이고 이메일은 남으며 비밀번호는 비워진다', async ({ page }) => {
  await page.goto('/login')
  await submit(page, 'member@example.test', 'wrong-password')
  await expect(page).toHaveURL(/\/login$/)
  const alert = page.getByRole('alert')
  await expect(alert).toContainText('이메일 또는 비밀번호가 맞지 않아요.')
  await expect(page.getByLabel('이메일')).toHaveValue('member@example.test')
  await expect(page.getByLabel('비밀번호')).toHaveValue('')
  await expect(page.getByLabel('비밀번호')).toBeFocused()
  await expect(page.getByLabel('비밀번호')).toHaveAttribute('aria-invalid', 'true')
  // 실패한 뒤에도 방문자 상태 그대로다.
  await expect(await readAuthState(page)).toContainText('방문자')
})

test('AC-2 계정이 없어도 같은 문구다(계정 유무를 알리지 않는다)', async ({ page }) => {
  await page.goto('/login')
  await submit(page, 'nobody@example.test', PASSWORD)
  await expect(page.getByRole('alert')).toContainText('이메일 또는 비밀번호가 맞지 않아요.')
})

test('MEG-330 AC-3 허용되지 않은 주소에서 로그인하면 이유를 알리고 입력은 그대로 둔다', async ({ page }) => {
  await page.goto('/login')
  // 가짜 응답은 이 합성 이메일에 403 origin_not_allowed를 준다(src/api/mocks/handlers.ts).
  await submit(page, 'blocked-origin@example.test', PASSWORD)
  await expect(page).toHaveURL(/\/login$/)
  const alert = page.getByRole('alert')
  await expect(alert).toContainText('이 주소에서는 로그인할 수 없어요')
  await expect(alert).toContainText('서비스 주소로 들어와서 다시 로그인해 주세요.')
  // 비밀번호 오류·잠시 뒤 재시도 문구와 섞이지 않는다.
  await expect(page.getByText('이메일 또는 비밀번호가 맞지 않아요.')).toHaveCount(0)
  await expect(page.getByText('잠시 뒤에 다시 시도해 주세요.')).toHaveCount(0)
  await expect(page.getByLabel('비밀번호')).not.toHaveAttribute('aria-invalid', 'true')
  await expect(page.getByLabel('이메일')).toHaveValue('blocked-origin@example.test')
  await expect(page.getByLabel('비밀번호')).toHaveValue(PASSWORD)
})

test('실패 뒤 올바른 계정으로 다시 로그인할 수 있다', async ({ page }) => {
  await page.goto('/login')
  await submit(page, 'member@example.test', 'wrong-password')
  await expect(page.getByRole('alert')).toBeVisible()
  await page.getByLabel('비밀번호').fill(PASSWORD)
  await page.getByRole('button', { name: '로그인' }).click()
  await expect(page).toHaveURL(/\/$/)
})

test('실패 종류는 서버 message가 아니라 code로 가른다', async ({ page }) => {
  await page.goto('/login')
  const result = await page.evaluate(async () => {
    const { ApiError } = await import('/src/api/client.ts')
    const { classifyLoginFailure } = await import('/src/auth/login.ts')
    const make = (status: number, code: string, message: string, retry?: number) =>
      new ApiError(status, { code, message, request_id: 'r-test', ...(retry ? { retry_after_seconds: retry } : {}) })
    return {
      credentials: classifyLoginFailure(make(401, 'invalid_credentials', '아무 글자나')),
      rateLimited: classifyLoginFailure(make(429, 'rate_limited', 'x', 30)),
      originBlocked: classifyLoginFailure(make(403, 'origin_not_allowed', 'x')),
      // 같은 403이라도 다른 code는 주소 문제가 아니다
      forbidden: classifyLoginFailure(make(403, 'forbidden', 'x')),
      unavailable: classifyLoginFailure(make(503, 'service_unavailable', 'x')),
      network: classifyLoginFailure(make(0, 'network_error', 'x')),
      notAnApiError: classifyLoginFailure(new Error('boom')),
    }
  })
  expect(result.credentials).toEqual({ kind: 'credentials' })
  expect(result.rateLimited).toEqual({ kind: 'rate_limited', retryAfterSeconds: 30 })
  expect(result.originBlocked).toEqual({ kind: 'origin_blocked' })
  expect(result.forbidden).toEqual({ kind: 'unavailable' })
  expect(result.unavailable).toEqual({ kind: 'unavailable' })
  expect(result.network).toEqual({ kind: 'unavailable' })
  expect(result.notAnApiError).toEqual({ kind: 'unavailable' })
})

test('로그인 직후 상태가 확인된 경우에만 이동한다(E03 실패·쿠키 미적용이면 이동하지 않는다)', async ({ page }) => {
  await page.goto('/login')
  const result = await page.evaluate(async () => {
    const { confirmLogin } = await import('/src/auth/login.ts')
    const state = (status: string, role: string) => ({ status, role, displayName: null })
    return {
      member: await confirmLogin(async () => state('ready', 'member') as never),
      operator: await confirmLogin(async () => state('ready', 'operator') as never),
      // E03이 네트워크 오류·503으로 실패하면 refresh는 예외 없이 status 'error', role 'visitor'를 돌려준다
      stateError: await confirmLogin(async () => state('error', 'visitor') as never),
      // 쿠키가 적용되지 않아 E03이 authenticated: false를 돌려주면 ready이지만 방문자다
      stillVisitor: await confirmLogin(async () => state('ready', 'visitor') as never),
      stillLoading: await confirmLogin(async () => state('loading', 'visitor') as never),
    }
  })
  expect(result.member).toEqual({ ok: true, role: 'member' })
  expect(result.operator).toEqual({ ok: true, role: 'operator' })
  expect(result.stateError).toEqual({ ok: false })
  expect(result.stillVisitor).toEqual({ ok: false })
  expect(result.stillLoading).toEqual({ ok: false })
})

// ---- MEG-407 로그인하면 보던 화면으로 돌아간다 ----
const headerLogin = (page: Page) => page.getByRole('banner').getByRole('link', { name: '로그인' })
const account = (page: Page) => page.getByRole('button', { name: /^내 계정/ })
const urlPart = (page: Page) => page.evaluate(() => location.pathname + location.search + location.hash)

for (const path of ['/notes/11?view=a%20b#part-2', '/?subject_id=1', '/quiz', '/quiz?tab=review', '/favorites']) {
  for (const email of ['member@example.test', 'operator@example.test']) {
    test(`MEG-407 AC-1 ${path}에서 ${email}로 로그인하면 같은 주소로 돌아간다`, async ({ page }) => {
      await page.goto(path)
      // 퀴즈는 방문자에게 로그인 안내 시트를 먼저 연다. 시트를 닫고 헤더의 로그인을 누른다.
      if (path.startsWith('/quiz')) {
        const prompt = page.getByRole('dialog', { name: '로그인이 필요해요' })
        await expect(prompt).toBeVisible()
        await page.keyboard.press('Escape')
        await expect(prompt).toBeHidden()
      }
      await headerLogin(page).click()
      await expect(page).toHaveURL(/\/login$/)
      await submit(page, email, PASSWORD)
      await expect(account(page)).toBeVisible()
      expect(await urlPart(page)).toBe(path)
    })
  }
}

test('MEG-407 AC-1 로그인한 뒤 뒤로 가도 로그인 화면이 다시 나오지 않는다', async ({ page }) => {
  await page.goto('/')
  await goInApp(page, '/notes/11')
  await headerLogin(page).click()
  await submit(page, 'member@example.test', PASSWORD)
  await expect(account(page)).toBeVisible()
  await expect(page).toHaveURL(/\/notes\/11$/)
  for (const url of [/\/notes\/11$/, /\/$/]) {
    await page.goBack()
    await expect(page).toHaveURL(url)
    await expect(account(page)).toBeVisible()
  }
})

test('MEG-407 AC-3 로그인에 한 번 실패한 뒤 성공해도 보던 노트로 돌아간다', async ({ page }) => {
  await page.goto('/notes/11')
  await headerLogin(page).click()
  await submit(page, 'member@example.test', 'wrong-password')
  await expect(page.getByRole('alert')).toBeVisible()
  await page.getByLabel('비밀번호').fill(PASSWORD)
  await page.getByRole('button', { name: '로그인' }).click()
  await expect(page).toHaveURL(/\/notes\/11$/)
  await expect(account(page)).toBeVisible()
})

test('MEG-407 로그인 화면을 새로 고쳐도 보던 노트로 돌아간다', async ({ page }) => {
  await page.goto('/notes/11')
  await headerLogin(page).click()
  await expect(page).toHaveURL(/\/login$/)
  await page.reload()
  await submit(page, 'member@example.test', PASSWORD)
  await expect(page).toHaveURL(/\/notes\/11$/)
})

test('MEG-407 AC-4 앱 밖 주소나 로그인 화면으로는 돌아가지 않는다', async ({ page }) => {
  await page.goto('/login')
  const result = await page.evaluate(async () => {
    const { afterLoginPath } = await import('/src/auth/login.ts')
    const from = ['https://evil.example', '//evil.example', '/\\evil.example', '/\t/evil.example', 'javascript:alert(1)', 'notes/11', '', 3, null,
      '/login', '/login/', '/LOGIN?x=1', '/login#a']
    return {
      blocked: [undefined, null, {}, 'x', ...from.map((value) => ({ from: value }))].map((state) => afterLoginPath(state)),
      // 로그인 화면과 앞 글자만 같은 주소나 값에 /login이 든 주소는 막지 않는다
      allowed: ['/', '/notes/11?next=/login#login', '/loginhelp'].map((value) => afterLoginPath({ from: value })),
    }
  })
  expect(new Set(result.blocked)).toEqual(new Set(['/']))
  expect(result.allowed).toEqual(['/', '/notes/11?next=/login#login', '/loginhelp'])
})

test('MEG-407 AC-5 노트의 로그인 안내 시트에서 로그인하면 그 노트로 돌아가고 시트는 닫혀 있다', async ({ page }) => {
  await page.goto('/notes/11')
  await page.getByRole('link', { name: 'ExampleTerm' }).click()
  await page.getByRole('button', { name: '즐겨찾기', exact: true }).click()
  await page.getByRole('dialog', { name: '로그인이 필요해요' }).getByRole('link', { name: '로그인' }).click()
  await expect(page).toHaveURL(/\/login$/)
  await submit(page, 'member@example.test', PASSWORD)
  await expect(page).toHaveURL(/\/notes\/11$/)
  await expect(account(page)).toBeVisible()
  await expect(page.getByRole('dialog')).toHaveCount(0)
})

for (const [name, path] of [['노트 목록', '/'], ['노트', '/notes/11']]) {
  test(`MEG-407 AC-5 ${name}에서 오늘의 퀴즈를 눌러 로그인하면 퀴즈로 가고, 뒤로 가면 ${name}이다`, async ({ page }) => {
    // 노트의 '오늘의 퀴즈'는 PC 폭 사이드바에만 있다.
    if (path !== '/') await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto(path)
    await page.getByRole('button', { name: '오늘의 퀴즈' }).first().click()
    await page.getByRole('dialog', { name: '로그인이 필요해요' }).getByRole('link', { name: '로그인' }).click()
    await expect(page).toHaveURL(/\/login$/)
    await submit(page, 'member@example.test', PASSWORD)
    await expect(page).toHaveURL(/\/quiz$/)
    await expect(account(page)).toBeVisible()
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await page.goBack()
    await expect.poll(() => urlPart(page)).toBe(path)
  })
}

test('MEG-407 AC-5 퀴즈 안내를 닫고 다른 안내에서 로그인하면 퀴즈가 아니라 보던 노트로 돌아간다', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto('/notes/11')
  const prompt = page.getByRole('dialog', { name: '로그인이 필요해요' })
  await page.getByRole('button', { name: '오늘의 퀴즈' }).first().click()
  await expect(prompt).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(prompt).toBeHidden()
  await page.getByRole('link', { name: 'ExampleTerm' }).click()
  await page.getByRole('button', { name: '즐겨찾기', exact: true }).click()
  await prompt.getByRole('link', { name: '로그인' }).click()
  await submit(page, 'member@example.test', PASSWORD)
  await expect(page).toHaveURL(/\/notes\/11$/)
})

test('MEG-407 내 정보를 주소로 연 방문자는 로그인한 뒤 내 정보로 돌아온다', async ({ page }) => {
  await page.goto('/me')
  await expect(page).toHaveURL(/\/login$/)
  await submit(page, 'member@example.test', PASSWORD)
  await expect(page).toHaveURL(/\/me$/)
  await expect(page.getByRole('heading', { level: 1, name: '내 정보' })).toBeVisible()
})
