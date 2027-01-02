import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import { goInApp } from './inApp.ts'

// MEG-65 계정 메뉴(F4-4)와 내 정보(F4-5). playwright.config.ts가 VITE_API_MOCK=true로 서버를 띄우므로 가짜 응답과 합성 계정으로 시험한다.
// 합성 계정은 src/api/mocks/handlers.ts에 있다. 실제 계정·비밀번호가 아니다.
const PASSWORD = 'example-password'

async function loginAs(page: Page, email: string) {
  await page.goto('/login')
  await page.getByLabel('이메일').fill(email)
  await page.getByLabel('비밀번호').fill(PASSWORD)
  await page.getByRole('button', { name: '로그인' }).click()
}

const trigger = (page: Page) => page.getByRole('button', { name: /^내 계정/ })

test('방문자에게는 계정 메뉴가 아니라 로그인 버튼이 보인다', async ({ page }) => {
  await page.goto('/quiz')
  await expect(page.getByRole('banner').getByRole('link', { name: '로그인' })).toBeVisible()
  await expect(trigger(page)).toHaveCount(0)
})

test('F4-4 로그인한 사용자는 계정 아이콘을 눌러 메뉴를 열고 Esc로 닫으면 아이콘으로 포커스가 돌아온다', async ({ page }) => {
  await loginAs(page, 'member@example.test')
  await expect(page).toHaveURL(/\/$/)
  const button = trigger(page)
  await expect(button).toHaveAttribute('aria-haspopup', 'menu')
  await expect(button).toHaveAttribute('aria-expanded', 'false')
  await expect(page.getByRole('menu')).toHaveCount(0)

  await button.click()
  await expect(button).toHaveAttribute('aria-expanded', 'true')
  await expect(button).toHaveAccessibleName('내 계정 메뉴 닫기')
  const menu = page.getByRole('menu', { name: '내 계정' })
  await expect(menu.getByRole('menuitem')).toHaveText(['내 정보', '로그아웃'])
  // 열리면 첫 항목으로 포커스가 간다
  await expect(page.getByRole('menuitem', { name: '내 정보' })).toBeFocused()

  await page.keyboard.press('Escape')
  await expect(page.getByRole('menu')).toHaveCount(0)
  await expect(button).toHaveAttribute('aria-expanded', 'false')
  await expect(button).toBeFocused()
})

test('메뉴 안에서 화살표·Home·End로 항목을 옮기고 바깥을 누르면 닫힌다', async ({ page }) => {
  await loginAs(page, 'member@example.test')
  await trigger(page).click()
  await page.keyboard.press('ArrowDown')
  await expect(page.getByRole('menuitem', { name: '로그아웃' })).toBeFocused()
  await page.keyboard.press('ArrowDown') // 끝에서 처음으로
  await expect(page.getByRole('menuitem', { name: '내 정보' })).toBeFocused()
  await page.keyboard.press('End')
  await expect(page.getByRole('menuitem', { name: '로그아웃' })).toBeFocused()
  await page.keyboard.press('Home')
  await expect(page.getByRole('menuitem', { name: '내 정보' })).toBeFocused()

  await page.getByRole('heading', { level: 2, name: '합성 질문 1입니다.' }).click()
  await expect(page.getByRole('menu')).toHaveCount(0)
})

test('AC-1 내 정보에는 표시 이름과 역할만 보이고 이메일은 보이지 않는다', async ({ page }) => {
  await loginAs(page, 'member@example.test')
  await expect(page).toHaveURL(/\/$/)
  await goInApp(page, '/quiz')
  await trigger(page).click()
  await page.getByRole('menuitem', { name: '내 정보' }).click()
  await expect(page).toHaveURL(/\/me$/)
  await expect(page.getByRole('heading', { level: 1, name: '내 정보' })).toBeVisible()
  const terms = page.locator('dt')
  await expect(terms).toHaveText(['표시 이름', '역할'])
  await expect(page.locator('dd')).toHaveText(['합성 사용자', '일반 사용자'])
  const text = await page.locator('main').innerText()
  expect(text).not.toContain('이메일')
  expect(text).not.toContain('@')
  // 돌아가기는 메뉴를 연 화면으로 간다
  await page.getByRole('link', { name: '돌아가기' }).click()
  await expect(page).toHaveURL(/\/quiz$/)
})

test('AC-1 운영자 계정이면 역할이 운영자로 보이고 돌아가기는 연 화면으로 간다', async ({ page }) => {
  await loginAs(page, 'operator@example.test')
  await expect(page).toHaveURL(/\/$/)
  await trigger(page).click()
  await page.getByRole('menuitem', { name: '내 정보' }).click()
  await expect(page.locator('dd')).toHaveText(['합성 운영자', '운영자'])
  await page.getByRole('link', { name: '돌아가기' }).click()
  await expect(page).toHaveURL(/\/$/)
})

// MEG-400 운영자는 계정 메뉴의 첫 항목으로 운영자 화면과 노트 목록을 오간다(F4-6). 헤더의 글자 링크는 없다.
test('MEG-400 운영자는 어느 사용자 화면에서든 계정 메뉴로 운영자 화면에 간다', async ({ page }) => {
  await loginAs(page, 'operator@example.test')
  await expect(page).toHaveURL(/\/$/)
  for (const path of ['/', '/quiz', '/favorites', '/me']) {
    await goInApp(page, path)
    await expect(trigger(page)).toHaveAccessibleName('내 계정(운영자)')
    await expect(page.getByRole('banner').getByRole('link', { name: '운영자 메뉴' })).toHaveCount(0)
    await trigger(page).click()
    await expect(page.getByRole('menuitem')).toHaveText(['운영자 메뉴', '내 정보', '로그아웃'])
    await expect(page.getByRole('menuitem', { name: '운영자 메뉴' })).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(page).toHaveURL(/\/admin$/)
    await expect(page.getByRole('menu')).toHaveCount(0)
  }
})

test('MEG-400 모든 운영자 화면의 계정 메뉴에서 키보드로 노트 목록에 간다', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 })
  await loginAs(page, 'operator@example.test')
  await expect(page).toHaveURL(/\/$/)
  await goInApp(page, '/admin')
  const nav = page.getByRole('navigation', { name: '운영자 메뉴' })
  for (const label of ['용어 사전', '신고', '계정 발급']) {
    await nav.getByRole('link', { name: label, exact: true }).click()
    await expect(nav.getByRole('link', { name: label, exact: true })).toHaveAttribute('aria-current', 'page')
    await expect(page.getByRole('banner').getByRole('link', { name: '노트 목록 보기' })).toHaveCount(0)
    await trigger(page).click()
    await expect(page.getByRole('menuitem')).toHaveText(['노트 목록 보기', '내 정보', '로그아웃'])
    await page.keyboard.press('Escape')
    await expect(trigger(page)).toBeFocused()
  }
  await page.keyboard.press('Enter')
  await expect(page.getByRole('menuitem', { name: '노트 목록 보기' })).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(page).toHaveURL(/\/$/)
  await expect(trigger(page)).toHaveAccessibleName('내 계정(운영자)')
})

test('MEG-400 내 정보에서 "내 정보"를 다시 누르면 메뉴만 닫히고 돌아가기는 처음 온 화면으로 간다', async ({ page }) => {
  await loginAs(page, 'member@example.test')
  await expect(page).toHaveURL(/\/$/)
  await goInApp(page, '/quiz')
  await trigger(page).click()
  await page.getByRole('menuitem', { name: '내 정보' }).click()
  await expect(page).toHaveURL(/\/me$/)
  await trigger(page).click()
  await expect(page.getByRole('menuitem')).toHaveText(['내 정보', '로그아웃'])
  await expect(page.getByRole('menuitem', { name: '내 정보' })).toHaveAttribute('aria-current', 'page')
  await page.getByRole('menuitem', { name: '내 정보' }).click()
  await expect(page.getByRole('menu')).toHaveCount(0)
  await expect(trigger(page)).toBeFocused()
  await page.getByRole('link', { name: '돌아가기' }).click()
  await expect(page).toHaveURL(/\/quiz$/)
})

test('MEG-400 내 정보의 계정 아이콘은 PC에서 노트 목록과 같은 자리에 있다', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 })
  await loginAs(page, 'operator@example.test')
  await expect(page).toHaveURL(/\/$/)
  const list = await trigger(page).boundingBox()
  await goInApp(page, '/me')
  await expect(page.getByRole('heading', { level: 1, name: '내 정보' })).toBeVisible()
  const info = await trigger(page).boundingBox()
  expect(info?.x).toBe(list?.x)
  expect(info?.y).toBe(list?.y)
})

test('AC-2 로그아웃하면 방문자 상태가 되고 과목·노트 목록으로 간다', async ({ page }) => {
  await loginAs(page, 'member@example.test')
  await trigger(page).click()
  await page.getByRole('menuitem', { name: '로그아웃' }).click()
  await expect(page).toHaveURL(/\/$/)
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('과목')
  // 헤더가 로그인 버튼으로 바뀌었다
  await expect(page.getByRole('banner').getByRole('link', { name: '로그인' })).toBeVisible()
  await expect(trigger(page)).toHaveCount(0)
  // useAuth 상태도 방문자다(앱 안 링크로만 옮겨 상태를 이어서 읽는다)
  await goInApp(page, '/dev/foundation')
  await expect(page.getByText('현재 상태:')).toContainText('방문자')
})

for (const email of ['member@example.test', 'operator@example.test']) {
  test(`MEG-400 내 정보에서 로그아웃해도 과목·노트 목록으로 간다 (${email.split('@')[0]})`, async ({ page }) => {
    await loginAs(page, email)
    await expect(page).not.toHaveURL(/\/login$/)
    await goInApp(page, '/me')
    await trigger(page).click()
    await page.getByRole('menuitem', { name: '로그아웃' }).click()
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('과목')
    await expect(page).toHaveURL(/\/$/)
    // 로그아웃한 뒤 방문자로 내 정보를 열면 로그인 화면이다
    await goInApp(page, '/me')
    await expect(page).toHaveURL(/\/login$/)
  })
}

test('MEG-400 내 정보에서 "내 정보"를 Ctrl+클릭하면 새 탭이 열린다', async ({ page, context }) => {
  await loginAs(page, 'member@example.test')
  await expect(page).toHaveURL(/\/$/)
  await goInApp(page, '/me')
  await trigger(page).click()
  const opened = context.waitForEvent('page')
  await page.getByRole('menuitem', { name: '내 정보' }).click({ modifiers: ['ControlOrMeta'] })
  await (await opened).close()
  await expect(page).toHaveURL(/\/me$/)
})

test('MEG-400 계정 메뉴는 노트 편집의 저장 막대보다 위에 보인다', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 500 })
  await loginAs(page, 'operator@example.test')
  await expect(page).toHaveURL(/\/$/)
  await goInApp(page, '/admin/notes/new')
  const bar = page.getByRole('region', { name: '저장 막대' })
  await expect(bar).toBeVisible()
  // 메뉴와 겹치도록 저장 막대를 헤더 바로 아래로 옮긴다. 쌓임 순서(z-index)는 그대로다.
  await bar.evaluate((el) => { el.style.position = 'fixed'; el.style.top = '56px'; el.style.left = '0'; el.style.right = '0'; el.style.height = '180px' })
  await trigger(page).click()
  await expect(page.getByRole('menuitem')).toHaveCount(3)
  const onTop = await page.getByRole('menuitem').evaluateAll((items) => items.map((item) => {
    const box = item.getBoundingClientRect()
    return item.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2))
  }))
  expect(onTop).toEqual([true, true, true])
})

test('방문자가 내 정보를 직접 열면 로그인 화면으로 간다', async ({ page }) => {
  await page.goto('/me')
  await expect(page).toHaveURL(/\/login$/)
  await expect(page.getByRole('heading', { level: 1, name: '로그인' })).toBeVisible()
})

test('로그아웃 확인은 E03 결과를 세 가지로 가르고, 방문자로 확인한 상태를 함께 돌려준다', async ({ page }) => {
  await page.goto('/login')
  const result = await page.evaluate(async () => {
    const { checkLoggedOut } = await import('/src/account/logout.ts')
    const state = (status: string, role: string) => ({ status, role, displayName: null })
    const run = async (status: string, role: string) => {
      const check = await checkLoggedOut(async () => state(status, role) as never)
      return { result: check.result, state: check.state }
    }
    return {
      // 방문자로 확인됐다. 이 상태를 전역에 그대로 반영하므로 E03을 한 번 더 부르지 않는다
      loggedOut: await run('ready', 'visitor'),
      // 아직 로그인 상태로 읽혔다
      stillMember: await run('ready', 'member'),
      stillOperator: await run('ready', 'operator'),
      // E03을 받지 못하면 loadAuthState는 예외 없이 status 'error', role 'visitor'를 돌려준다. 이때 로그아웃됐다고도, 안 됐다고도 단정하지 않는다.
      stateError: await run('error', 'visitor'),
      loading: await run('loading', 'visitor'),
    }
  })
  expect(result.loggedOut).toEqual({ result: 'logged_out', state: { status: 'ready', role: 'visitor', displayName: null } })
  expect(result.stillMember.result).toBe('still_logged_in')
  expect(result.stillOperator.result).toBe('still_logged_in')
  expect(result.stateError.result).toBe('unknown')
  expect(result.loading.result).toBe('unknown')
})
