import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import { goInApp } from './inApp.ts'
import { error, quizServer } from './quizServer.ts'

// MEG-438 오늘의 퀴즈 모달(E40·E41). playwright.notes.config.ts(가짜 API 끔)에서 합성 HTTP 응답으로 돈다.
// 08:30과 풀 문제가 있는지는 서버가 정한다(백엔드 시험). 여기서는 언제 묻고 무엇을 띄우는지를 본다.
const ASK = 'GET /api/quiz/prompt'
const SAVE = 'PUT /api/quiz/prompt'
const TODAY = '2027-01-04'
const show = (kind: 'new' | 'review' = 'new', quiz_date = TODAY) => ({ show: true, quiz_date, kind })
const hide = (quiz_date = TODAY) => ({ show: false, quiz_date, kind: null })
const modal = (page: Page, name = '어제 본 용어, 떠올려 볼까요?') => page.getByRole('dialog', { name })
const back = (page: Page) => page.evaluate(() => window.dispatchEvent(new Event('focus')))
const kst = (time: string) => new Date(`2027-01-04T${time}:00+09:00`)

async function start(page: Page, prompt: object, options: Parameters<typeof quizServer>[1] = {}) {
  await page.clock.setFixedTime(kst('10:00'))
  const server = await quizServer(page, options)
  server.prompt = prompt
  // 용어가 있는 긴 노트
  const line = '합성 본문 문장입니다. 읽던 자리를 확인합니다.\n\n'
  const body = `${line.repeat(30)}UDP를 봅니다.\n\n${line.repeat(30)}`
  const at = body.indexOf('UDP')
  await page.route('**/api/notes/11', (route) => route.fulfill({ json: {
    id: 11, revision: 1, title: '합성 노트 11', studied_on: null, subjects: [], sources: [], body_markdown: body, images: {},
    glossary_terms: [{ term_id: 31, key: 'udp', label: 'UDP' }], glossary_spans: [{ start: at, end: at + 3, term_id: 31 }],
  } }))
  return server
}

test('AC-1 풀기를 누르면 퀴즈로 가고 그날 다시 묻지 않는다', async ({ page }) => {
  const server = await start(page, show())
  await page.goto('/notes/11')
  await expect(modal(page)).toBeVisible()
  await expect(page.getByRole('heading', { name: '어제 본 용어, 떠올려 볼까요?' })).toBeFocused()
  await expect(modal(page)).toHaveAccessibleDescription(/답을 쓰지 않고 떠올려만 봐도 돼요/)
  // 모달을 띄우는 것만으로 문제를 만들지 않는다
  expect(server.count('POST /api/quiz/today')).toBe(0)
  await modal(page).getByRole('button', { name: '풀기' }).click()
  await expect(page).toHaveURL(/\/quiz$/)
  await expect(page.getByText('합성 질문 51')).toBeVisible()
  expect(server.bodies).toEqual([{ quiz_date: TODAY, choice: 'start' }])
  const asked = server.count(ASK)
  await goInApp(page, '/')
  await back(page)
  await page.waitForTimeout(300)
  await expect(modal(page)).toHaveCount(0)
  expect(server.count(ASK)).toBe(asked)
})

for (const [name, close] of [
  ['나중에', (page: Page) => modal(page).getByRole('button', { name: '나중에' }).click()],
  ['Esc', (page: Page) => page.keyboard.press('Escape')],
  ['바깥 누르기', (page: Page) => page.mouse.click(8, 80)],
] as const) {
  for (const width of [390, 1440]) {
    test(`AC-1, AC-2 ${name}로 닫으면 보던 자리가 남고 다시 묻지 않는다 (${width}px)`, async ({ page }) => {
      await page.setViewportSize({ width, height: 844 })
      const server = await start(page, {})
      await page.goto('/notes/11')
      const term = page.getByRole('button', { name: /UDP/ }).or(page.getByRole('link', { name: /UDP/ })).first()
      await expect(term).toBeVisible()
      // 늦게 온 글꼴이 줄을 다시 배치하면 읽던 자리가 1px 움직인다
      await page.evaluate(() => document.fonts.ready)
      await term.focus()
      const top = await page.evaluate(() => window.scrollY)
      expect(top).toBeGreaterThan(200)
      server.prompt = show()
      await back(page)
      await expect(modal(page)).toBeVisible()
      await close(page)
      await expect(modal(page)).toHaveCount(0)
      await expect(page).toHaveURL(/\/notes\/11$/)
      await expect(term).toBeFocused()
      expect(await page.evaluate(() => window.scrollY)).toBe(top)
      await expect.poll(() => server.bodies).toEqual([{ quiz_date: TODAY, choice: 'later' }])
      await back(page)
      await goInApp(page, '/')
      await page.waitForTimeout(300)
      await expect(modal(page)).toHaveCount(0)
    })
  }
}

test('AC-2 기록을 저장하지 못해도 이 창에서는 그날 다시 뜨지 않고, 다음 날에는 묻는다', async ({ page }) => {
  const server = await start(page, show())
  server.fail[SAVE] = (route) => route.fulfill(error(500, 'internal_error'))
  await page.goto('/')
  await modal(page).getByRole('button', { name: '나중에' }).click()
  await back(page)
  await page.waitForTimeout(300)
  await expect(modal(page)).toHaveCount(0)
  await expect(page.getByText(/저장하지 못/)).toHaveCount(0)
  server.prompt = show('new', '2027-01-05')
  await page.clock.setFixedTime(new Date('2027-01-05T08:29:00+09:00'))
  await back(page)
  await page.waitForTimeout(300)
  await expect(modal(page)).toHaveCount(0)
  await page.clock.setFixedTime(new Date('2027-01-05T08:30:00+09:00'))
  await back(page)
  await expect(modal(page)).toBeVisible()
})

test('AC-2 고른 뒤 늦게 온 답으로 다시 뜨지 않고, 다른 기기에서 닫았으면 사라진다', async ({ page }) => {
  const server = await start(page, show())
  await page.goto('/')
  await expect(modal(page)).toBeVisible()
  let release = () => {}
  server.fail[ASK] = async (route) => {
    await new Promise<void>((resolve) => { release = resolve })
    return route.fulfill({ json: show() })
  }
  const before = server.count(ASK)
  await back(page)
  await expect.poll(() => server.count(ASK)).toBe(before + 1)
  await modal(page).getByRole('button', { name: '나중에' }).click()
  release()
  await page.waitForTimeout(300)
  await expect(modal(page)).toHaveCount(0)

  // 새로 고치면 서버가 다시 답한다
  server.fail[ASK] = undefined
  await page.reload()
  await expect(modal(page)).toBeVisible()
  server.prompt = hide()
  await back(page)
  await expect(modal(page)).toHaveCount(0)
})

test('AC-3 풀 문제가 없으면 뜨지 않고 그날 다시 묻지 않는다', async ({ page }) => {
  const server = await start(page, hide())
  await page.goto('/')
  await expect.poll(() => server.count(ASK)).toBeGreaterThan(0)
  await page.waitForTimeout(300)
  const asked = server.count(ASK)
  await back(page)
  await goInApp(page, '/favorites')
  await page.waitForTimeout(300)
  expect(server.count(ASK)).toBe(asked)
  await expect(modal(page)).toHaveCount(0)
})

test('AC-3 8시 30분 전에는 뜨지 않고, 지난 뒤 창으로 돌아오면 뜬다', async ({ page }) => {
  const server = await start(page, hide('2027-01-03'))
  await page.clock.setFixedTime(kst('08:29'))
  await page.goto('/')
  await expect.poll(() => server.count(ASK)).toBeGreaterThan(0)
  await page.waitForTimeout(300)
  const asked = server.count(ASK)
  await back(page)
  await page.waitForTimeout(200)
  expect(server.count(ASK)).toBe(asked)
  await expect(modal(page)).toHaveCount(0)
  server.prompt = show()
  await page.clock.setFixedTime(kst('08:30'))
  await back(page)
  await expect(modal(page)).toBeVisible()
})

test('AC-3 로그인하지 않으면 묻지 않고, 로그인하면 보던 화면 위에 뜬다', async ({ page }) => {
  const server = await start(page, show(), { role: 'visitor' })
  await page.route('**/api/auth/login', (route) => {
    server.role = 'member'
    return route.fulfill({ json: { user: { role: 'member', display_name: '합성 사용자' } } })
  })
  await page.goto('/notes/11')
  await expect(page.getByRole('heading', { name: '합성 노트 11' })).toBeVisible()
  await back(page)
  await page.waitForTimeout(300)
  expect(server.count(ASK)).toBe(0)
  await page.getByRole('link', { name: '로그인', exact: true }).first().click()
  await page.getByLabel('이메일').fill('a@example.com')
  await page.getByLabel('비밀번호').fill('synthetic-pass')
  await page.getByRole('button', { name: '로그인' }).click()
  await expect(page).toHaveURL(/\/notes\/11$/)
  await expect(modal(page)).toBeVisible()
})

test('AC-3 확인하지 못하면 뜨지 않고, 창으로 돌아오면 다시 묻는다', async ({ page }) => {
  const server = await start(page, show())
  server.fail[ASK] = (route) => route.fulfill(error(503, 'service_unavailable'))
  await page.goto('/')
  await expect.poll(() => server.count(ASK)).toBeGreaterThan(0)
  await page.waitForTimeout(300)
  await expect(modal(page)).toHaveCount(0)
  server.fail[ASK] = undefined
  await back(page)
  await expect(modal(page)).toBeVisible()
})

test('AC-4 내 정보와 로그인 화면에서는 뜨지 않고, 노트 목록으로 가면 뜬다', async ({ page }) => {
  const server = await start(page, show())
  for (const path of ['/me', '/login', '/admin']) {
    await page.goto(path === '/admin' ? '/me' : path)
    if (path === '/admin') {
      await page.route('**/api/me', (route) => route.fulfill({ json: { authenticated: true, role: 'operator', display_name: '합성 운영자' } }))
      await page.goto(path)
    }
    await back(page)
    await page.waitForTimeout(300)
    await expect(page).toHaveURL(new RegExp(`${path}$`))
    expect(server.count(ASK), path).toBe(0)
  }
  await goInApp(page, '/')
  await expect(modal(page)).toBeVisible()
})

test('AC-4 오늘의 퀴즈를 직접 열었으면 나와도 묻지 않는다', async ({ page }) => {
  const server = await start(page, show())
  await page.goto('/quiz')
  await expect(page.getByText('합성 질문 51')).toBeVisible()
  await goInApp(page, '/')
  await page.waitForTimeout(300)
  await expect(modal(page)).toHaveCount(0)
  expect(server.count(ASK)).toBe(0)
})

for (const width of [390, 1440]) {
  test(`AC-4 용어 설명이 열려 있으면 닫힌 뒤에 뜬다 (${width}px)`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 })
    const server = await start(page, {})
    await page.goto('/notes/11')
    const term = page.getByRole('button', { name: /UDP/ }).or(page.getByRole('link', { name: /UDP/ })).first()
    await term.click()
    await expect(page.getByText('합성 용어 설명')).toBeVisible()
    server.prompt = show()
    const before = server.count(ASK)
    await back(page)
    await expect.poll(() => server.count(ASK)).toBeGreaterThan(before)
    await page.waitForTimeout(300)
    await expect(modal(page)).toHaveCount(0)
    await page.getByRole('button', { name: '닫기' }).first().click()
    await expect(modal(page)).toBeVisible()
    await expect(page.getByText('합성 용어 설명')).toHaveCount(0)
    await page.keyboard.press('Escape')
    await expect(modal(page)).toHaveCount(0)
    await expect(term).toBeFocused()
  })
}

test('AC-4 즐겨찾기에서는 뜨고, 다시 볼 문제 탭만 보고 나오면 여전히 묻는다', async ({ page }) => {
  const server = await start(page, show())
  await page.goto('/quiz?tab=review')
  await expect(page.getByRole('link', { name: '다시 볼 문제', exact: true })).toHaveAttribute('aria-current', 'page')
  await page.waitForTimeout(300)
  await expect(modal(page)).toHaveCount(0)
  expect(server.count(ASK)).toBe(0)
  await goInApp(page, '/favorites')
  await expect(modal(page)).toBeVisible()
})

// 리뷰에서 나온 경우들
test('AC-2 밤새 열어 둔 모달에서 나중에를 누르면 오늘 고른 것으로 저장하고 다시 뜨지 않는다', async ({ page }) => {
  const server = await start(page, show())
  await page.goto('/')
  await expect(modal(page)).toBeVisible()
  // 다음 날 창으로 돌아오자마자 누른다. 새로 물은 답은 누른 뒤에 온다.
  await page.clock.setFixedTime(new Date('2027-01-05T08:40:00+09:00'))
  let release = () => {}
  server.fail[ASK] = async (route) => {
    await new Promise<void>((resolve) => { release = resolve })
    return route.fulfill({ json: show('new', '2027-01-05') })
  }
  const before = server.count(ASK)
  await back(page)
  await expect.poll(() => server.count(ASK)).toBe(before + 1)
  await modal(page).getByRole('button', { name: '나중에' }).click()
  release()
  await page.waitForTimeout(300)
  await expect(modal(page)).toHaveCount(0)
  expect(server.bodies).toEqual([{ quiz_date: '2027-01-05', choice: 'later' }])
})

test('AC-2 다른 기기에서 닫아 모달이 사라져도 보던 자리로 돌아간다', async ({ page }) => {
  const server = await start(page, {})
  await page.goto('/notes/11')
  const term = page.getByRole('link', { name: /UDP/ })
  await term.focus()
  server.prompt = show()
  await back(page)
  await expect(modal(page)).toBeVisible()
  server.prompt = hide()
  await back(page)
  await expect(modal(page)).toHaveCount(0)
  await expect(term).toBeFocused()
  expect(server.bodies).toEqual([])
})

test('AC-4 계정 메뉴가 열려 있으면 닫힌 뒤에 뜬다', async ({ page }) => {
  const server = await start(page, {})
  await page.goto('/')
  const account = page.getByRole('button', { name: '내 계정' })
  await account.click()
  await expect(page.getByRole('menu')).toBeVisible()
  server.prompt = show()
  const before = server.count(ASK)
  await back(page)
  await expect.poll(() => server.count(ASK)).toBeGreaterThan(before)
  await page.waitForTimeout(300)
  await expect(modal(page)).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(modal(page)).toBeVisible()
  await modal(page).getByRole('button', { name: '나중에' }).click()
  await expect(account).toBeFocused()
})

test('AC-4 기다리는 동안 다른 기기에서 풀었으면 창을 닫아도 뜨지 않는다', async ({ page }) => {
  const server = await start(page, {})
  await page.goto('/')
  await page.getByRole('button', { name: '내 계정' }).click()
  server.prompt = show()
  const before = server.count(ASK)
  await back(page)
  await expect.poll(() => server.count(ASK)).toBe(before + 1)
  await page.waitForTimeout(200)
  server.prompt = hide()
  await page.keyboard.press('Escape')
  await expect.poll(() => server.count(ASK)).toBe(before + 2)
  await page.waitForTimeout(300)
  await expect(modal(page)).toHaveCount(0)
})

test('모달을 연 채 뒤로 가면 닫히고, 고른 것이 아니라서 창으로 돌아오면 다시 묻는다', async ({ page }) => {
  const server = await start(page, {})
  await page.goto('/')
  await goInApp(page, '/notes/11')
  await expect(page.getByRole('heading', { name: '합성 노트 11' })).toBeVisible()
  server.prompt = show()
  await back(page)
  await expect(modal(page)).toBeVisible()
  await page.goBack()
  await expect(modal(page)).toHaveCount(0)
  expect(server.bodies).toEqual([])
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
  await expect(modal(page)).toBeVisible()
})

test('모달 안에서 글자를 끌다 바깥에서 놓아도 닫히지 않는다', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await start(page, show())
  await page.goto('/')
  const box = (await modal(page).getByRole('heading').boundingBox())!
  await page.mouse.move(box.x + 20, box.y + 10)
  await page.mouse.down()
  await page.mouse.move(100, 800, { steps: 4 })
  await page.mouse.up()
  await page.waitForTimeout(200)
  await expect(modal(page)).toBeVisible()
  await page.mouse.click(100, 800)
  await expect(modal(page)).toHaveCount(0)
})

for (const [width, place] of [[390, '노트 목록의'], [1440, '왼쪽 메뉴의']] as const) {
  test(`AC-5 시안의 문구와 크기, 키보드 (${width}px)`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 })
    await start(page, show('review'))
    await page.goto('/notes/11')
    const dialog = modal(page, '다시 볼 문제가 있어요')
    await expect(dialog).toBeVisible()
    await expect(dialog).toContainText('지난번에 헷갈렸던 문제를 다시 떠올려 볼 수 있어요.')
    await expect(dialog).toContainText(`나중에 ${place} '오늘의 퀴즈'에서 풀 수도 있어요.`)
    await page.evaluate(() => document.fonts.ready)
    await info.attach('modal', { body: await page.screenshot({ path: info.outputPath('modal.png') }), contentType: 'image/png' })
    const box = (await dialog.boundingBox())!
    if (width === 390) {
      expect(box.width).toBe(390)
      expect(box.y + box.height).toBe(844)
    } else {
      expect(box.width).toBe(440)
      expect(box.x).toBe(500)
      expect(box.y).toBe(240)
    }
    for (const button of await dialog.getByRole('button').all()) expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44)
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
    await page.keyboard.press('Tab')
    await expect(dialog.getByRole('button', { name: '나중에' })).toBeFocused()
    await page.keyboard.press('Tab')
    await expect(dialog.getByRole('button', { name: '풀기' })).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(page).toHaveURL(/\/quiz$/)
  })
}
