import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import { addDays, addMonths, checkDate, weeksOf } from '../src/operator/notes/dates.ts'
import { editor, setDoc } from './liveEditor.ts'

// MEG-397 작성일 입력 칸과 달력, MEG-399 새 노트의 오늘 기본값. VITE_API_MOCK을 끈 빌드(playwright.notes.config.ts)에서 합성 응답으로 시험한다.
const DRAFT_KEY = 'cs-training:note-draft:21'

// 서버 역할. 저장한 작성일을 기억해 다시 열 때 돌려준다.
async function setup(page: Page, studiedOn: string | null = '2026-10-14', body = '합성 본문') {
  const server = { studiedOn, saved: [] as unknown[] }
  // 한국 시간으로 2027-01-01 08:30이다(UTC로는 아직 2026-12-31).
  await page.clock.setFixedTime(new Date('2026-12-31T23:30:00Z'))
  await page.route('**/api/me', (route) => route.fulfill({ json: { authenticated: true, role: 'operator', display_name: '합성 운영자' } }))
  await page.route('**/api/notes', (route) => route.fulfill({ json: { subjects: [], notes: [] } }))
  await page.route('**/api/admin/notes', (route) => {
    if (route.request().method() !== 'POST') return route.fulfill({ json: { notes: [] } })
    server.saved.push((route.request().postDataJSON() as { studied_on: unknown }).studied_on)
    return route.fulfill({ json: { id: 22, revision: 1 } })
  })
  await page.route('**/api/admin/notes/21', (route) => {
    if (route.request().method() === 'PATCH') {
      const input = route.request().postDataJSON() as { studied_on: string }
      server.saved.push(input.studied_on)
      server.studiedOn = input.studied_on
      return route.fulfill({ json: { id: 21, revision: 4, is_published: true } })
    }
    return route.fulfill({ json: {
      id: 21, revision: 3, title: '합성 노트', body_markdown: body, studied_on: server.studiedOn, subjects: [], sources: [],
      is_published: true, parent_note_id: null, created_at: '2026-11-01T00:00:00Z', updated_at: '2026-11-01T00:00:00Z', images: {},
    } })
  })
  return server
}

const input = (page: Page) => page.getByLabel('작성일', { exact: true })
const openButton = (page: Page) => page.getByRole('button', { name: '달력에서 고르기' })
const calendar = (page: Page) => page.getByRole('dialog', { name: '작성일 고르기' })
const month = (page: Page) => calendar(page).getByRole('heading')
const day = (page: Page, name: string) => calendar(page).getByRole('button', { name })
// 칸 아래 끝과 달력 위 끝의 거리. 화면이 움직이는 중에도 어긋나지 않게 한 번에 잰다.
const gap = (page: Page) =>
  page.evaluate(() => {
    const field = document.querySelector('button[aria-haspopup="dialog"][aria-expanded="true"]')!.parentElement!.getBoundingClientRect()
    return Math.round(document.querySelector('dialog[open]')!.getBoundingClientRect().top - field.bottom)
  })
const save = (page: Page) => page.getByRole('region', { name: '저장 막대' }).getByRole('button', { name: '저장' })

async function open(page: Page, path = '/admin/notes/21', width = 1280, height = 900) {
  await page.setViewportSize({ width, height })
  await page.goto(path)
  await expect(input(page)).toBeVisible()
}

// 「노트 삭제」 버튼의 자리. 편집기와 글꼴이 늦게 뜨면 버튼이 밀리므로, 다 뜨고 자리가 멈춘 뒤에 잰다.
async function settledRemoveBox(page: Page) {
  const remove = page.getByRole('button', { name: '노트 삭제' })
  await expect(editor(page)).toBeVisible()
  await page.evaluate(() => document.fonts.ready.then(() => undefined))
  await remove.scrollIntoViewIfNeeded()
  let last = -1
  await expect.poll(async () => {
    const y = (await remove.boundingBox())!.y
    const still = y === last
    last = y
    return still
  }, { intervals: [150] }).toBe(true)
  return (await remove.boundingBox())!
}

test('날짜 계산: 형식, 없는 날짜, 윤년, 달 옮기기, 주 나누기', () => {
  expect(checkDate(' 20270101 ')).toEqual({ value: '2027-01-01', error: '' })
  expect(checkDate('2028-02-29').error).toBe('')
  expect(checkDate('   ')).toEqual({ value: '', error: '' })
  for (const text of ['1월 1일', '2027-1-1', '2027-0101', '202701-01', '2027/01/01']) expect(checkDate(text)).toEqual({ value: text, error: '날짜를 2027-01-01처럼 써 주세요.' })
  for (const text of ['2027-02-29', '2027-13-01', '2027-00-10', '2027-04-31', '2027-01-00', '0000-01-01']) expect(checkDate(text)).toEqual({ value: text, error: '달력에 없는 날짜예요. 다시 확인해 주세요.' })
  expect(addDays('2026-12-31', 1)).toBe('2027-01-01')
  expect(addDays('9999-12-31', 1)).toBe('9999-12-31')
  expect(addMonths('2027-01-31', 1)).toBe('2027-02-28')
  expect(addMonths('2027-01-31', -1)).toBe('2026-12-31')
  expect(addMonths('2028-02-29', 12)).toBe('2029-02-28')
  expect(addMonths('0001-01-15', -1)).toBe('0001-01-15')
  const weeks = weeksOf('2027-01-15')
  expect(weeks[0]).toEqual([null, null, null, null, null, '2027-01-01', '2027-01-02'])
  expect(weeks.at(-1)).toEqual(['2027-01-31', null, null, null, null, null, null])
  expect(weeksOf('2026-02-10')).toHaveLength(4)
})

for (const [name, width] of [['PC', 1280], ['모바일', 375], ['좁은 화면', 320]] as const) {
  test(`AC-1 ${name}: 새 노트의 달력은 칸 바로 아래에서 오늘(한국 시간)부터 열리고 화면을 넘지 않는다`, async ({ page }, testInfo) => {
    await setup(page)
    await open(page, '/admin/notes/new', width)
    await expect(page.getByText('예: 2027-01-01. 숫자만 쳐도 돼요.')).toBeVisible()
    await openButton(page).click()
    await expect(month(page)).toHaveText('2027년 1월')
    const today = day(page, '2027년 1월 1일 금요일, 오늘')
    await expect(today).toBeFocused()
    await expect(today).toHaveAttribute('aria-current', 'date')
    await expect(calendar(page).getByRole('gridcell', { selected: true })).toHaveText('1')
    await expect.poll(() => gap(page)).toBe(4)
    const box = (await calendar(page).boundingBox())!
    expect(box.width).toBe(Math.min(334, width - 16))
    expect(box.x).toBeGreaterThanOrEqual(8)
    expect(box.x + box.width).toBeLessThanOrEqual(width - 8)
    const cell = (await today.boundingBox())!
    expect(cell.height).toBe(44)
    if (width >= 350) expect(cell.width).toBeCloseTo(44, 0)
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0)
    await testInfo.attach(`달력 ${name}`, { body: await page.screenshot(), contentType: 'image/png' })
  })
}

test('AC-1 낮은 창: 달력이 화면 아래로 넘치면 달력이 보이게 스크롤하고 저장 막대 위에 그린다', async ({ page }) => {
  await setup(page)
  await open(page, '/admin/notes/new', 1280, 520)
  await openButton(page).click()
  await expect(calendar(page).getByRole('button', { name: '닫기' })).toBeInViewport({ ratio: 1 })
  await calendar(page).getByRole('button', { name: '닫기' }).click()
  await expect(calendar(page)).toHaveCount(0)
})

test('AC-1 달력을 연 뒤 화면 배치가 바뀌어도 칸 바로 아래에 붙어 있다', async ({ page }) => {
  await setup(page)
  await open(page, '/admin/notes/new', 375, 1000)
  await openButton(page).click()
  await expect(calendar(page)).toBeVisible()
  await page.evaluate(() => {
    const block = document.createElement('div')
    block.style.height = '68px'
    document.body.prepend(block)
  })
  await expect.poll(() => gap(page)).toBe(4)
  await page.setViewportSize({ width: 700, height: 1000 })
  await expect.poll(() => gap(page)).toBe(4)
})

test('AC-2 달력에서 고르면 칸에 반영되고, 저장한 뒤 다시 열어도 같은 날짜다', async ({ page }) => {
  const server = await setup(page)
  await open(page)
  await openButton(page).click()
  await expect(month(page)).toHaveText('2026년 10월')
  const selected = day(page, '2026년 10월 14일 수요일')
  await expect(selected).toBeFocused()
  await expect(calendar(page).getByRole('gridcell', { selected: true })).toHaveText('14')
  await calendar(page).getByRole('button', { name: '다음 달' }).click()
  await expect(month(page)).toHaveText('2026년 11월')
  await expect(calendar(page).getByRole('button', { name: '다음 달' })).toBeFocused()
  await day(page, '2026년 11월 20일 금요일').click()
  await expect(calendar(page)).toHaveCount(0)
  await expect(input(page)).toHaveValue('2026-11-20')
  await expect(openButton(page)).toBeFocused()
  await save(page).click()
  await expect(page.getByText('노트를 저장했어요.')).toBeVisible()
  expect(server.saved).toEqual(['2026-11-20'])
  await open(page)
  await expect(input(page)).toHaveValue('2026-11-20')
})

test('AC-2 「오늘로 고르기」는 한국 시간의 오늘을 넣고 닫는다', async ({ page }) => {
  await setup(page)
  await open(page)
  await openButton(page).click()
  await calendar(page).getByRole('button', { name: '오늘로 고르기' }).click()
  await expect(calendar(page)).toHaveCount(0)
  await expect(input(page)).toHaveValue('2027-01-01')
})

test('AC-3 숫자만 쳐도 바뀌고, 칸을 벗어나지 않은 Ctrl+S로도 바뀐 값이 저장된다', async ({ page }) => {
  const server = await setup(page)
  await open(page)
  await input(page).fill('20270102')
  await input(page).blur()
  await expect(input(page)).toHaveValue('2027-01-02')
  await input(page).fill('20270103')
  await page.keyboard.press('Control+S')
  await expect(page.getByText('노트를 저장했어요.')).toBeVisible()
  expect(server.saved).toEqual(['2027-01-03'])
})

test('AC-3 다른 형식이나 없는 날짜는 오류를 보이고 저장하지 않는다. 달력에서 고르면 오류가 사라진다', async ({ page }) => {
  const server = await setup(page)
  await open(page)
  await input(page).fill('1월 1일')
  await expect(page.getByText('오류: 날짜를 2027-01-01처럼 써 주세요.')).toHaveCount(0)
  await input(page).blur()
  await expect(page.getByText('오류: 날짜를 2027-01-01처럼 써 주세요.')).toBeVisible()
  await expect(input(page)).toHaveAttribute('aria-invalid', 'true')
  await input(page).fill('2027-02-30')
  await page.keyboard.press('Control+S')
  await expect(page.getByText('오류: 달력에 없는 날짜예요. 다시 확인해 주세요.')).toBeVisible()
  await save(page).click()
  await expect(input(page)).toBeFocused()
  expect(server.saved).toEqual([])
  // 틀린 날짜가 있으면 오늘이 있는 달부터 연다.
  await openButton(page).click()
  await expect(month(page)).toHaveText('2027년 1월')
  await day(page, '2027년 1월 5일 화요일').click()
  await expect(input(page)).toHaveValue('2027-01-05')
  await expect(input(page)).not.toHaveAttribute('aria-invalid')
  await expect(page.getByText(/^오류:/)).toHaveCount(0)
})

test('AC-4 키보드만으로 열고, 옮기고, 고르고, 닫는다', async ({ page }) => {
  await setup(page)
  await open(page)
  await input(page).focus()
  await page.keyboard.press('Tab')
  await expect(openButton(page)).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(day(page, '2026년 10월 14일 수요일')).toBeFocused()
  for (const [key, name] of [
    ['ArrowRight', '2026년 10월 15일 목요일'],
    ['ArrowDown', '2026년 10월 22일 목요일'],
    ['Home', '2026년 10월 18일 일요일'],
    ['ArrowLeft', '2026년 10월 17일 토요일'],
    ['ArrowUp', '2026년 10월 10일 토요일'],
    ['ArrowRight', '2026년 10월 11일 일요일'],
    ['End', '2026년 10월 17일 토요일'],
    ['PageDown', '2026년 11월 17일 화요일'],
    ['PageUp', '2026년 10월 17일 토요일'],
    ['Shift+PageDown', '2027년 10월 17일 일요일'],
    ['Shift+PageUp', '2026년 10월 17일 토요일'],
  ]) {
    await page.keyboard.press(key)
    await expect(day(page, name)).toBeFocused()
  }
  // 날짜는 한 칸만 Tab 순서에 들고, Tab은 달력 안에서 돈다.
  for (const name of ['오늘로 고르기', '닫기', '이전 달', '다음 달']) {
    await page.keyboard.press('Tab')
    await expect(calendar(page).getByRole('button', { name })).toBeFocused()
  }
  await page.keyboard.press('Tab')
  await expect(day(page, '2026년 10월 17일 토요일')).toBeFocused()
  // Esc는 값을 바꾸지 않고 닫는다.
  await page.keyboard.press('Escape')
  await expect(calendar(page)).toHaveCount(0)
  await expect(input(page)).toHaveValue('2026-10-14')
  await expect(openButton(page)).toBeFocused()
  await page.keyboard.press('Enter')
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('Enter')
  await expect(calendar(page)).toHaveCount(0)
  await expect(input(page)).toHaveValue('2026-10-15')
  await expect(openButton(page)).toBeFocused()
})

test('바깥을 누르면 달력만 닫히고 뒤의 버튼은 눌리지 않는다', async ({ page }) => {
  const server = await setup(page)
  await open(page)
  const box = (await save(page).boundingBox())!
  await openButton(page).click()
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
  await expect(calendar(page)).toHaveCount(0)
  await expect(openButton(page)).toBeFocused()
  await expect(input(page)).toHaveValue('2026-10-14')
  expect(server.saved).toEqual([])
})

test('AC-5 저장 막대와 초안: 쓰다 만 날짜도 그대로 보관하고 되살린다', async ({ page }) => {
  await setup(page)
  await open(page)
  const status = page.getByRole('region', { name: '저장 막대' }).getByRole('status')
  await expect(status).toHaveText('변경 없음')
  await input(page).fill('2027-0')
  await expect(status).toContainText('저장 안 됨')
  await expect.poll(() => page.evaluate((key) => window.localStorage.getItem(key), DRAFT_KEY)).toContain('"studiedOn":"2027-0"')
  await input(page).fill('2026-10-14')
  await expect(status).toHaveText('변경 없음')
  await input(page).fill('2027-0')
  await expect.poll(() => page.evaluate((key) => window.localStorage.getItem(key), DRAFT_KEY)).toContain('"studiedOn":"2027-0"')
  await page.goto('/admin/notes/21')
  await page.getByRole('button', { name: '이어서 쓰기' }).click()
  await expect(input(page)).toHaveValue('2027-0')
  await expect(page.getByLabel('제목', { exact: true })).toBeFocused()
})

test('새 노트: 날짜를 지우면 저장되지 않고, 날짜를 치면 저장된다', async ({ page }) => {
  const server = await setup(page)
  await open(page, '/admin/notes/new')
  await page.getByLabel('제목', { exact: true }).fill('합성 새 노트')
  await setDoc(editor(page), '합성 본문')
  await input(page).fill('')
  await save(page).click()
  await expect(input(page)).toBeFocused()
  expect(server.saved).toEqual([])
  await input(page).fill('20261231')
  await save(page).click()
  await expect(page.getByText('노트를 저장했어요.')).toBeVisible()
  expect(server.saved).toEqual(['2026-12-31'])
})

const NEW_DRAFT_KEY = 'cs-training:note-draft:new'
const saveStatus = (page: Page) => page.getByRole('region', { name: '저장 막대' }).getByRole('status')

// 00:00과 08:59는 UTC로 아직 전날이다. 23:59는 한국 날짜가 끝나기 직전이다.
for (const [name, utc] of [['00:00', '2026-12-31T15:00:00Z'], ['08:59', '2026-12-31T23:59:00Z'], ['23:59', '2027-01-01T14:59:00Z']]) {
  test(`MEG-399 AC-1 한국 시간 ${name}: 새 노트에 오늘이 들어 있고 그대로 저장된다`, async ({ page }) => {
    const server = await setup(page)
    await page.clock.setFixedTime(new Date(utc))
    await open(page, '/admin/notes/new')
    await expect(input(page)).toHaveValue('2027-01-01')
    await page.getByLabel('제목', { exact: true }).fill('합성 새 노트')
    await setDoc(editor(page), '합성 본문')
    await save(page).click()
    await expect(page.getByText('노트를 저장했어요.')).toBeVisible()
    expect(server.saved).toEqual(['2027-01-01'])
  })
}

test('MEG-399 AC-3 새 노트를 열기만 하면 초안도 나가기 확인도 없다', async ({ page }) => {
  await setup(page)
  const dialogs: string[] = []
  page.on('dialog', (dialog) => {
    dialogs.push(dialog.type())
    void dialog.accept()
  })
  await open(page, '/admin/notes/new')
  // 브라우저는 화면을 한 번이라도 누른 뒤에만 나가기 확인을 띄운다.
  await page.getByLabel('제목', { exact: true }).click()
  await expect(saveStatus(page)).toHaveText('변경 없음')
  // 초안을 보관하는 1초를 넘긴다.
  await page.waitForTimeout(1500)
  expect(await page.evaluate((key) => window.localStorage.getItem(key), NEW_DRAFT_KEY)).toBeNull()
  await page.reload()
  await expect(input(page)).toHaveValue('2027-01-01')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  expect(dialogs).toEqual([])
  // 무언가 쓰면 확인이 뜬다. 위의 「없다」가 시험 방법 때문이 아님을 함께 확인한다.
  await page.getByLabel('제목', { exact: true }).click()
  await page.keyboard.type('a')
  await expect(saveStatus(page)).toContainText('저장 안 됨')
  await page.reload()
  expect(dialogs).toEqual(['beforeunload'])
})

test('MEG-399 AC-4 날짜가 비어 있던 노트는 빈칸으로 두고, 달력은 오늘부터 연다', async ({ page }) => {
  await setup(page, null)
  await open(page)
  await expect(input(page)).toHaveValue('')
  await expect(saveStatus(page)).toHaveText('변경 없음')
  await openButton(page).click()
  await expect(day(page, '2027년 1월 1일 금요일, 오늘')).toBeFocused()
  await expect(calendar(page).getByRole('gridcell', { selected: true })).toHaveCount(0)
})

for (const studiedOn of ['2026-12-30', '']) {
  test(`MEG-399 AC-4 새 노트의 초안을 되살리면 초안의 날짜(${studiedOn || '빈칸'})를 쓴다`, async ({ page }) => {
    await setup(page)
    await page.addInitScript(([key, value]) => window.localStorage.setItem(key, value), [
      NEW_DRAFT_KEY, JSON.stringify({ title: '합성 초안', studiedOn, body: '합성 본문', revision: null, savedAt: '2026-12-30T05:00:00.000Z' }),
    ])
    await page.goto('/admin/notes/new')
    await page.getByRole('button', { name: '이어서 쓰기' }).click()
    await expect(page.getByLabel('제목', { exact: true })).toHaveValue('합성 초안')
    await expect(input(page)).toHaveValue(studiedOn)
  })
}

test('MEG-399 AC-5 노트 목록의 열 이름은 「작성일」이다', async ({ page }) => {
  await setup(page)
  await page.route('**/api/notes', (route) => route.fulfill({ json: { subjects: [], notes: [
    { id: 21, revision: 3, title: '합성 노트', studied_on: '2026-10-14', subjects: [], is_published: true, parent_note_id: null },
  ] } }))
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.goto('/admin')
  await expect(page.getByRole('columnheader', { name: '작성일' })).toBeVisible()
  await expect(page.getByText('학습일')).toHaveCount(0)
})

test('MEG-399 AC-6 달력을 연 채 자정을 넘기면 오늘 표시가 옮겨 가고 「오늘로 고르기」가 새 날짜를 넣는다', async ({ page }) => {
  await setup(page)
  await page.clock.setFixedTime(new Date('2027-01-01T14:59:59Z'))
  await open(page, '/admin/notes/new')
  await openButton(page).click()
  const first = day(page, '2027년 1월 1일 금요일')
  await expect(first).toHaveAttribute('aria-current', 'date')
  await page.clock.setFixedTime(new Date('2027-01-01T15:00:00Z'))
  await expect(day(page, '2027년 1월 2일 토요일, 오늘')).toHaveAttribute('aria-current', 'date')
  await expect(first).not.toHaveAttribute('aria-current')
  // 고른 날, 포커스, 칸의 날짜는 그대로다.
  await expect(calendar(page).getByRole('gridcell', { selected: true })).toHaveText('1')
  await expect(first).toBeFocused()
  await expect(input(page)).toHaveValue('2027-01-01')
  await calendar(page).getByRole('button', { name: '오늘로 고르기' }).click()
  await expect(input(page)).toHaveValue('2027-01-02')
})

test('MEG-399 AC-6 오늘 표시가 아직 옮겨 가지 않았어도 「오늘로 고르기」는 누른 순간의 날짜를 넣는다', async ({ page }) => {
  await setup(page)
  await page.clock.setFixedTime(new Date('2027-01-01T14:59:59Z'))
  await open(page, '/admin/notes/new')
  // 달력의 1초 타이머가 돌기 전에 누른 것과 같게 만든다.
  await page.evaluate(() => {
    window.setInterval = (() => 0) as unknown as typeof window.setInterval
  })
  await openButton(page).click()
  await page.clock.setFixedTime(new Date('2027-01-01T15:00:00Z'))
  await expect(day(page, '2027년 1월 1일 금요일')).toHaveAttribute('aria-current', 'date')
  await calendar(page).getByRole('button', { name: '오늘로 고르기' }).click()
  await expect(input(page)).toHaveValue('2027-01-02')
})

for (const width of [1280, 375]) {
  test(`AC-3 ${width}px: 본문을 내린 채 저장해도 날짜 칸과 오류가 저장 막대에 가리지 않는다`, async ({ page }) => {
    const server = await setup(page, '2026-10-14', Array.from({ length: 120 }, (_, i) => `합성 문단 ${i + 1}`).join('\n\n'))
    await open(page, '/admin/notes/21', width, 800)
    const bar = page.getByRole('region', { name: '저장 막대' })
    const error = page.getByText('오류: 달력에 없는 날짜예요. 다시 확인해 주세요.')
    await input(page).fill('2027-02-30')
    await editor(page).focus()
    // 한 번은 끝까지, 한 번은 날짜 칸이 막대 바로 뒤에 깔릴 만큼만 내린다.
    for (const top of [100_000, await input(page).evaluate((element) => element.getBoundingClientRect().top + window.scrollY - 20)]) {
      await page.evaluate((value) => window.scrollTo(0, value), top)
      await save(page).click()
      await expect(input(page)).toBeFocused()
      await expect(error).toBeInViewport({ ratio: 1 })
      const barBox = (await bar.boundingBox())!
      expect((await input(page).boundingBox())!.y).toBeGreaterThanOrEqual(barBox.y + barBox.height)
    }
    expect(server.saved).toEqual([])
  })
}

test('틀린 날짜를 친 뒤 아래 버튼의 위쪽 끝을 눌러도 클릭이 빗나가지 않는다', async ({ page }) => {
  await setup(page)
  await open(page)
  await input(page).fill('2027-0')
  const box = await settledRemoveBox(page)
  await page.mouse.move(box.x + box.width / 2, box.y + 3)
  await page.mouse.down()
  await expect(page.getByText(/^오류:/)).toHaveCount(0)
  await page.mouse.up()
  await expect(page.getByRole('dialog', { name: '노트를 삭제할까요?' })).toBeVisible()
  await expect(page.getByText('오류: 날짜를 2027-01-01처럼 써 주세요.')).toBeVisible()
})

test('저장에 실패해 폼 위쪽에 안내가 생겨도 열린 달력이 칸을 따라간다', async ({ page }) => {
  await setup(page)
  let fail = () => {}
  const failing = new Promise<void>((resolve) => (fail = resolve))
  await page.route('**/api/admin/notes/21', async (route) => {
    if (route.request().method() !== 'PATCH') return route.fallback()
    await failing
    return route.fulfill({ status: 500, json: { error: { code: 'internal', message: 'x', request_id: 'r' } } })
  })
  await open(page, '/admin/notes/21', 1280, 1600)
  await save(page).click()
  await openButton(page).click()
  await expect(calendar(page)).toBeVisible()
  const before = (await input(page).boundingBox())!.y
  fail()
  await expect.poll(async () => (await input(page).boundingBox())!.y).toBeGreaterThan(before)
  await expect.poll(() => gap(page)).toBe(4)
})

test('달력 안에서 끌기 시작해 바깥에서 놓으면 닫히지 않는다', async ({ page }) => {
  await setup(page)
  await open(page)
  await openButton(page).click()
  const box = (await month(page).boundingBox())!
  await page.mouse.move(box.x + 5, box.y + 5)
  await page.mouse.down()
  await page.mouse.move(1200, 100)
  await page.mouse.up()
  await expect(calendar(page)).toBeVisible()
})

test('Enter를 길게 눌러도 열기나 고르기는 한 번만 된다', async ({ page }) => {
  await setup(page)
  await open(page)
  await openButton(page).focus()
  for (let i = 0; i < 5; i += 1) await page.keyboard.down('Enter')
  await page.keyboard.up('Enter')
  await expect(calendar(page)).toBeVisible()
  await expect(input(page)).toHaveValue('2026-10-14')
  await page.keyboard.press('ArrowRight')
  await page.keyboard.down('Enter')
  await expect(openButton(page)).toBeFocused()
  for (let i = 0; i < 4; i += 1) await page.keyboard.down('Enter')
  await page.keyboard.up('Enter')
  await expect(calendar(page)).toHaveCount(0)
  await expect(input(page)).toHaveValue('2026-10-15')
})

test.describe('터치', () => {
  test.use({ hasTouch: true })
  test('틀린 날짜를 친 뒤 아래 버튼의 위쪽 끝을 탭해도 빗나가지 않는다', async ({ page }) => {
    await setup(page)
    await open(page, '/admin/notes/21', 375, 900)
    await input(page).fill('2027-0')
    const box = await settledRemoveBox(page)
    // 오류 줄이 click보다 먼저 생겼는지도 적어 둔다.
    await page.evaluate(() => window.addEventListener('click', () => (document.title = `alert ${document.querySelectorAll('form [role="alert"]').length}`), { capture: true, once: true }))
    await page.touchscreen.tap(box.x + box.width / 2, box.y + 3)
    await expect(page.getByRole('dialog', { name: '노트를 삭제할까요?' })).toBeVisible()
    expect(await page.title()).toBe('alert 0')
    await expect(page.getByText('오류: 날짜를 2027-01-01처럼 써 주세요.')).toBeVisible()
  })
})
