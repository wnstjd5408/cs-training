import { expect, test } from '@playwright/test'
import type { Locator, Page, TestInfo } from '@playwright/test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { goInApp } from './inApp.ts'

// MEG-390 '웹도 함께 찾기' 화면(캔버스 F6-24). 가짜 API(src/api/mocks/agent.ts)의 setAgentMockWeb이 E34와 E29의 웹 검색을 흉내 낸다.
// 실제 검색 서비스와 모델은 부르지 않는다. playwright.config.ts의 agent-enabled에서 돈다.

const PC = { width: 1280, height: 800 }
const MOBILE = { width: 390, height: 844 }
const SELECTED = 'UnknownWord 는 사전에 없습니다.'
const NOTICE = '질문을 외부 검색 서비스로도 보내요. 이름이나 회사 정보는 빼 주세요.'
const ON_NOTE = '질문을 외부로도 보내요. 이름이나 회사 정보는 빼 주세요.'
const QUESTION = '로드 밸런서는 응답이 없는 연결을 언제 끊어?'

/* eslint-disable @typescript-eslint/no-explicit-any */
async function web(page: Page, next: Record<string, unknown>) {
  await page.evaluate(async (next) => {
    const m = await import(/* @vite-ignore */ '/src/api/mocks/agent.ts')
    m.setAgentMockWeb(next)
  }, next)
}

async function mock(page: Page, scenario: string, stepMs?: number) {
  await page.evaluate(async ({ scenario, stepMs }) => {
    const m = await import(/* @vite-ignore */ '/src/api/mocks/agent.ts')
    m.setAgentMockScenario(scenario, stepMs === undefined ? {} : { stepMs })
  }, { scenario, stepMs })
}

async function requests(page: Page): Promise<{ method: string; path: string; body?: any }[]> {
  return page.evaluate(async () => {
    const m = await import(/* @vite-ignore */ '/src/api/mocks/agent.ts')
    return m.agentMockRequests()
  })
}

// 질문마다 보낸 web_search 값(보내지 않았으면 'none')
const sentWeb = async (page: Page) => (await requests(page)).filter((r) => r.path.endsWith('/turns')).map((r) => r.body.web_search ?? 'none')

async function login(page: Page, viewport = PC, state: Record<string, unknown> = { status: 'available' }) {
  await page.setViewportSize(viewport)
  await page.goto('/login')
  await page.getByLabel('이메일').fill('member@example.test')
  await page.getByLabel('비밀번호').fill('example-password')
  await page.getByRole('button', { name: '로그인' }).click()
  await expect(page).toHaveURL(/\/quiz$/)
  await page.evaluate(async () => {
    const m = await import(/* @vite-ignore */ '/src/api/mocks/agent.ts')
    m.resetAgentMock()
  })
  await web(page, state)
  await goInApp(page, '/notes/11')
  await expect(page.getByRole('heading', { level: 1, name: 'Example Note' })).toBeVisible()
}

async function openPanel(page: Page): Promise<Locator> {
  await page.evaluate((text) => {
    const walker = document.createTreeWalker(document.querySelector('[data-note-body]')!, NodeFilter.SHOW_TEXT)
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const at = node.textContent?.indexOf(text) ?? -1
      if (at < 0) continue
      const range = document.createRange()
      range.setStart(node, at)
      range.setEnd(node, at + text.length)
      document.getSelection()!.removeAllRanges()
      document.getSelection()!.addRange(range)
      return
    }
    throw new Error(`글자를 찾지 못했어요: ${text}`)
  }, SELECTED)
  await page.getByRole('button', { name: 'AI에게 질문', exact: true }).click()
  const panel = page.getByRole('dialog', { name: 'AI에게 질문' })
  await expect(panel).toBeVisible()
  return panel
}

const plus = (panel: Locator) => panel.getByRole('button', { name: '질문 옵션' })
const menu = (panel: Locator) => panel.getByRole('group', { name: '질문 옵션' })
const toggle = (panel: Locator) => panel.getByRole('switch', { name: '웹도 함께 찾기' })
const chip = (panel: Locator) => panel.getByRole('button', { name: '웹 켜짐, 끄기' })
const input = (panel: Locator) => panel.getByRole('textbox')

async function turnOn(panel: Locator) {
  await plus(panel).click()
  await toggle(panel).click()
  await expect(chip(panel)).toBeVisible()
}

async function ask(panel: Locator, text = QUESTION) {
  await input(panel).fill(text)
  await panel.getByRole('button', { name: '보내기' }).click()
}

async function shot(page: Page, testInfo: TestInfo, name: string) {
  // 켜고 끄는 순간의 움직임이 아니라 멈춘 화면을 남긴다.
  const body = await page.screenshot({ animations: 'disabled' })
  await testInfo.attach(name, { body, contentType: 'image/png' })
  const dir = process.env.AGENT_SHOT_DIR
  if (dir) writeFileSync(join(dir, `${name}.png`), body)
}

for (const [device, viewport, theme] of [['PC', PC, 'light'], ['PC', PC, 'dark'], ['모바일', MOBILE, 'light'], ['모바일', MOBILE, 'dark']] as const) {
  test(`${device} ${theme}: 메뉴 안내 → 켜기 → 검색 중 → 찾은 자료 → 노트와 웹 출처를 나눈 답변`, async ({ page }, testInfo) => {
    const suffix = `${device === 'PC' ? '' : 'm'}-${theme}`
    await login(page, viewport)
    await page.evaluate((theme) => { document.documentElement.dataset.theme = theme }, theme)
    const panel = await openPanel(page)
    // AC-2: 켜기 전에 외부 검색 안내가 보이고, 스위치의 설명으로도 읽힌다
    await expect(chip(panel)).toHaveCount(0)
    await plus(panel).click()
    await expect(toggle(panel)).toHaveAttribute('aria-checked', 'false')
    await expect(menu(panel).getByText(NOTICE)).toBeVisible()
    await expect(toggle(panel)).toHaveAccessibleDescription(`${NOTICE} 오늘 10번 쓸 수 있어요.`)
    await shot(page, testInfo, `F6-24a${suffix}`)
    // 켜면 메뉴가 닫히고 '웹 ×'와 안내가 남는다. 빠른 질문은 노트에서만 찾는다고 누르기 전에 알린다
    await toggle(panel).click()
    await expect(menu(panel)).toHaveCount(0)
    await expect(chip(panel)).toBeVisible()
    await expect(panel.getByText(ON_NOTE)).toBeVisible()
    await expect(panel.getByText('빠른 질문은 노트에서만 찾아요. 웹에서도 찾으려면 아래 칸에 직접 써 주세요.')).toBeVisible()
    await expect(input(panel)).toBeFocused()
    await shot(page, testInfo, `F6-24p${suffix}`)

    await mock(page, 'answered', 900)
    await ask(panel)
    await expect(panel.getByText('진행 중 · 정해 둔 문서 사이트에서 검색하고 있어요')).toBeVisible()
    await expect(panel.getByText('지금 단계: 웹에서 자료 찾기')).toBeAttached()
    await expect(panel.getByText('Request routing overview')).toHaveCount(0)
    await shot(page, testInfo, `F6-24d${suffix}`)
    // 결과 3개는 한 번에 나온다
    await expect(panel.getByText('완료 · 자료 3개를 찾았어요')).toBeVisible()
    await expect(panel.locator('li li')).toHaveCount(3)
    await expect(panel.getByText('웹 자료 3개를 찾았어요. 지금 단계: 설명 정리하기')).toBeAttached()
    await shot(page, testInfo, `F6-24b${suffix}`)

    // AC-3: 노트와 웹을 이름으로 나눈다
    const answer = panel.getByRole('group', { name: 'AI 생성 노트 1개 · 웹 2개' })
    await expect(answer).toBeVisible({ timeout: 10_000 })
    await expect(panel.getByText('노트 · 우리 학습 노트')).toBeVisible()
    await expect(panel.getByText(/^웹 · 외부 문서 · \d{4}-\d{2}-\d{2}에 검색 · 찾은 3개 중 2개를 답에 썼어요$/)).toBeVisible()
    const link = panel.getByRole('link', { name: '웹 [2] Edit attributes for your example load balancer' })
    await expect(link).toHaveAttribute('href', 'https://docs.example.com/load-balancer/attributes')
    await expect(link).toHaveAttribute('target', '_blank')
    await expect(link).toHaveAttribute('rel', 'noopener noreferrer')
    await expect(panel.getByText('발췌: By default, the synthetic idle timeout is 60 seconds.')).toBeVisible()
    // 패널이 옆으로 넘치지 않는다
    expect(await panel.evaluate((node) => [node, ...node.querySelectorAll('*')].filter((el) => el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).overflowX === 'auto').length)).toBe(0)
    await answer.evaluate((node) => node.scrollIntoView({ block: 'start' }))
    await shot(page, testInfo, `F6-24c${suffix}`)
    await link.scrollIntoViewIfNeeded()
    await shot(page, testInfo, `F6-24c2${suffix}`)
  })
}

test('AC-1 새 대화는 꺼진 채 시작하고, 켜면 그 대화에 남고, ×로 끈다. 질문마다 web_search를 보낸다', async ({ page }) => {
  await login(page)
  const panel = await openPanel(page)
  await ask(panel)
  await expect(panel.getByText('합성 답변 첫 절입니다')).toBeVisible()
  await turnOn(panel)
  await ask(panel, '둘째 질문')
  await expect(panel.getByRole('group', { name: 'AI 생성 노트 1개 · 웹 2개' })).toBeVisible()
  // 이 대화에서는 켜진 채로 남고, 패널을 닫았다 열어도 그대로다
  await expect(chip(panel)).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(panel).toBeHidden()
  await openPanel(page)
  await expect(chip(panel)).toBeVisible()
  await chip(panel).click()
  await expect(chip(panel)).toHaveCount(0)
  await expect(panel.getByText(ON_NOTE)).toHaveCount(0)
  await expect(plus(panel)).toBeFocused()
  await ask(panel, '셋째 질문')
  await expect.poll(() => sentWeb(page)).toEqual([false, true, false])
  await expect(panel.getByRole('button', { name: '중단', exact: true })).toHaveCount(0)
  await turnOn(panel)
  await panel.getByRole('button', { name: '새 대화', exact: true }).click()
  await expect(plus(panel)).toBeVisible()
  await expect(chip(panel)).toHaveCount(0)
  // 모델이나 답변 강도를 고르는 메뉴는 없다
  await plus(panel).click()
  await expect(menu(panel).getByRole('switch')).toHaveCount(1)
  await expect(menu(panel).getByRole('button')).toHaveCount(0)
})

test('AC-3 웹 번호는 참고 자료로 옮기고 E32를 부르지 않는다. 노트 번호만 출처를 연다', async ({ page }) => {
  await login(page)
  const panel = await openPanel(page)
  await turnOn(panel)
  await ask(panel)
  const answer = panel.getByRole('group', { name: 'AI 생성 노트 1개 · 웹 2개' })
  const url = page.url()
  await answer.getByRole('link', { name: '웹 [3] 참고 자료로 이동' }).click()
  await expect(panel.getByRole('listitem').filter({ hasText: 'Troubleshoot your example load balancers' })).toBeFocused()
  expect(page.url()).toBe(url)
  expect((await requests(page)).filter((r) => r.path.includes('/sources/'))).toEqual([])
  await expect(panel.getByText('CS 노트')).toHaveCount(0)
  await answer.getByRole('button', { name: '노트 [1] 출처 보기' }).click()
  await expect.poll(async () => (await requests(page)).filter((r) => r.path.includes('/sources/')).map((r) => r.path.split('/').at(-1))).toEqual(['1'])
})

test('AC-3 웹 제목과 발췌는 글자 그대로 보이고, https가 아닌 주소는 링크가 아니며, 발췌가 없으면 제목과 링크만 보인다', async ({ page }) => {
  await login(page, PC, {
    status: 'available',
    sources: [
      { title: '<img src=x onerror=alert(1)> **굵게** [링크](https://evil.example.com)', excerpt: '<b>발췌</b> # 제목', url: 'https://docs.example.com/a', site: 'docs.example.com' },
      { title: 'Script link', excerpt: 'x', url: 'javascript:alert(1)', site: 'bad.example.com' },
    ],
  })
  const outside: string[] = []
  page.on('request', (request) => { if (!request.url().startsWith('http://127.0.0.1') && !request.url().startsWith('data:')) outside.push(request.url()) })
  const panel = await openPanel(page)
  await turnOn(panel)
  await ask(panel)
  await expect(panel.getByRole('link', { name: '웹 [2] <img src=x onerror=alert(1)> **굵게** [링크](https://evil.example.com)' })).toBeVisible()
  await expect(panel.getByText('발췌: <b>발췌</b> # 제목')).toBeVisible()
  await expect(panel.locator('img, b, strong')).toHaveCount(0)
  await expect(panel.getByText('웹 [3] Script link')).toBeVisible()
  await expect(panel.getByRole('link', { name: /Script link/ })).toHaveCount(0)
  // 30일이 지난 출처
  await web(page, { excerpt: false })
  await ask(panel, '둘째 질문')
  await expect(panel.getByText('둘째 질문')).toBeVisible()
  await expect(panel.getByRole('group', { name: 'AI 생성 노트 1개 · 웹 2개' })).toHaveCount(1)
  await expect(panel.getByText(/^발췌: /)).toHaveCount(0)
  // 사이트 아이콘 등 외부 요청이 없다
  expect(outside).toEqual([])
})

const NOTICES: [string, { web?: Record<string, unknown>; scenario?: string; question?: string }, string, string][] = [
  ['웹에서만 찾음', { scenario: 'no_evidence' }, '노트에는 관련 자료가 없어 웹에서 찾은 내용으로 답했어요.', '외부 문서를 바탕으로 한 답이에요.'],
  ['웹에 자료 없음', { web: { outcome: 'not_found' } }, '웹에서는 관련 자료를 찾지 못해 노트로만 답했어요.', '질문을 더 구체적으로 쓰면 찾을 수도 있어요. 이번 검색도 횟수에 들어가요. 오늘 9번 남았어요.'],
  ['웹 검색 문제', { web: { outcome: 'failed' } }, '웹 검색에 문제가 생겨 노트로만 답했어요.', '잠시 뒤에 다시 물어봐 주세요. 이번 검색도 횟수에 들어가요. 오늘 9번 남았어요.'],
  ['둘 다 없음', { web: { outcome: 'not_found' }, scenario: 'no_evidence' }, '노트와 웹에서 참고할 자료를 찾지 못했어요.', '그래서 이 질문에는 설명을 확정해 드릴 수 없어요. 질문을 바꿔 다시 물어봐 주세요. 이번 검색도 횟수에 들어가요. 오늘 9번 남았어요.'],
  ['노트에 없고 웹은 문제', { web: { outcome: 'failed' }, scenario: 'no_evidence' }, '노트에는 관련 자료가 없고, 웹 검색에는 문제가 생겼어요.', '그래서 지금은 답할 수 없어요. 잠시 뒤에 같은 질문을 다시 해 주세요. 이번 검색도 횟수에 들어가요. 오늘 9번 남았어요.'],
  ['200자 넘음', { question: '가'.repeat(201) }, '질문이 길어 웹에서는 찾지 않고 노트로만 답했어요.', '질문을 200자 안으로 줄이면 웹에서도 찾아요. 이번 질문은 웹 검색 횟수에 들어가지 않아요.'],
]
for (const [name, set, title, help] of NOTICES) {
  test(`AC-4 ${name}: 까닭에 맞는 안내를 보인다`, async ({ page }, testInfo) => {
    await login(page, MOBILE)
    const panel = await openPanel(page)
    await turnOn(panel)
    if (set.web) await web(page, set.web)
    if (set.scenario) await mock(page, set.scenario)
    await ask(panel, set.question)
    const notice = panel.getByRole('status').filter({ hasText: title })
    await expect(notice).toBeVisible()
    await expect(notice.getByText(help, { exact: true })).toBeVisible()
    await shot(page, testInfo, `F6-24e-${name.replaceAll(' ', '_')}`)
  })
}

test('AC-4 200자는 유니코드 코드 포인트로 센다(이모지 200자는 웹에서 찾는다)', async ({ page }) => {
  await login(page)
  const panel = await openPanel(page)
  await turnOn(panel)
  await ask(panel, '\u{1F600}'.repeat(200))
  await expect(panel.getByRole('group', { name: 'AI 생성 노트 1개 · 웹 2개' })).toBeVisible()
})

test('AC-4 빠른 질문은 노트에서만 찾고, 답에 웹 실패 안내를 붙이지 않는다', async ({ page }) => {
  await login(page)
  const panel = await openPanel(page)
  await turnOn(panel)
  await panel.getByRole('button', { name: '자세히 설명' }).click()
  await expect(panel.getByRole('group', { name: 'AI 생성 노트 2개' })).toBeVisible()
  await expect(panel.getByText('웹에서 자료 찾기')).toHaveCount(0)
  await expect(panel.getByText(/노트로만 답했어요/)).toHaveCount(0)
  expect(await sentWeb(page)).toEqual([true])
})

test('AC-4 오늘 마지막 1번을 쓰면 웹이 꺼지고 까닭이 남는다. 노트 질문은 계속한다', async ({ page }, testInfo) => {
  await login(page, PC, { status: 'available', remaining: 1 })
  const panel = await openPanel(page)
  await plus(panel).click()
  await expect(menu(panel).getByText(`${NOTICE} 오늘 1번 남았어요.`)).toBeVisible()
  await toggle(panel).click()
  await ask(panel)
  const stopped = panel.getByRole('status').filter({ hasText: '오늘 웹 검색을 다 썼어요. 이제 노트에서만 찾아요.' })
  await expect(stopped).toBeVisible()
  await expect(chip(panel)).toHaveCount(0)
  await plus(panel).click()
  await expect(toggle(panel)).toHaveAttribute('aria-disabled', 'true')
  await expect(menu(panel).getByText('오늘 쓸 수 있는 웹 검색 10번을 다 썼어요. 노트 질문은 계속할 수 있어요.')).toBeVisible()
  await shot(page, testInfo, 'F6-24e-daily-menu')
  await toggle(panel).click({ force: true })
  await expect(toggle(panel)).toHaveAttribute('aria-checked', 'false')
  await ask(panel, '둘째 질문')
  await expect(panel.getByText('합성 답변 첫 절입니다')).toBeVisible()
  expect(await sentWeb(page)).toEqual([true, false])
})

test('AC-4 켜 둔 사이 이번 달 한도에 닿으면 답 앞과 입력 칸 아래에 알린다', async ({ page }) => {
  await login(page)
  const panel = await openPanel(page)
  await turnOn(panel)
  await web(page, { status: 'monthly_limit' })
  await ask(panel)
  await expect(panel.getByText('이번 달 웹 검색 한도에 닿아 노트로만 답했어요.')).toBeVisible()
  await expect(panel.getByText('이번 달에는 웹 검색을 더 쓸 수 없어요. 이제 노트에서만 찾아요.')).toBeVisible()
  await plus(panel).click()
  await expect(menu(panel).getByText('이번 달에는 웹 검색을 더 쓸 수 없어요. 노트 질문은 계속할 수 있어요.')).toBeVisible()
})

for (const status of ['unavailable', 'missing', 'error']) {
  test(`AC-5 E34가 ${status}이면 + 버튼이 없고 패널은 지금까지와 같다`, async ({ page }) => {
    await login(page, PC, { status })
    const panel = await openPanel(page)
    await expect.poll(() => page.evaluate(async () => (await import(/* @vite-ignore */ '/src/api/mocks/agent.ts')).agentMockWebStatusReads())).toBeGreaterThan(0)
    await ask(panel)
    await expect(panel.getByRole('group', { name: 'AI 생성', exact: true })).toBeVisible()
    await expect(panel.getByRole('button', { name: '[1] 노트 · 예시 노트 · 요청이 서버까지 가는 길 · 요청 흐름' })).toBeVisible()
    await expect(plus(panel)).toHaveCount(0)
    await expect(input(panel)).toHaveAttribute('rows', '2')
    expect(await sentWeb(page)).toEqual(['none'])
  })
}

test('AC-6 키보드: 메뉴는 스위치로 포커스를 옮기고, Esc는 메뉴만 닫고, Space로 켜고 끈다', async ({ page }) => {
  await login(page)
  const panel = await openPanel(page)
  await plus(panel).focus()
  await page.keyboard.press('Enter')
  await expect(toggle(panel)).toBeFocused()
  await expect(plus(panel)).toHaveAttribute('aria-expanded', 'true')
  await page.keyboard.press('Escape')
  await expect(menu(panel)).toHaveCount(0)
  await expect(panel).toBeVisible()
  await expect(plus(panel)).toBeFocused()
  await page.keyboard.press('Enter')
  await page.keyboard.press('Space')
  await expect(input(panel)).toBeFocused()
  await expect(input(panel)).toHaveAccessibleDescription(ON_NOTE)
  // 켠 뒤 메뉴에서 다시 끌 수 있다
  await plus(panel).focus()
  await page.keyboard.press('Enter')
  await expect(toggle(panel)).toHaveAttribute('aria-checked', 'true')
  await page.keyboard.press('Space')
  await expect(toggle(panel)).toHaveAttribute('aria-checked', 'false')
  // 바깥을 누르면 닫힌다
  await input(panel).click()
  await expect(menu(panel)).toHaveCount(0)
  await expect(chip(panel)).toHaveCount(0)
})

test('끊긴 뒤 E30으로 이어 보면 찾은 자료 목록 없이 이어지고, 개수를 지어내지 않는다', async ({ page }) => {
  await login(page)
  const panel = await openPanel(page)
  await turnOn(panel)
  await mock(page, 'disconnect', 100)
  await ask(panel)
  await expect(panel.getByRole('group', { name: 'AI 생성 노트 1개 · 웹 2개' })).toBeVisible({ timeout: 10_000 })
  await expect(panel.getByText(/^웹 · 외부 문서 · \d{4}-\d{2}-\d{2}에 검색$/)).toBeVisible()
  await expect(panel.getByText(/찾은 3개 중/)).toHaveCount(0)
})

test('실패한 뒤 웹을 끄고 다시 시도하면 web_search를 끈 값으로 보낸다', async ({ page }) => {
  await login(page)
  const panel = await openPanel(page)
  await turnOn(panel)
  await mock(page, 'error')
  await ask(panel)
  const again = panel.getByRole('button', { name: '다시 시도' })
  await expect(again).toBeVisible()
  await chip(panel).click()
  await mock(page, 'answered')
  await again.click()
  await expect(panel.getByText('합성 답변 첫 절입니다')).toBeVisible()
  expect(await sentWeb(page)).toEqual([true, false])
})

// --- 코드 리뷰에서 더한 시험(2026-12-30) ---

// 'AI 생성' 상자는 답을 만드는 중에도 보인다. 개수까지 있는 이름은 끝난 답에만 붙는다.
const answer = (panel: Locator) => panel.getByRole('group', { name: /^AI 생성 노트 \d/ }).last()

test('AC-47 추천 질문은 켜 둔 웹으로도 찾고, AC-39 새 대화로 질문은 웹을 끄고 보낸다', async ({ page }) => {
  await login(page)
  const panel = await openPanel(page)
  await turnOn(panel)
  await ask(panel)
  await panel.getByRole('button', { name: '합성 추천 질문 하나' }).click()
  await expect.poll(() => sentWeb(page)).toEqual([true, true])
  await expect(panel.getByRole('button', { name: '합성 추천 질문 하나' })).toBeVisible({ timeout: 10_000 })
  await mock(page, 'topic_check')
  await ask(panel, '운영체제의 교착 상태는 뭐야?')
  await expect(panel.getByRole('button', { name: '새 대화로 질문' })).toBeVisible({ timeout: 10_000 })
  await mock(page, 'answered')
  await panel.getByRole('button', { name: '새 대화로 질문' }).click()
  await expect.poll(() => sentWeb(page)).toEqual([true, true, true, false])
  await expect(chip(panel)).toHaveCount(0)
})

test('의미 확인에 답할 때도 켜 둔 웹 값을 보낸다', async ({ page }) => {
  await login(page)
  const panel = await openPanel(page)
  await turnOn(panel)
  await mock(page, 'clarify')
  await ask(panel)
  const option = panel.getByRole('button', { name: '합성 뜻 하나' })
  await expect(option).toBeVisible({ timeout: 10_000 })
  await mock(page, 'answered')
  await option.click()
  await expect.poll(() => sentWeb(page)).toEqual([true, true])
})

for (const on of [true, false]) {
  test(`같은 질문 다시 하기는 지금 스위치 값(${on ? '켬' : '끔'})으로 보낸다`, async ({ page }) => {
    await login(page)
    const panel = await openPanel(page)
    await turnOn(panel)
    await ask(panel)
    await expect(answer(panel)).toBeVisible({ timeout: 10_000 })
    await page.evaluate(async () => {
      const m = await import(/* @vite-ignore */ '/src/api/mocks/agent.ts')
      m.revokeAgentMockSources()
    })
    await panel.getByRole('button', { name: /^노트 \[1\]/ }).first().click()
    const again = panel.getByRole('button', { name: '같은 질문 다시 하기' })
    await expect(again).toBeVisible({ timeout: 10_000 })
    if (!on) await chip(panel).click()
    await again.click()
    await expect.poll(() => sentWeb(page)).toEqual([true, on])
  })
}

for (const status of ['unavailable', 'missing'] as const) {
  test(`켜 둔 사이 E34가 ${status}이 되면 웹을 끄고, 돌아와도 저절로 켜지지 않는다`, async ({ page }) => {
    await login(page)
    const panel = await openPanel(page)
    await turnOn(panel)
    await web(page, { status })
    await ask(panel)
    await expect(answer(panel)).toBeVisible({ timeout: 10_000 })
    await expect(plus(panel)).toHaveCount(0)
    await web(page, { status: 'available' })
    await panel.getByRole('button', { name: '닫기', exact: true }).click()
    await openPanel(page)
    await expect(plus(panel)).toBeVisible()
    await expect(chip(panel)).toHaveCount(0)
    await expect(menu(panel)).toHaveCount(0)
  })
}

test('메뉴를 연 사이 기능이 사라지면 포커스를 입력 칸에 두고, 돌아와도 메뉴가 저절로 열리지 않는다', async ({ page }) => {
  await login(page)
  const panel = await openPanel(page)
  await expect(plus(panel)).toBeVisible()
  await web(page, { status: 'unavailable' })
  await plus(panel).click()
  await expect(plus(panel)).toHaveCount(0)
  await expect(input(panel)).toBeFocused()
  await web(page, { status: 'available' })
  await panel.getByRole('button', { name: '닫기', exact: true }).click()
  await openPanel(page)
  await expect(plus(panel)).toBeVisible()
  await expect(menu(panel)).toHaveCount(0)
})

test('다시 넣기 확인 카드 위에 + 메뉴를 열면 Esc는 메뉴부터 닫는다', async ({ page }) => {
  await login(page)
  const panel = await openPanel(page)
  await mock(page, 'answered', 2000)
  await ask(panel)
  await panel.getByRole('button', { name: '중단', exact: true }).click()
  const reinsert = panel.getByRole('button', { name: '중단한 질문 다시 넣기' })
  await expect(reinsert).toBeVisible({ timeout: 10_000 })
  await input(panel).fill('쓰던 글')
  await reinsert.click()
  const cancel = panel.getByRole('button', { name: '취소', exact: true })
  await expect(cancel).toBeVisible()
  const reads = () => page.evaluate(async () => {
    const m = await import(/* @vite-ignore */ '/src/api/mocks/agent.ts')
    return m.agentMockWebStatusReads()
  })
  const before = await reads()
  await plus(panel).click()
  await expect(toggle(panel)).toBeFocused()
  await expect.poll(reads).toBeGreaterThan(before)
  await page.keyboard.press('Escape')
  await expect(menu(panel)).toHaveCount(0)
  await expect(cancel).toBeVisible()
  await expect(plus(panel)).toBeFocused()
})

test('인용 버튼의 누르는 영역은 글줄(26px)을 넘지 않는다', async ({ page }) => {
  await login(page)
  const panel = await openPanel(page)
  await turnOn(panel)
  await ask(panel)
  const pill = answer(panel).getByRole('button', { name: /^노트 \[1\]/ }).first()
  await expect(pill).toBeVisible({ timeout: 10_000 })
  expect(await pill.evaluate((el) => parseFloat(getComputedStyle(el, '::after').height))).toBeLessThanOrEqual(26)
})

test('영어로 확인된 글만 영어로 본다', async ({ page }) => {
  await page.goto('/login')
  const result = await page.evaluate(async (titles) => {
    const m = await import(/* @vite-ignore */ '/src/agent/webSource.ts')
    return titles.map((title: string) => m.looksEnglish(title))
  }, ['Edit attributes for your load balancer', 'A delay of 5 μs is added to the request', 'Configurer un groupe de cibles', 'Panoramica del bilanciamento del carico', 'Einrichten eines Load Balancers', '로드 밸런서 for the web', ''])
  expect(result).toEqual([true, true, false, false, false, false, false])
})
