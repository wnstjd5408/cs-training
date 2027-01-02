// 편집 칸 안의 표(MEG-434, PRD v0.4 4.2~4.6절). 가짜 API의 합성 운영자 계정으로 새 노트 화면에서 시험한다.
// 한글 조합은 브라우저의 조합 신호를 흉내 낸 것이다. 실제 입력기는 사람이 시험 페이지에서 확인했다(2027-01-02).
import { expect, test } from '@playwright/test'
import type { Locator, Page } from '@playwright/test'
import { goInApp } from './inApp.ts'
import { caretAt, caretOf, docOf, editor, previewOf, setDoc, switchTo, typeText, withView } from './liveEditor.ts'

const MOD = process.platform === 'darwin' ? 'Meta' : 'Control'
const TABLE = '| 이름   | 하는 일 |\n|:--|:--:|\n| DNS    |  주소 찾기 |\n| TLS | 암호화 |'
const DOC = `앞 글\n\n${TABLE}\n\n뒤 글`

async function open(page: Page, text = DOC, width = 1280) {
  await page.setViewportSize({ width, height: 900 })
  await page.goto('/login')
  await page.getByLabel('이메일').fill('operator@example.test')
  await page.getByLabel('비밀번호').fill('example-password')
  await page.getByRole('button', { name: '로그인' }).click()
  await expect(page).toHaveURL(/\/$/)
  await goInApp(page, '/admin/notes/new')
  await expect(editor(page)).toBeVisible()
  await setDoc(editor(page), text)
}
const box = (page: Page) => page.locator('.cm-lp-tablebox')
const at = (page: Page, row: number, col: number) => box(page).first().locator('tr').nth(row - 1).locator('th,td').nth(col - 1)
const input = (page: Page) => page.locator('.cm-lp-tablebox textarea')
const name = (page: Page) => input(page).getAttribute('aria-label')
const tools = (page: Page) => page.getByRole('toolbar', { name: '표 도구' })
const pick = async (page: Page, menu: '행' | '열', item: string) => {
  await tools(page).getByRole('button', { name: menu, exact: true }).click()
  await page.getByRole('menu', { name: menu }).getByRole(/^(왼쪽|가운데|오른쪽)$/.test(item) ? 'menuitemradio' : 'menuitem', { name: item, exact: true }).click()
}
const widths = (page: Page) => at(page, 1, 1).evaluate((cell) => [...(cell.parentElement as HTMLTableRowElement).cells].map((c) => Math.round(c.getBoundingClientRect().width)))
const leave = (page: Page) => page.keyboard.press('Escape')

async function ime(page: Page) {
  const cdp = await page.context().newCDPSession(page)
  return {
    compose: (text: string) => cdp.send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length }),
    commit: (text: string) => cdp.send('Input.insertText', { text }),
    // 조합 중에는 모든 키가 keyCode 229로 온다.
    key: (code: string, shift = false) => cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Process', code, windowsVirtualKeyCode: 229, modifiers: shift ? 8 : 0 }),
  }
}
async function paste(target: Locator, data: Record<string, string>) {
  await target.evaluate((el, items) => {
    const clipboardData = new DataTransfer()
    for (const [type, value] of Object.entries(items)) clipboardData.setData(type, value)
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }))
  }, data)
}

test('AC-2 칸을 고치면 그 칸의 글자만 바뀌고, 열어 보기만 하면 원문이 같다', async ({ page }) => {
  await open(page)
  await expect(box(page)).toHaveCount(1)
  await at(page, 2, 2).click()
  await expect(input(page)).toHaveValue('주소 찾기')
  expect(await name(page)).toBe('2행 2열, 하는 일')
  await leave(page)
  expect(await docOf(editor(page))).toBe(DOC)
  await expect(editor(page)).toBeFocused()
  await at(page, 2, 2).click()
  await page.keyboard.type(' a|b')
  await leave(page)
  const after = DOC.replace('주소 찾기', '주소 찾기 a\\|b')
  expect(await docOf(editor(page))).toBe(after)
  await expect(at(page, 2, 2)).toHaveText('주소 찾기 a|b')
  await page.keyboard.press(`${MOD}+z`)
  expect(await docOf(editor(page))).toBe(DOC)
  await expect(input(page)).toHaveValue('주소 찾기')
  await page.keyboard.press(`${MOD}+Shift+z`)
  expect(await docOf(editor(page))).toBe(after)
})

test('AC-4 Tab·Shift+Tab·Enter·Esc와 방향키로 칸을 오간다', async ({ page }) => {
  await open(page)
  await at(page, 1, 1).click()
  await page.keyboard.press('Tab')
  expect(await name(page)).toBe('1행 2열')
  await page.keyboard.press('Tab')
  expect(await name(page)).toBe('2행 1열, 이름')
  await page.keyboard.press('Shift+Tab')
  expect(await name(page)).toBe('1행 2열')
  // Enter는 그 칸에 머물고 아무것도 넣지 않는다.
  await page.keyboard.press('Enter')
  await expect(input(page)).toHaveValue('하는 일')
  expect(await name(page)).toBe('1행 2열')
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('ArrowDown')
  expect(await name(page)).toBe('3행 2열, 하는 일')
  // 마지막 칸의 Tab은 행을 만들지 않고 표 다음 줄로 나간다.
  await page.keyboard.press('Tab')
  await expect(input(page)).toHaveCount(0)
  await expect(editor(page)).toBeFocused()
  expect(await docOf(editor(page))).toBe(DOC)
  expect(await caretOf(editor(page))).toBe(DOC.indexOf('\n\n뒤') + 1)
  // 아래에서 위로 들어가면 마지막 행, 첫 칸의 Shift+Tab은 표 앞 줄로 나간다.
  await page.keyboard.press('ArrowUp')
  expect(await name(page)).toBe('4행 1열, 이름'.replace('4', '3'))
  await at(page, 1, 1).click()
  await page.keyboard.press('Shift+Tab')
  await expect(editor(page)).toBeFocused()
  expect(await caretOf(editor(page))).toBe(DOC.indexOf('| 이름') - 1)
  await page.keyboard.press('ArrowDown')
  expect(await name(page)).toBe('1행 1열')
})

test('Shift+Enter는 칸 안에서 줄을 바꾸고 <br>로 저장한다', async ({ page }) => {
  await open(page)
  await at(page, 3, 2).click()
  await page.keyboard.press('Shift+Enter')
  await page.keyboard.type('다음 줄')
  await expect(input(page)).toHaveValue('암호화\n다음 줄')
  await leave(page)
  expect(await docOf(editor(page))).toBe(DOC.replace('암호화', '암호화<br>다음 줄'))
  await expect(at(page, 3, 2).locator('br')).toHaveCount(1)
  await switchTo(page, '미리보기')
  const cell = previewOf(page).getByRole('cell', { name: /암호화/ })
  await expect(cell.locator('br')).toHaveCount(1)
  await expect(cell).not.toContainText('<br>')
})

test('조합 중 Shift+Enter·Tab·Enter를 눌러도 글자가 빠지거나 겹치지 않는다', async ({ page }) => {
  await open(page)
  const k = await ime(page)
  await at(page, 3, 2).click()
  await k.compose('하')
  await k.compose('한')
  await k.key('Enter', true)
  await k.commit('한')
  await expect(input(page)).toHaveValue('암호화한\n')
  await k.compose('글')
  await k.key('Enter')
  await k.commit('글')
  await page.waitForTimeout(350)
  await expect(input(page)).toHaveValue('암호화한\n글')
  await page.keyboard.up('Enter')
  await k.compose('끝')
  await k.key('Tab')
  await k.commit('끝')
  await expect(input(page)).toHaveCount(0)
  expect(await docOf(editor(page))).toBe(DOC.replace('암호화', '암호화한<br>글끝'))
  // 조합하는 채로 다른 칸을 눌러도 쓰던 글자가 남는다.
  await at(page, 2, 1).click()
  await k.compose('값')
  await at(page, 1, 1).click()
  await expect(input(page)).toHaveValue('이름')
  expect(await docOf(editor(page))).toContain('| DNS값    |')
})

test('AC-3 행과 열을 더하고 지우며, 한 번에 하나씩 되돌아온다', async ({ page }) => {
  await open(page)
  const steps: Array<['행' | '열', string, string]> = [
    ['행', '위에 행 추가', DOC.replace('\n| DNS', '\n|  |  |\n| DNS')],
    ['행', '아래에 행 추가', DOC.replace('\n| TLS', '\n|  |  |\n| TLS')],
    ['행', '행 지우기', DOC.replace('\n| DNS    |  주소 찾기 |', '')],
    ['행', '표 지우기', DOC.replace(TABLE, '')],
    ['열', '왼쪽에 열 추가', DOC.replace('| 이름', '|  | 이름').replace('|:--|', '| -- |:--|').replace('| DNS', '|  | DNS').replace('| TLS', '|  | TLS')],
    ['열', '열 지우기', DOC.replace('| 이름   ', '').replace('|:--|', '|').replace('| DNS    ', '').replace('| TLS ', '')],
    ['열', '오른쪽', DOC.replace('|:--|', '|--:|')],
  ]
  for (const [menu, item, want] of steps) {
    await at(page, 2, 1).click()
    await pick(page, menu, item)
    expect(await docOf(editor(page)), item).toBe(want)
    await page.keyboard.press(`${MOD}+z`)
    expect(await docOf(editor(page)), `${item} 되돌리기`).toBe(DOC)
  }
  // 마우스로 연 메뉴는 Esc로 메뉴만 닫힌다.
  await at(page, 2, 1).click()
  await tools(page).getByRole('button', { name: '행' }).click()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('menu')).toHaveCount(0)
  await expect(input(page)).toBeFocused()
  // 머리 행은 지울 수 없고 그 위에 행을 더할 수 없다.
  await at(page, 1, 1).click()
  await tools(page).getByRole('button', { name: '행' }).click()
  await expect(page.getByRole('menuitem', { name: '행 지우기' })).toHaveAttribute('aria-disabled', 'true')
  await expect(page.getByRole('menuitem', { name: '위에 행 추가' })).toHaveAttribute('aria-disabled', 'true')
})

test('AC-4 도구와 메뉴를 키보드로 쓴다', async ({ page }) => {
  await open(page)
  await at(page, 2, 1).click()
  await page.keyboard.type('!')
  await page.keyboard.press('Alt+F10')
  await expect(tools(page).getByRole('button', { name: '행' })).toBeFocused()
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('Enter')
  await expect(page.getByRole('menuitem', { name: '왼쪽에 열 추가' })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(tools(page).getByRole('button', { name: '열' })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(input(page)).toBeFocused()
  await expect(input(page)).toHaveValue('DNS!')
  await page.keyboard.press('Alt+F10')
  await page.keyboard.press('Enter')
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
  expect(await name(page)).toBe('3행 1열, 이름')
  expect(await docOf(editor(page))).toBe(DOC.replace('DNS    |  주소 찾기 |', 'DNS!    |  주소 찾기 |\n|  |  |'))
})

test('R23-1 칸을 열고 옮기고 길게 써도 너비가 바뀌지 않는다', async ({ page }) => {
  await open(page)
  const before = await widths(page)
  await at(page, 1, 1).click()
  expect(await widths(page)).toEqual(before)
  for (let i = 0; i < 4; i += 1) {
    await page.keyboard.press('Tab')
    expect(await widths(page)).toEqual(before)
  }
  await page.keyboard.type('아주 긴 글을 이어서 씁니다 '.repeat(12))
  expect(await widths(page)).toEqual(before)
  expect(await input(page).evaluate((el) => el.scrollHeight <= el.clientHeight + 1)).toBe(true)
})

test('R23-2 열 사이 선을 끌면 구분 줄만 바뀌고, 한 번에 되돌아온다', async ({ page }) => {
  await open(page)
  const k = await ime(page)
  const [a, b] = await widths(page)
  await at(page, 2, 1).click()
  await k.compose('글')
  const line = (await box(page).locator('.cm-lp-tableline').boundingBox())!
  await page.mouse.move(line.x + 12, line.y + 10)
  await page.mouse.down()
  await page.mouse.move(line.x + 112, line.y + 10, { steps: 4 })
  await expect(page.getByRole('button', { name: '마지막에 행 추가' })).toBeHidden()
  await page.mouse.up()
  // 조합하던 글자와 칸이 그대로 있다.
  await expect(input(page)).toHaveValue('DNS글')
  const [c, d] = await widths(page)
  expect(Math.abs(c + d - a - b)).toBeLessThanOrEqual(1)
  expect(Math.abs(c - a - 100)).toBeLessThan(10)
  const rows = (await docOf(editor(page))).split('\n')
  expect(rows[3]).toMatch(/^\|:-{10,}\|:-{10,}:\|$/)
  expect(rows.toSpliced(3, 1)).toEqual(DOC.split('\n').toSpliced(3, 1))
  await k.commit('글')
  await leave(page)
  await page.keyboard.press(`${MOD}+z`)
  await page.keyboard.press(`${MOD}+z`)
  expect(await docOf(editor(page))).toBe(DOC)
})

test('R23-2 메뉴에서 5%씩 바꾸고 모든 열 너비를 되돌린다', async ({ page }) => {
  await open(page, `| a | b |\n| ${'-'.repeat(50)} | ${'-'.repeat(51)} |\n| 1 | 2 |\n`)
  await at(page, 2, 1).click()
  await tools(page).getByRole('button', { name: '열' }).click()
  const wider = page.getByRole('menuitem', { name: '너비 넓히기' })
  await wider.click()
  await wider.click()
  await expect(wider).toBeVisible()
  await expect(page.getByText('a 열, 너비 60%')).toBeAttached()
  expect((await docOf(editor(page))).split('\n')[1]).toBe(`| ${'-'.repeat(60)} | ${'-'.repeat(40)} |`)
  for (let i = 0; i < 8; i += 1) await wider.click({ force: true })
  await expect(wider).toHaveAttribute('aria-disabled', 'true')
  expect(Math.min(...(await widths(page)))).toBeGreaterThanOrEqual(95)
  await page.getByRole('menuitem', { name: '모든 열 너비 되돌리기' }).click()
  expect((await docOf(editor(page))).split('\n')[1]).toBe('| --- | --- |')
})

test('R23-3 가장자리의 +로 행과 열을 더한다', async ({ page }) => {
  await open(page)
  await at(page, 2, 1).click()
  await page.keyboard.type('?')
  await page.getByRole('button', { name: '마지막에 행 추가' }).click()
  await expect(input(page)).toHaveValue('DNS?')
  await page.getByRole('button', { name: '마지막에 열 추가' }).click()
  await leave(page)
  expect(await docOf(editor(page))).toBe('앞 글\n\n| 이름   | 하는 일 |  |\n|:--|:--:| -- |\n| DNS?    |  주소 찾기 |  |\n| TLS | 암호화 |  |\n|  |  |  |\n\n뒤 글')
})

test('R15 /표로 만든 표의 첫 칸부터 쓰고, 표 끝에서 나가면 빈 줄이 생긴다', async ({ page }) => {
  await open(page, '')
  await typeText(page, '/표')
  await page.keyboard.press('Enter')
  await expect(input(page)).toBeFocused()
  await page.keyboard.type('이름')
  await page.keyboard.press('Tab')
  await page.keyboard.press('Tab')
  await page.keyboard.type('값')
  await page.keyboard.press('Tab')
  await page.keyboard.press('Tab')
  await page.keyboard.type('다음 글')
  // 표 바로 다음 줄에 쓴 글이 표의 행이 되지 않게 빈 줄을 둔다.
  expect(await docOf(editor(page))).toBe('| 이름 | 열 2 |\n| --- | --- |\n| 값 |  |\n\n다음 글')
  await expect(box(page).locator('tr')).toHaveCount(2)
})

test('표 원문의 일부만 지우거나 아래 글을 표에 붙이지 못한다', async ({ page }) => {
  await open(page)
  await caretAt(editor(page), DOC.indexOf('\n\n뒤') + 1)
  await page.keyboard.press('Backspace')
  await page.keyboard.press('Delete')
  expect(await docOf(editor(page))).toBe(DOC)
  await caretAt(editor(page), DOC.length)
  await page.keyboard.press('Alt+ArrowUp')
  expect(await docOf(editor(page))).toBe(DOC)
  // 전체를 고르면 표도 함께 지워진다.
  await page.keyboard.press(`${MOD}+a`)
  await page.keyboard.press('Backspace')
  expect(await docOf(editor(page))).toBe('')
})

test('원문 보기로 고치고, 커서가 떠나면 표로 돌아온다', async ({ page }) => {
  await open(page)
  await at(page, 2, 1).click()
  await tools(page).getByRole('button', { name: '원문 보기' }).click()
  await expect(box(page)).toHaveCount(0)
  await expect(page.getByText('표 · 원문으로 고치는 중')).toBeVisible()
  await page.keyboard.type('X')
  expect(await docOf(editor(page))).toBe(DOC.replace('DNS', 'XDNS'))
  await page.getByRole('button', { name: '표로 보기' }).click()
  await expect(input(page)).toHaveValue('XDNS')
  await tools(page).getByRole('button', { name: '원문 보기' }).click()
  await caretAt(editor(page), 0)
  await expect(box(page)).toHaveCount(1)
})

test('R13 칸이 많은 행이 있는 표와 목록 안의 표는 원문으로 보인다', async ({ page }) => {
  await open(page, '| a |\n| - |\n| 1 | 2 |\n\n- 목록\n\n  | a | b |\n  | - | - |\n\n끝')
  await expect(box(page)).toHaveCount(0)
  await expect(page.getByText('머리 행보다 칸이 많은 행이 있어 원문으로 보여요')).toHaveCount(1)
})

test('AC-5 엑셀과 노션 모양의 표를 본문에 붙여 넣으면 표가 된다', async ({ page }) => {
  await open(page, '앞뒤')
  await caretAt(editor(page), 1)
  const excel = '<html xmlns:x="urn:schemas-microsoft-com:office:excel"><head><style>td{color:red}</style></head><body><table border=0><!--StartFragment--><colgroup><col width=64></colgroup><tr><td>이름</td><td>값</td></tr><tr><td rowspan=2>가*나*</td><td>1|2</td></tr><tr><td>줄<br>바꿈</td></tr><!--EndFragment--></table></body></html>'
  await paste(editor(page), { 'text/html': excel, 'text/plain': '이름\t값' })
  expect(await docOf(editor(page))).toBe('앞\n\n| 이름 | 값 |\n| --- | --- |\n| 가\\*나\\* | 1\\|2 |\n|  | 줄<br>바꿈 |\n\n뒤')
  await expect(input(page)).toHaveValue('줄\n바꿈')
  await leave(page)
  await page.keyboard.press(`${MOD}+z`)
  expect(await docOf(editor(page))).toBe('앞뒤')
  await setDoc(editor(page), '')
  await paste(editor(page), { 'text/html': '<meta charset="utf-8"><table><tbody><tr><th><p>키</p></th><th>뜻</th></tr><tr><td><strong>DNS</strong></td><td><img src=x onerror="window.hacked=1">주소</td></tr></tbody></table>' })
  expect(await docOf(editor(page))).toBe('| 키 | 뜻 |\n| --- | --- |\n| DNS | 주소 |')
  expect(await page.evaluate(() => 'hacked' in window)).toBe(false)
  // 코드 블록 안에는 글로 들어간다.
  await setDoc(editor(page), '```\n\n```')
  await caretAt(editor(page), 4)
  await paste(editor(page), { 'text/html': excel, 'text/plain': '이름\t값' })
  expect(await docOf(editor(page))).toBe('```\n이름\t값\n```')
})

test('R20·R26 칸에 붙여 넣은 줄바꿈은 빈칸이 되고, 표는 넣지 않고 안내한다', async ({ page }) => {
  await open(page)
  await at(page, 3, 2).click()
  await paste(input(page), { 'text/plain': ' 가\r\n나' })
  await expect(input(page)).toHaveValue('암호화 가 나')
  await expect(page.getByText('붙여 넣은 글의 줄바꿈을 빈칸으로 바꿨어요.')).toBeVisible()
  await paste(input(page), { 'text/html': '<table><tr><td>1</td><td>2</td></tr></table>', 'text/plain': '1\t2' })
  await expect(page.getByText('칸 안에는 표를 넣을 수 없어요.')).toBeVisible()
  await expect(input(page)).toHaveValue('암호화 가 나')
})

test('칸에서 쓰는 중에 미리보기로 바꿔도 글자가 모두 보이고, 돌아오면 이어서 쓴다', async ({ page }) => {
  await open(page)
  await at(page, 2, 1).click()
  await page.keyboard.type('서버')
  await switchTo(page, '미리보기')
  await expect(previewOf(page).getByRole('cell', { name: 'DNS서버' })).toBeVisible()
  await switchTo(page, '편집')
  expect(await docOf(editor(page))).toBe(DOC.replace('DNS', 'DNS서버'))
  await withView(editor(page), (view) => view.focus())
  await expect(input(page)).toHaveValue('DNS서버')
})

test('칸에서도 굵게 단축키를 쓰고, 쓰지 않는 칸은 서식이 보인다', async ({ page }) => {
  await open(page)
  await at(page, 2, 1).click()
  await input(page).selectText()
  await page.keyboard.press(`${MOD}+b`)
  await expect(input(page)).toHaveValue('**DNS**')
  await leave(page)
  await expect(at(page, 2, 1).locator('strong')).toHaveText('DNS')
})

test('AC-6 375px에서 표만 가로로 움직이고 도구는 44px 이상이다', async ({ page }) => {
  await open(page, `앞 글\n\n| ${'긴 머리 글자 | '.repeat(5)}\n|${' --- |'.repeat(5)}\n| ${'값 | '.repeat(5)}\n\n끝`, 375)
  const scroll = box(page).locator('.cm-lp-tablescroll')
  expect(await scroll.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true)
  await at(page, 2, 1).click()
  for (const item of await tools(page).getByRole('button').all()) expect((await item.boundingBox())!.height).toBeGreaterThanOrEqual(44)
  expect(await input(page).evaluate((el) => getComputedStyle(el).fontSize)).toBe('16px')
  await tools(page).getByRole('button', { name: '열' }).click()
  await expect(page.getByRole('menuitem', { name: '너비 넓히기' })).toHaveCount(0)
  for (const item of await page.getByRole('menu').getByRole('menuitem').all()) expect((await item.boundingBox())!.height).toBeGreaterThanOrEqual(44)
  await expect(page.getByRole('button', { name: '마지막에 행 추가' })).toBeHidden()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
})

test('긴 표에서 도구가 저장 막대 아래에 붙어 있다', async ({ page }) => {
  await open(page, `앞\n\n| a | b |\n| - | - |\n${'| 1 | 2 |\n'.repeat(60)}\n끝`)
  await at(page, 45, 1).click()
  await page.evaluate(() => window.scrollBy(0, 200))
  await expect(tools(page)).toBeInViewport({ ratio: 1 })
  const top = (await tools(page).boundingBox())!
  const hit = await page.evaluate(([x, y]) => document.elementFromPoint(x, y)?.closest('[role=toolbar]')?.getAttribute('aria-label'), [top.x + 20, top.y + 10])
  expect(hit).toBe('표 도구')
})

test('학습자와 같은 화면: 표 칸 안의 <br>만 줄바꿈이고, 정한 너비는 PC에서만 쓴다', async ({ page }) => {
  await open(page, `밖 가<br>나\n\n| 좁게 | 넓게 |\n| ${'-'.repeat(10)} | ${'-'.repeat(90)} |\n| **굵<br>게** | \`코드<br>\` <b>글</b> |\n\n| a | b |\n| --- | --- |\n| 1 | 2 |\n\n끝`)
  await switchTo(page, '미리보기')
  const view = previewOf(page)
  await expect(view.locator('br')).toHaveCount(1)
  await expect(view.locator('strong br')).toHaveCount(1)
  await expect(view.getByText('밖 가<br>나')).toBeVisible()
  await expect(view.locator('code')).toHaveText('코드<br>')
  await expect(view.getByText('<b>')).toBeVisible()
  const sizes = () => view.locator('table').first().locator('th').evaluateAll((cells) => cells.map((cell) => Math.round(cell.getBoundingClientRect().width)))
  const [narrow, wide] = await sizes()
  // 10%는 96px보다 좁아서 96px로 그린다.
  expect(narrow).toBeGreaterThanOrEqual(95)
  expect(narrow).toBeLessThanOrEqual(98)
  expect(wide).toBeGreaterThan(450)
  // - 개수가 모두 같은 표에는 너비가 없다.
  await expect(view.locator('table').nth(1).locator('colgroup')).toHaveCount(0)
  await expect(view.locator('table').nth(1)).toHaveCSS('table-layout', 'auto')
  await page.setViewportSize({ width: 375, height: 800 })
  await expect(view.locator('table').first()).toHaveCSS('table-layout', 'auto')
})

test('표 밖의 편집을 되돌린 뒤 같은 칸을 다시 눌러도 쓴 글이 본문에 들어간다', async ({ page }) => {
  await open(page)
  await caretAt(editor(page), 3)
  await typeText(page, '!')
  await at(page, 2, 1).click()
  await page.keyboard.press(`${MOD}+z`)
  expect(await docOf(editor(page))).toBe(DOC)
  await expect(input(page)).toHaveCount(0)
  await at(page, 2, 1).click()
  await page.keyboard.type('!')
  await leave(page)
  expect(await docOf(editor(page))).toBe(DOC.replace('DNS ', 'DNS! '))
})

test('본문 끝의 표는 열어 보고 Esc로 나가도 원문이 같고, Tab으로 나간 편집은 한 번에 되돌아온다', async ({ page }) => {
  const doc = '앞 글\n\n| a |\n| - |\n| 1 |'
  await open(page, doc)
  await at(page, 2, 1).click()
  await leave(page)
  expect(await docOf(editor(page))).toBe(doc)
  await expect(input(page)).toHaveCount(0)
  await expect(editor(page)).toBeFocused()
  await at(page, 2, 1).click()
  await page.keyboard.type('2')
  await page.keyboard.press('Tab')
  expect(await docOf(editor(page))).toBe('앞 글\n\n| a |\n| - |\n| 12 |\n')
  await page.keyboard.press(`${MOD}+z`)
  expect(await docOf(editor(page))).toBe(doc)
})

test('본문 맨 앞의 표에서 위로 나가면 빈 줄에서 이어 쓰고 입력 칸이 남지 않는다', async ({ page }) => {
  const doc = '| a |\n| - |\n| 1 |\n\n끝'
  await open(page, doc)
  for (const typed of ['', 'b']) {
    await at(page, 1, 1).click()
    await page.keyboard.type(typed)
    await page.keyboard.press('Shift+Tab')
    await expect(input(page)).toHaveCount(0)
    await expect(editor(page)).toBeFocused()
    await page.keyboard.type('앞')
    expect(await docOf(editor(page))).toBe(`앞\n${doc.replace('| a', `| a${typed}`)}`)
    await setDoc(editor(page), doc)
  }
})

test('원문 보기에서 맨 앞에 쓰거나 열을 더하는 동안 원문 보기가 풀리지 않는다', async ({ page }) => {
  await open(page, 'a | b\n--- | ---\n1 | 2\n\n끝')
  await at(page, 1, 1).click()
  await tools(page).getByRole('button', { name: '원문 보기' }).click()
  await caretAt(editor(page), 0)
  await page.keyboard.type('| ')
  await expect(box(page)).toHaveCount(0)
  await page.keyboard.press('End')
  await page.keyboard.type(' | c |')
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('End')
  await page.keyboard.type(' | --- |')
  expect(await docOf(editor(page))).toBe('| a | b | c |\n--- | --- | --- |\n1 | 2\n\n끝')
  await caretAt(editor(page), (await docOf(editor(page))).length)
  await expect(box(page).locator('tr').first().locator('th')).toHaveCount(3)
})

test('최대 글자 수에서도 쓰던 글이 사라지지 않고 표에서 나갈 수 있다', async ({ page }) => {
  const MAX = 200_000
  const tail = '\n\n| a |\n| - |\n| 1 |'
  const full = (room: number) => {
    const line = `${'가'.repeat(99)}\n`
    return line.repeat(3000).slice(0, MAX - room - tail.length) + tail
  }
  await open(page, full(10))
  await at(page, 2, 1).click()
  await page.keyboard.type('12345678')
  // 쓰던 8자와 새 행(5자)을 더하면 넘는다. 행을 더하지 않고 알린다.
  await page.locator('.cm-lp-tableadd-row').evaluate((button: HTMLElement) => button.click())
  await expect(box(page).locator('tr')).toHaveCount(2)
  await leave(page)
  expect(await docOf(editor(page))).toBe(full(10).replace('| 1 |', '| 112345678 |'))
  await setDoc(editor(page), full(0))
  await at(page, 2, 1).click()
  // 한도에서 조합한 글자는 칸에 남지 않는다.
  const keys = await ime(page)
  await keys.compose('하')
  await keys.commit('하')
  await expect(input(page)).toHaveValue('1')
  await page.keyboard.press('Tab')
  await expect(input(page)).toHaveCount(0)
  expect(await docOf(editor(page))).toBe(full(0))
})

test('긴 표를 키보드로 올라가도 고치는 칸이 저장 막대에 가리지 않는다', async ({ page }) => {
  await open(page, `| a |\n| - |\n${Array.from({ length: 60 }, (_, i) => `| ${i} |`).join('\n')}\n\n끝`)
  await at(page, 61, 1).click()
  for (let i = 0; i < 30; i += 1) await page.keyboard.press('Shift+Tab')
  const top = (await input(page).boundingBox())!.y
  const bar = (await tools(page).boundingBox())!
  expect(top).toBeGreaterThanOrEqual(bar.y + bar.height - 1)
})
