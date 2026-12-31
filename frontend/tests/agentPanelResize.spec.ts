import { expect, test } from '@playwright/test'
import type { Locator, Page, TestInfo } from '@playwright/test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { goInApp } from './inApp.ts'

// MEG-285 CS Agent PC 패널 폭 조절(캔버스 F6-21a~e, 2026-11-25 승인).
// 기본 480px, 최소 400px, 최대 720px(노트 영역 480px 이상 유지). 끌기·키보드·두 번 누르기, 폭은 기억하지 않는다.
// 가짜 API(src/api/mocks/agent.ts)를 쓰고 모델은 부르지 않는다. 도우미는 agentViewModes.spec.ts와 같다(파일이 겹치지 않게 따로 둔다).

const PC = { width: 1280, height: 800 }
const MOBILE = { width: 390, height: 844 }
const SELECTED = 'UnknownWord 는 사전에 없습니다.'

/* eslint-disable @typescript-eslint/no-explicit-any */
async function mock(page: Page, scenario: string, stepMs?: number) {
  await page.evaluate(async ({ scenario, stepMs }) => {
    const m = await import(/* @vite-ignore */ '/src/api/mocks/agent.ts')
    m.setAgentMockScenario(scenario, stepMs === undefined ? {} : { stepMs })
  }, { scenario, stepMs })
}

async function selectText(page: Page, needle: string) {
  await page.evaluate((text) => {
    const root = document.querySelector('[data-note-body]')!
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const at = node.textContent?.indexOf(text) ?? -1
      if (at < 0) continue
      const range = document.createRange()
      range.setStart(node, at)
      range.setEnd(node, at + text.length)
      const selection = document.getSelection()!
      selection.removeAllRanges()
      selection.addRange(range)
      return
    }
    throw new Error(`글자를 찾지 못했어요: ${text}`)
  }, needle)
}

async function login(page: Page, viewport = PC, path = '/notes/11') {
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
  await goInApp(page, path)
  await expect(page.getByRole('heading', { level: 1, name: 'Example Note' })).toBeVisible()
}

async function openPanel(page: Page): Promise<Locator> {
  await selectText(page, SELECTED)
  await page.getByRole('button', { name: 'AI에게 질문', exact: true }).click()
  const panel = page.getByRole('dialog', { name: 'AI에게 질문' })
  await expect(panel).toBeVisible()
  return panel
}

const handle = (page: Page) => page.getByRole('separator', { name: 'AI에게 질문 패널 폭' })
const input = (panel: Locator) => panel.getByRole('textbox')
const widthOf = (locator: Locator) => locator.evaluate((element) => Math.round(element.getBoundingClientRect().width))
// 노트 본문의 자리가 배치 규칙(MEG-398)과 몇 px 다른지 잰다. right는 오른쪽에 비워야 할 폭이다. 사이드바가 접히는 0.2초 동안 바뀌므로 poll로 잰다.
const noteOff = (page: Page, right: number) => page.locator('main').first().evaluate((element, right) => {
  const client = document.documentElement.clientWidth
  const open = window.matchMedia('(min-width: 1360px)').matches && localStorage.getItem('note-list.sidebar') !== 'closed'
  const left = Math.max((open ? 248 : 0) + 40, (client - right - 640) / 2)
  const rect = element.getBoundingClientRect()
  return Math.max(Math.abs(rect.x - left), Math.abs(rect.width - Math.min(640, client - left - right - 40)))
}, right)

// 손잡이를 dx만큼 끈다(음수면 왼쪽 = 넓힘). 손잡이 안쪽 가운데를 잡는다.
async function drag(page: Page, dx: number) {
  const box = (await handle(page).boundingBox())!
  const x = box.x + box.width / 2
  const y = box.y + box.height / 2
  await page.mouse.move(x, y)
  await page.mouse.down()
  await page.mouse.move(x + dx / 2, y, { steps: 4 })
  await page.mouse.move(x + dx, y, { steps: 4 })
  await page.mouse.up()
}

async function expectWidth(page: Page, panel: Locator, width: number) {
  await expect(handle(page)).toHaveAttribute('aria-valuenow', String(width))
  await expect(handle(page)).toHaveAttribute('aria-valuetext', `${width}픽셀`)
  expect(await widthOf(panel)).toBe(width)
  // 노트 본문은 패널 폭만큼 비운다(가리지 않음, F6-21b). 사전 용어가 있는 노트는 1200px 이상에서 480px보다 좁혀도 480px를 비워 둔다(MEG-372).
  const reserved = await page.evaluate(() => window.matchMedia('(min-width: 1200px)').matches)
  await expect.poll(() => noteOff(page, reserved ? Math.max(480, width) : width)).toBeLessThanOrEqual(1)
}

async function shot(page: Page, testInfo: TestInfo, name: string) {
  const path = join(testInfo.outputDir, `${name}.png`)
  await page.screenshot({ path })
  await testInfo.attach(name, { path, contentType: 'image/png' })
  writeFileSync(join(testInfo.outputDir, `${name}.txt`), name)
}

test('AC-2 왼쪽 경계를 끌면 폭이 바뀌고 400~720px 밖으로는 바뀌지 않으며, 두 번 누르면 480px로 돌아간다', async ({ page }, testInfo) => {
  await login(page)
  const panel = await openPanel(page)
  await expectWidth(page, panel, 480)
  await expect(handle(page)).toHaveAttribute('aria-valuemin', '400')
  await expect(handle(page)).toHaveAttribute('aria-valuemax', '720')
  await shot(page, testInfo, 'F6-21a 기본 480')

  await drag(page, -120)
  await expectWidth(page, panel, 600)
  await drag(page, -400)
  await expectWidth(page, panel, 720)
  await shot(page, testInfo, 'F6-21b 최대 720')
  await drag(page, 600)
  await expectWidth(page, panel, 400)
  await shot(page, testInfo, 'F6-21c 최소 400')

  await handle(page).dblclick()
  await expectWidth(page, panel, 480)
})

test('AC-3 키보드만으로 손잡이에 초점을 두고 폭을 바꾼다(←가 넓힘)', async ({ page }, testInfo) => {
  await login(page)
  const panel = await openPanel(page)
  await handle(page).focus()
  await expect(handle(page)).toBeFocused()
  await page.keyboard.press('ArrowLeft')
  await expectWidth(page, panel, 496)
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('ArrowRight')
  await expectWidth(page, panel, 464)
  await page.keyboard.press('End')
  await expectWidth(page, panel, 720)
  await page.keyboard.press('Home')
  await expectWidth(page, panel, 400)
  await page.keyboard.press('ArrowLeft')
  await shot(page, testInfo, 'F6-21d 키보드 초점')
  // 방향키는 패널 안 다른 동작(Esc 닫기 등)을 건드리지 않는다
  await expect(panel).toBeVisible()
})

test('AC-4 답변을 받는 중에 폭을 바꿔도 초안·진행 중인 답변이 남고 노트 글자가 선택되지 않는다', async ({ page }) => {
  await login(page)
  const panel = await openPanel(page)
  await mock(page, 'answered', 800)
  await panel.getByRole('button', { name: '자세히 설명' }).click()
  await input(panel).fill('끄는 동안 남아야 할 초안')
  await expect(panel.getByRole('button', { name: '중단', exact: true })).toBeVisible()
  await page.evaluate(() => document.getSelection()?.removeAllRanges())

  await drag(page, -160)
  await expectWidth(page, panel, 640)
  expect(await page.evaluate(() => document.getSelection()?.toString() ?? '')).toBe('')
  await expect(input(panel)).toHaveValue('끄는 동안 남아야 할 초안')
  await expect(panel.getByRole('button', { name: '중단', exact: true })).toBeVisible()
  await expect(panel.getByText('합성 답변 첫 절입니다')).toBeVisible({ timeout: 10_000 })
  await expect(input(panel)).toHaveValue('끄는 동안 남아야 할 초안')
  // 끈 뒤에는 문서의 선택 막기가 풀린다
  expect(await page.evaluate(() => document.documentElement.style.userSelect)).toBe('')
})

test('AC-5 떠 있는 창·전체 화면·모바일은 폭이 그대로이고 손잡이가 없다, 닫았다 열면 480px', async ({ page }) => {
  await login(page)
  let panel = await openPanel(page)
  await drag(page, -160)
  await expectWidth(page, panel, 640)

  await panel.getByRole('button', { name: '창으로 보기' }).click()
  await expect(handle(page)).toHaveCount(0)
  expect(await widthOf(panel)).toBe(420)
  await panel.getByRole('button', { name: '전체 화면' }).click()
  await expect(handle(page)).toHaveCount(0)
  await panel.getByRole('button', { name: '패널로 보기' }).click()
  // 같은 대화 안에서 보기를 바꿔 돌아오면 바꾼 폭이 남는다
  await expectWidth(page, panel, 640)

  // 닫았다 열면 기본 폭(기억하지 않음, 사람 결정)
  await panel.getByRole('button', { name: '닫기' }).click()
  await expect(panel).toBeHidden()
  await expect(readSidebar(page)).toBeVisible() // 1360px보다 좁아 접혔던 사이드바가 돌아온다(MEG-398)
  panel = await openPanel(page)
  await expectWidth(page, panel, 480)

  // 모바일 전체 화면에는 손잡이가 없다
  await page.setViewportSize(MOBILE)
  await expect(handle(page)).toHaveCount(0)
})

test('좁은 화면(1024px)에서는 최대가 줄고, 창을 줄이면 지금 폭이 최대로 맞춰진다(F6-21e)', async ({ page }, testInfo) => {
  await login(page)
  const panel = await openPanel(page)
  await handle(page).focus()
  await page.keyboard.press('End')
  await expectWidth(page, panel, 720)

  await page.setViewportSize({ width: 1024, height: 800 })
  // 노트 영역 480px를 남긴 최대(스크롤 막대를 뺀 화면 폭 기준)
  const max = await page.evaluate(() => Math.max(400, Math.min(720, document.documentElement.clientWidth - 480)))
  expect(max).toBeLessThanOrEqual(544)
  await expectWidth(page, panel, max)
  await expect(handle(page)).toHaveAttribute('aria-valuemax', String(max))
  await shot(page, testInfo, 'F6-21e 1024 최대')
})

const termHint = (page: Page) => page.getByText('밑줄 친 용어를 누르면 여기에 설명이 나와요.', { exact: true })

test('MEG-372 AI 패널·떠 있는 창·전체 화면에서는 용어 안내를 숨기고, 닫으면 다시 보인다', async ({ page }) => {
  await login(page, { width: 1400, height: 1000 })
  await expect(termHint(page)).toBeVisible()
  const panel = await openPanel(page)
  await expect(termHint(page)).toHaveCount(0)
  await panel.getByRole('button', { name: '창으로 보기' }).click()
  await expect(termHint(page)).toHaveCount(0)
  await panel.getByRole('button', { name: '전체 화면' }).click()
  await expect(termHint(page)).toHaveCount(0)
  await panel.getByRole('button', { name: '패널로 보기' }).click()
  await panel.getByRole('button', { name: '닫기' }).click()
  await expect(panel).toBeHidden()
  await expect(termHint(page)).toBeVisible()
})

test('MEG-372 출처 문서는 노트 본문과 같은 폭·자리에 보인다(1440px)', async ({ page }) => {
  await login(page, { width: 1440, height: 900 })
  const panel = await openPanel(page)
  await mock(page, 'answered', 20)
  await panel.getByRole('button', { name: '자세히 설명' }).click()
  const note = (await page.locator('article').first().boundingBox())!
  await panel.getByRole('button', { name: '출처 1 보기: 예시 노트 · 요청이 서버까지 가는 길' }).first().click({ timeout: 10_000 })
  const source = page.getByRole('article', { name: '출처 1' })
  await expect(source).toBeVisible()
  const rect = (await source.boundingBox())!
  // 사이드바를 펼친 1440px에서는 632px, 접으면 640px다(MEG-393). 스크롤 막대가 있으면 그만큼 준다.
  const client = await page.evaluate(() => document.documentElement.clientWidth)
  expect(Math.round(note.width)).toBeLessThanOrEqual(632)
  expect(Math.round(rect.width)).toBe(client - 288 - 480 - 40)
  expect(Math.abs(rect.x - note.x)).toBeLessThanOrEqual(8) // 스크롤 막대가 생기면 절반만큼 옮겨진다
  await page.getByRole('button', { name: '사이드바', exact: true }).click()
  await expect.poll(async () => Math.round((await source.boundingBox())!.width)).toBe(640)
})

// MEG-393 노트 읽기 왼쪽 사이드바와 함께 쓸 때. 사이드바만의 동작은 noteReadSidebar.spec.ts가 본다.
const readSidebar = (page: Page) => page.getByRole('complementary', { name: '사이드바' })
const readToggle = (page: Page) => page.getByRole('button', { name: '사이드바', exact: true })
const clientWidth = (page: Page) => page.evaluate(() => document.documentElement.clientWidth)

test('MEG-393 사이드바를 펼치면 패널 최대 폭이 248px 줄고, 펴거나 창이 1360px를 넘을 때도 최대로 맞춘다', async ({ page }) => {
  await login(page, { width: 1440, height: 900 })
  const panel = await openPanel(page)
  await handle(page).focus()
  await page.keyboard.press('End')
  const max = (await clientWidth(page)) - 248 - 480
  await expect(handle(page)).toHaveAttribute('aria-valuemax', String(max))
  await expectWidth(page, panel, max)
  const article = (await page.locator('article').first().boundingBox())!
  expect(Math.round(article.x)).toBe(288)
  expect(article.x + article.width).toBeLessThanOrEqual((await panel.boundingBox())!.x)
  await drag(page, -200)
  await expectWidth(page, panel, max)

  await readToggle(page).click()
  await handle(page).focus()
  await page.keyboard.press('End')
  await expectWidth(page, panel, 720)
  await readToggle(page).click()
  await expectWidth(page, panel, max)

  // 창을 1360px 아래로 줄여 사이드바가 잠시 접힐 때(MEG-398), 그 폭까지 빼서 패널을 더 좁히지 않는다
  await page.setViewportSize({ width: 1300, height: 900 })
  await expect(readSidebar(page)).toHaveCount(0)
  await expectWidth(page, panel, max)
  await page.setViewportSize({ width: 1359, height: 900 })
  await handle(page).focus()
  await page.keyboard.press('End')
  await expectWidth(page, panel, 720)
  await page.setViewportSize({ width: 1360, height: 900 })
  await expect(readSidebar(page)).toBeVisible()
  await expectWidth(page, panel, (await clientWidth(page)) - 248 - 480)
})

test('MEG-393 떠 있는 창은 본문을 가리지 않고, 전체 화면은 사이드바를 덮으며 헤더가 밀리지 않는다', async ({ page }) => {
  await login(page, { width: 1440, height: 900 })
  const back = page.getByRole('link', { name: '목록', exact: true })
  await page.evaluate(() => document.fonts.ready) // 글꼴이 늦게 바뀌면 헤더 글자 폭이 달라진다
  const before = await back.boundingBox()
  const panel = await openPanel(page)
  await panel.getByRole('button', { name: '창으로 보기' }).click()
  const article = (await page.locator('article').first().boundingBox())!
  expect(article.x).toBeGreaterThanOrEqual(248)
  expect(article.x + article.width).toBeLessThanOrEqual((await panel.boundingBox())!.x)
  await panel.getByRole('button', { name: '전체 화면' }).click()
  expect((await panel.boundingBox())!.x).toBe(0)
  await expect(page.locator('aside[aria-label="사이드바"]')).toHaveAttribute('inert', '')
  await expect(readToggle(page)).toHaveCount(0) // 자리만 남기고 숨긴다
  expect(await back.boundingBox()).toEqual(before)
  await panel.getByRole('button', { name: '패널로 보기' }).click()
  await expect(readToggle(page)).toBeVisible()
  await expect(readSidebar(page)).toBeVisible()
})

test('MEG-393 패널을 연 채 즐겨찾기 용어를 누르면 패널을 닫고 설명을 열며, 다시 열면 쓰던 질문이 남아 있다', async ({ page }) => {
  await login(page, { width: 1440, height: 900 })
  // 가짜 API의 즐겨찾기는 비어 있어, 노트 용어 하나를 먼저 저장한다
  await page.locator('[data-note-body] a[data-term-id]').first().click()
  await page.getByRole('dialog', { name: 'ExampleTerm' }).getByRole('button', { name: '즐겨찾기', exact: true }).click()
  await expect(page.getByRole('dialog', { name: 'ExampleTerm' }).getByRole('button', { name: '즐겨찾기함' })).toBeVisible()
  await page.keyboard.press('Escape')
  const panel = await openPanel(page)
  await input(panel).fill('쓰던 질문')
  const favorites = readSidebar(page).getByRole('button', { name: '즐겨찾기', exact: true })
  await favorites.click()
  const row = page.locator('[data-favorite-term]').first()
  const label = (await row.innerText()).trim()
  await row.click()
  const term = page.getByRole('dialog', { name: label })
  await expect(term).toBeVisible()
  await expect(panel).toBeHidden()
  await expect(term.getByRole('heading').first()).toBeFocused()
  const again = await openPanel(page)
  await expect(term).toBeHidden()
  await expect(input(again)).toHaveValue('쓰던 질문')
  await expect(page.getByRole('dialog')).toHaveCount(1)
})

test('MEG-393 사이드바를 펼친 채 창을 크게 줄였다가 되돌려도 패널은 기본 480px로 열린다', async ({ page }) => {
  await login(page, { width: 1920, height: 900 })
  await expect(readSidebar(page)).toBeVisible()
  await page.setViewportSize({ width: 1000, height: 900 })
  await expect(readSidebar(page)).toHaveCount(0)
  await page.setViewportSize({ width: 1920, height: 900 })
  await expect(readSidebar(page)).toBeVisible()
  await expectWidth(page, await openPanel(page), 480)
})

test('MEG-398 1110px: 패널이나 떠 있는 창을 열면 사이드바가 잠시 접히고, 전체 화면에서는 꺼낼 수 없으며, 닫으면 돌아온다', async ({ page }) => {
  await login(page, { width: 1110, height: 800 })
  await expect(readSidebar(page)).toBeVisible()
  const panel = await openPanel(page)
  await expect(readSidebar(page)).toBeHidden()
  await expect(readToggle(page)).toHaveAttribute('aria-expanded', 'false')
  await expect(page.locator('[data-sidebar-edge]')).toHaveCount(1)
  await panel.getByRole('button', { name: '창으로 보기' }).click()
  await expect(readSidebar(page)).toBeHidden()
  await expect.poll(async () => (await clientWidth(page)) - 444 - 40 - 40 - (await widthOf(page.locator('main').first()))).toBeLessThanOrEqual(1)
  await panel.getByRole('button', { name: '전체 화면' }).click()
  await expect(readToggle(page)).toHaveCount(0)
  await expect(page.locator('[data-sidebar-edge]')).toHaveCount(0)
  await panel.getByRole('button', { name: '패널로 보기' }).click()
  await input(panel).fill('쓰던 질문')
  // 접힌 사이드바의 버튼을 누르면 패널을 닫고 펼친다. 대화와 초안은 남는다.
  await readToggle(page).click()
  await expect(panel).toBeHidden()
  await expect(readSidebar(page)).toBeVisible()
  await expect(readToggle(page)).toBeFocused()
  await expect(input(await openPanel(page))).toHaveValue('쓰던 질문')
  expect(await page.evaluate(() => localStorage.getItem('note-list.sidebar'))).toBeNull()
})
