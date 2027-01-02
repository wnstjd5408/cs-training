import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import { goInApp } from './inApp.ts'
import { caretAt, caretOf, docOf, editor, inPreview, menu, previewOf, selectText, selectionMenu, setDoc, switchTo, tool, typeText, typeWithoutKeydown } from './liveEditor.ts'

// MEG-316 라이브 미리보기 편집기(CodeMirror 6). 가짜 API(VITE_API_MOCK=true)의 합성 운영자 계정으로 새 노트 화면에서 시험한다.
// 시험 이름의 「점검 n」은 후속 검토 문서의 E2E 점검 목록 번호, AC-n은 MEG-316의 완료 조건이다.
const PASSWORD = 'example-password'
const MOD = process.platform === 'darwin' ? 'Meta' : 'Control'

async function openNewNote(page: Page, width = 1280) {
  await page.setViewportSize({ width, height: 900 })
  await page.goto('/login')
  await page.getByLabel('이메일').fill('operator@example.test')
  await page.getByLabel('비밀번호').fill(PASSWORD)
  await page.getByRole('button', { name: '로그인' }).click()
  await expect(page).toHaveURL(/\/$/)
  await goInApp(page, '/admin/notes/new')
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('새 노트')
  await expect(editor(page)).toBeVisible()
}

const body = (page: Page) => editor(page)
const lines = (page: Page) => page.locator('.cm-lp-host .cm-line')

// 키를 누른 뒤 그 keydown의 기본 동작이 막혔는지 본다(헤드리스 브라우저는 주소창으로 포커스를 옮기지 않는다).
async function preventedOn(page: Page, key: string, run: () => Promise<void>): Promise<boolean> {
  await page.evaluate((k) => {
    const w = window as unknown as { __prevented?: boolean }
    w.__prevented = undefined
    const listener = (event: KeyboardEvent) => {
      if (event.key.toLowerCase() !== k) return
      w.__prevented = event.defaultPrevented
      document.removeEventListener('keydown', listener)
    }
    document.addEventListener('keydown', listener)
  }, key)
  await run()
  return page.evaluate(() => (window as unknown as { __prevented?: boolean }).__prevented === true)
}

test('MEG-322 AC-6 서식 버튼 줄이 없고, 글자를 고르면 서식 메뉴가 떠서 선택을 감싸고 줄 종류를 바꾼다', async ({ page }) => {
  await openNewNote(page)
  await expect(page.getByRole('group', { name: '서식' })).toHaveCount(0)
  await setDoc(body(page), 'x abc y')
  // 고른 글자가 없으면 메뉴도 없다
  await expect(selectionMenu(page)).toHaveCount(0)
  await selectText(body(page), 'abc')
  await expect(selectionMenu(page)).toBeVisible()
  await expect(selectionMenu(page).getByRole('button')).toHaveCount(6)
  await expect(tool(page, '굵게')).toHaveAttribute('aria-pressed', 'false')
  await tool(page, '굵게').click()
  expect(await docOf(body(page))).toBe('x **abc** y')
  await expect(body(page)).toBeFocused()
  await expect(tool(page, '굵게')).toHaveAttribute('aria-pressed', 'true')
  // 줄 종류: 지금은 「텍스트」, 「제목 2」를 고르면 줄 앞에 ## 가 붙는다
  const lineButton = selectionMenu(page).getByRole('button', { name: /^텍스트/ })
  await lineButton.click()
  await expect(selectionMenu(page).getByRole('menuitemradio', { name: /텍스트/ })).toHaveAttribute('aria-checked', 'true')
  await selectionMenu(page).getByRole('menuitemradio', { name: /^제목 2/ }).click()
  expect(await docOf(body(page))).toBe('## x **abc** y')
  // 제목에서 글머리 목록으로 바꾸면 ## 를 떼고 - 를 붙인다
  await selectText(body(page), 'x')
  await selectionMenu(page).getByRole('button', { name: /^제목 2/ }).click()
  await selectionMenu(page).getByRole('menuitemradio', { name: /^글머리 목록/ }).click()
  expect(await docOf(body(page))).toBe('- x **abc** y')
})

test('AC-1·AC-4 점검 6 글자 서식 단축키', async ({ page }) => {
  await openNewNote(page)
  await setDoc(body(page), 'abc')
  await selectText(body(page), 'abc')
  await page.keyboard.press(`${MOD}+b`)
  expect(await docOf(body(page))).toBe('**abc**')
  await selectText(body(page), 'abc')
  await page.keyboard.press(`${MOD}+i`)
  expect(await docOf(body(page))).toBe('***abc***')
  await setDoc(body(page), 'print')
  await selectText(body(page), 'print')
  await page.keyboard.press(`${MOD}+e`)
  expect(await docOf(body(page))).toBe('`print`')
  await setDoc(body(page), 'old')
  await selectText(body(page), 'old')
  await page.keyboard.press(`${MOD}+Shift+s`)
  expect(await docOf(body(page))).toBe('~~old~~')
  await setDoc(body(page), 'abc')
  await selectText(body(page), 'abc')
  await page.keyboard.press(`${MOD}+k`)
  expect(await docOf(body(page))).toBe('[abc](주소)')
  await expect(body(page)).toBeFocused()
})

test('AC-4 편집 칸 안에서만 Ctrl+E·Ctrl+K·Ctrl+Shift+S 기본 동작을 막는다', async ({ page }) => {
  await openNewNote(page)
  await setDoc(body(page), 'abc')
  expect(await preventedOn(page, 'k', () => page.keyboard.press(`${MOD}+k`))).toBe(true)
  expect(await preventedOn(page, 'e', () => page.keyboard.press(`${MOD}+e`))).toBe(true)
  expect(await preventedOn(page, 's', () => page.keyboard.press(`${MOD}+Shift+s`))).toBe(true)
  const title = page.getByRole('textbox', { name: '제목' })
  await title.fill('제목')
  await title.focus()
  expect(await preventedOn(page, 'k', () => page.keyboard.press(`${MOD}+k`))).toBe(false)
  await expect(title).toHaveValue('제목')
})

test('AC-1 점검 5 줄 처음에 기호를 치면 바로 서식이 된다', async ({ page }) => {
  await openNewNote(page)
  await body(page).click()
  for (const [typed, text] of [['## ', '제목 둘'], ['- ', '글머리'], ['1. ', '번호'], ['> ', '인용']] as const) {
    await typeText(page, typed)
    await typeText(page, text)
    await page.keyboard.press('Shift+Enter')
  }
  await typeText(page, '[]')
  await page.keyboard.press('Space')
  await typeText(page, '할 일')
  expect(await docOf(body(page))).toBe('## 제목 둘\n- 글머리\n1. 번호\n> 인용\n- [ ] 할 일')
  await expect(lines(page).nth(0)).toHaveClass(/cm-lp-h2/)
  await expect(lines(page).nth(0)).toHaveText('제목 둘')
  await expect(lines(page).nth(1)).toHaveText('• 글머리')
  await expect(lines(page).nth(2)).toHaveText('1. 번호')
  await expect(lines(page).nth(3)).toHaveClass(/cm-lp-quote/)
  await expect(lines(page).nth(3)).toHaveText('인용')
  await expect(lines(page).nth(4).getByRole('checkbox', { name: '할 일' })).toBeVisible()
  await expect(lines(page).nth(4)).toHaveText('할 일')
})

test('AC-2 점검 1·2 `/` 메뉴로 「제목 1」을 고르면 그 줄이 바로 제목 모양이 된다', async ({ page }) => {
  await openNewNote(page)
  await body(page).click()
  await expect(page.locator('.cm-lp-hinted')).toHaveAttribute('data-hint', "'/'를 눌러 서식 고르기")
  await typeText(page, '글자 /')
  await expect(menu(page)).toHaveCount(0)
  await page.keyboard.press('Enter')
  await typeText(page, '/')
  await expect(menu(page).getByRole('option')).toHaveCount(15)
  await expect(menu(page).getByRole('option').first()).toHaveAttribute('aria-selected', 'true')
  await expect(menu(page).getByRole('option').first()).toContainText('# 띄어쓰기')
  await page.keyboard.press('Enter')
  expect(await docOf(body(page))).toBe('글자 /\n# ')
  await expect(lines(page).nth(1)).toHaveClass(/cm-lp-h1/)
  await expect(lines(page).nth(1)).not.toContainText('#')
  await expect(lines(page).nth(1)).toHaveAttribute('data-hint', '제목 1')
  await typeText(page, '큰 제목')
  await expect(lines(page).nth(1)).toHaveText('큰 제목')
})

// MEG-396: 한글 조합 중에는 장식을 다시 그리지 않으므로 안내 문구는 따로 숨긴다. 조합은 Chromium의 입력기 명령으로 흉내 낸다.
for (const { name, start, hint } of [
  { name: '빈 줄', start: '', hint: "'/'를 눌러 서식 고르기" },
  { name: '빈 제목 줄', start: '# ', hint: '제목 1' },
]) {
  test(`MEG-396 한글 조합 중에는 ${name}의 안내 문구가 글자와 겹치지 않는다`, async ({ page, browserName }) => {
    test.skip(browserName !== 'chromium', '입력기 명령(CDP)은 Chromium에만 있다')
    await openNewNote(page)
    await setDoc(body(page), start)
    const shownHint = () => lines(page).first().evaluate((el) => {
      const style = getComputedStyle(el, '::before')
      return style.display === 'none' || style.content === 'none' ? null : el.getAttribute('data-hint')
    })
    await expect.poll(shownHint).toBe(hint)
    const ime = await page.context().newCDPSession(page)
    const compose = (text: string) => ime.send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length })
    // 조합을 지워 취소하면 안내가 돌아온다
    await compose('ㅅ')
    await expect.poll(() => docOf(body(page))).toBe(`${start}ㅅ`)
    expect(await shownHint()).toBeNull()
    await compose('')
    await expect.poll(() => docOf(body(page))).toBe(start)
    await expect.poll(shownHint).toBe(hint)
    // 여러 글자를 이어서 조합해도 겹치지 않고 원문이 그대로 들어간다
    for (const [done, steps] of [['', ['ㅅ', '사']], ['사', ['ㄹ', '라', '랑']], ['사랑', ['ㅎ', '해']]] as const) {
      for (const step of steps) {
        await compose(step)
        await expect.poll(() => docOf(body(page))).toBe(`${start}${done}${step}`)
        expect(await shownHint()).toBeNull()
      }
      await ime.send('Input.insertText', { text: steps[steps.length - 1] })
    }
    await expect.poll(() => docOf(body(page))).toBe(`${start}사랑해`)
    await expect(lines(page).first()).not.toHaveClass(/cm-lp-hinted/)
    await expect(lines(page).first()).toHaveText('사랑해')
  })
}

test('MEG-396 조합 중에도 커서가 없는 빈 제목 줄의 안내는 그대로 보이고, 확정하면 숨김이 풀린다', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', '입력기 명령(CDP)은 Chromium에만 있다')
  await openNewNote(page)
  await setDoc(body(page), '# \n\n본문')
  await body(page).press('Control+End')
  const headingHint = () => lines(page).first().evaluate((el) => {
    const style = getComputedStyle(el, '::before')
    return style.content === 'none' ? null : el.getAttribute('data-hint')
  })
  const composing = page.locator('.cm-lp-composing')
  await expect.poll(headingHint).toBe('제목 1')
  const ime = await page.context().newCDPSession(page)
  await ime.send('Input.imeSetComposition', { text: '사', selectionStart: 1, selectionEnd: 1 })
  await expect.poll(() => docOf(body(page))).toBe('# \n\n본문사')
  await expect(composing).toHaveCount(1)
  expect(await headingHint()).toBe('제목 1')
  await ime.send('Input.insertText', { text: '사' })
  await expect(composing).toHaveCount(0)
  expect(await docOf(body(page))).toBe('# \n\n본문사')
  expect(await headingHint()).toBe('제목 1')
})

test('AC-1 점검 3 메뉴 항목마다 원문이 맞게 들어간다', async ({ page }) => {
  await openNewNote(page)
  const cases: Array<[string, string]> = [
    ['제목 2', '## '], ['제목 3', '### '], ['할 일 목록', '- [ ] '], ['글머리 목록', '- '], ['번호 목록', '1. '], ['인용', '> '],
    ['코드 블록', '```\n\n```'], ['표', '| 열 1 | 열 2 |\n| --- | --- |\n|  |  |'], ['구분선', '---\n'],
    ['굵게', '****'], ['기울임', '**'], ['인라인 코드', '``'], ['취소선', '~~~~'], ['링크', '[링크 글자](주소)'],
  ]
  for (const [name, expected] of cases) {
    await setDoc(body(page), '')
    await typeText(page, '/')
    await menu(page).getByRole('option', { name: new RegExp(`^${name}`) }).click()
    // 「코드 블록」은 언어 목록으로 이어진다(MEG-315 D8). 「언어 없음」을 고르면 언어 없는 블록이다.
    if (name === '코드 블록') await page.getByRole('listbox', { name: '코드 블록 언어' }).getByRole('option', { name: /^언어 없음/ }).click()
    expect(await docOf(body(page)), name).toBe(expected)
  }
})

test('점검 4 `/` 뒤 글자로 좁히고, 맞는 항목이 없거나 Esc면 메뉴만 닫힌다', async ({ page }) => {
  await openNewNote(page)
  await body(page).click()
  await typeText(page, '/표')
  await expect(menu(page).getByRole('option')).toHaveCount(1)
  await expect(menu(page).getByRole('option')).toContainText('표')
  await page.keyboard.press('Backspace')
  await typeText(page, 'h2')
  await expect(menu(page).getByRole('option')).toHaveCount(1)
  await expect(menu(page).getByRole('option')).toContainText('제목 2')
  await setDoc(body(page), '')
  await typeText(page, '/목록')
  await expect(menu(page).getByRole('option')).toHaveCount(3)
  await setDoc(body(page), '')
  await typeText(page, '/없는')
  await expect(menu(page)).toHaveCount(0)
  await setDoc(body(page), '')
  await typeText(page, '/')
  await expect(menu(page)).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(menu(page)).toHaveCount(0)
  expect(await docOf(body(page))).toBe('/')
})

test('점검 7 줄 처음 Backspace는 서식을 풀고, Home 뒤에 친 글자는 기호 뒤에 들어간다', async ({ page }) => {
  await openNewNote(page)
  await setDoc(body(page), '# 제목')
  await page.keyboard.press('Home')
  expect(await caretOf(body(page))).toBe(2)
  await typeText(page, 'X')
  expect(await docOf(body(page))).toBe('# X제목')
  await page.keyboard.press('Backspace')
  await page.keyboard.press('Backspace')
  expect(await docOf(body(page))).toBe('제목')
  await setDoc(body(page), '- [ ] 할 일')
  await caretAt(body(page), 6)
  await page.keyboard.press('Backspace')
  expect(await docOf(body(page))).toBe('할 일')
})

test('AC-1 점검 8 목록·할 일 이어쓰기와 끝내기, Ctrl+Enter 체크', async ({ page }) => {
  await openNewNote(page)
  await body(page).click()
  await typeText(page, '- 사과')
  await page.keyboard.press('Enter')
  expect(await docOf(body(page))).toBe('- 사과\n- ')
  await page.keyboard.press('Enter')
  expect(await docOf(body(page))).toBe('- 사과\n')
  // D-074: 들여쓴 빈 항목에서도 Enter는 목록을 끝낸다.
  await setDoc(body(page), '- 사과\n  - ')
  await page.keyboard.press('Enter')
  expect(await docOf(body(page))).toBe('- 사과\n')
  // 할 일은 할 일로 잇는다(MEG-316, D-074 변경).
  await setDoc(body(page), '- [ ] 우유')
  await page.keyboard.press('Enter')
  expect(await docOf(body(page))).toBe('- [ ] 우유\n- [ ] ')
  await page.keyboard.press('Enter')
  expect(await docOf(body(page))).toBe('- [ ] 우유\n')
  await caretAt(body(page), 3)
  await page.keyboard.press(`${MOD}+Enter`)
  expect(await docOf(body(page))).toBe('- [x] 우유\n')
  await expect(page.locator('.cm-lp-done')).toHaveText('우유')
  await page.getByRole('checkbox', { name: '완료한 할 일' }).click()
  expect(await docOf(body(page))).toBe('- [ ] 우유\n')
})

test('AC-6 점검 9 Tab은 들여쓰고 Shift+Tab은 내어쓰며, Esc 다음 Tab은 편집기 밖으로 나간다', async ({ page }) => {
  await openNewNote(page)
  await setDoc(body(page), '- 하위')
  await page.keyboard.press('Tab')
  expect(await docOf(body(page))).toBe('  - 하위')
  await page.keyboard.press('Shift+Tab')
  expect(await docOf(body(page))).toBe('- 하위')
  // 새 노트 화면은 편집 칸 뒤에 포커스 받을 곳이 없다(MEG-322: 저장·취소가 위쪽 막대로 감). 헤드리스 Firefox는 문서 끝에서 Tab을
  // 눌러도 포커스를 그대로 두므로, 앞 칸으로 나가는 Shift+Tab으로 Esc 다음 탭 이동이 편집기 밖으로 나가는지 본다.
  await page.keyboard.press('Escape')
  await page.keyboard.press('Shift+Tab')
  await expect(body(page)).not.toBeFocused()
  expect(await docOf(body(page))).toBe('- 하위')
  await expect(page.getByText('Esc를 누르면 표에서 나가고, 한 번 더 누른 뒤 Tab을 누르면 편집기에서 나가요.', { exact: false })).toBeVisible()
})

test('MEG-335 번호 목록: Enter·Tab·Shift+Tab·종류 바꾸기가 학습자 화면과 같은 번호와 단계를 만들고 한 번에 되돌아간다', async ({ page }) => {
  await openNewNote(page)
  await setDoc(body(page), '1. 가\n2. 나\n3. 다')
  // AC-1 가운데에서 Enter
  await caretAt(body(page), '1. 가'.length)
  await page.keyboard.press('Enter')
  await typeText(page, '새')
  expect(await docOf(body(page))).toBe('1. 가\n2. 새\n3. 나\n4. 다')
  await inPreview(page, (learner) => expect(learner.locator('ol > li')).toHaveText(['가', '새', '나', '다']))
  // AC-2 Tab은 하위 목록이 되고, 더 눌러도 그대로다
  await page.keyboard.press('Tab')
  const nested = '1. 가\n   1. 새\n2. 나\n3. 다'
  expect(await docOf(body(page))).toBe(nested)
  expect(await caretOf(body(page))).toBe('1. 가\n   1. 새'.length)
  await inPreview(page, (learner) => expect(learner.locator('ol ol > li')).toHaveText(['새']))
  await page.keyboard.press('Tab')
  expect(await docOf(body(page))).toBe(nested)
  // AC-4 되돌리기 한 번
  await page.keyboard.press(`${MOD}+z`)
  expect(await docOf(body(page))).toBe('1. 가\n2. 새\n3. 나\n4. 다')
  await page.keyboard.press('Tab')
  await page.keyboard.press('Shift+Tab')
  expect(await docOf(body(page))).toBe('1. 가\n2. 새\n3. 나\n4. 다')
  // AC-3 하위 항목이 있는 글머리 목록을 통째로 번호 목록으로
  const bullets = '- 가\n  - 나\n  - 다\n- 라'
  await setDoc(body(page), bullets)
  await selectText(body(page), bullets)
  await selectionMenu(page).getByRole('button', { name: /^글머리 목록/ }).click()
  await selectionMenu(page).getByRole('menuitemradio', { name: /^번호 목록/ }).click()
  expect(await docOf(body(page))).toBe('1. 가\n   1. 나\n   2. 다\n2. 라')
  await inPreview(page, (learner) => expect(learner.locator('ol ol > li')).toHaveText(['나', '다']))
  await page.keyboard.press(`${MOD}+z`)
  expect(await docOf(body(page))).toBe(bullets)
})

test('MEG-335 AC-4 번호를 다시 매긴 Enter·Shift+Tab·Backspace도 Ctrl+Z 한 번에 되돌아간다', async ({ page }) => {
  await openNewNote(page)
  for (const { doc, caret, key, next } of [
    { doc: '1. 가\n2. 나\n3. 다', caret: '1. 가', key: 'Enter', next: '1. 가\n2. \n3. 나\n4. 다' },
    { doc: '1. 가\n   1. 나\n2. 다', caret: '1. 가\n   1. 나', key: 'Shift+Tab', next: '1. 가\n2. 나\n3. 다' },
    { doc: '1. 가\n2. 나\n3. 다', caret: '1. 가\n2. ', key: 'Backspace', next: '1. 가\n나\n2. 다' },
  ]) {
    await setDoc(body(page), doc)
    await caretAt(body(page), caret.length)
    await page.keyboard.press(key)
    expect(await docOf(body(page)), key).toBe(next)
    await page.keyboard.press(`${MOD}+z`)
    expect(await docOf(body(page)), `${key} 되돌리기`).toBe(doc)
  }
})

test('MEG-341 `1` + 띄어쓰기는 번호 목록이 되고 Ctrl+Z 한 번에 `1 `로 돌아간다', async ({ page, browserName }) => {
  await openNewNote(page)
  const press = async (text: string) => {
    await typeText(page, text)
    await page.keyboard.press('Space')
  }
  // AC-1 목록이 되고 Enter로 이어진다
  await setDoc(body(page), '')
  await press('1')
  expect(await docOf(body(page))).toBe('1. ')
  await typeText(page, '가')
  await page.keyboard.press('Enter')
  await typeText(page, '나')
  expect(await docOf(body(page))).toBe('1. 가\n2. 나')
  await inPreview(page, (learner) => expect(learner.locator('ol > li')).toHaveText(['가', '나']))
  // AC-2 되돌리면 띄어쓰기가 남고, 이어 쓴 글은 문장이다
  await setDoc(body(page), '')
  await press('1')
  await page.keyboard.press(`${MOD}+z`)
  expect(await docOf(body(page))).toBe('1 ')
  expect(await caretOf(body(page))).toBe(2)
  await typeText(page, '단계')
  await page.keyboard.press('Space')
  expect(await docOf(body(page))).toBe('1 단계 ')
  await inPreview(page, (learner) => expect(learner.locator('ol')).toHaveCount(0))
  // AC-3 다른 숫자, 뒤에 글자가 있는 줄, 코드 안, 붙여넣기
  for (const digits of ['2', '10', '2026']) {
    await setDoc(body(page), '')
    await press(digits)
    expect(await docOf(body(page))).toBe(`${digits} `)
  }
  await setDoc(body(page), '1단계')
  await caretAt(body(page), 1)
  await page.keyboard.press('Space')
  expect(await docOf(body(page))).toBe('1 단계')
  await setDoc(body(page), '```\n\n```')
  await caretAt(body(page), 4)
  await press('1')
  expect(await docOf(body(page))).toBe('```\n1 \n```')
  // Firefox는 시험이 만든 붙여넣기 이벤트에 글자를 싣지 않아 확인할 수 없다.
  if (browserName === 'firefox') return
  await setDoc(body(page), '')
  await body(page).evaluate((element) => {
    const data = new DataTransfer()
    data.setData('text/plain', '1 ')
    element.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
  })
  expect(await docOf(body(page))).toBe('1 ')
})

test('MEG-343 하위 번호는 편집기와 학습자 화면에서 1. → a. → i.로 보이고 원문은 숫자 그대로다', async ({ page }) => {
  await openNewNote(page)
  const numbers = page.locator('.cm-lp-host .cm-lp-num')
  // 6단계 번호, 3에서 시작하는 하위 목록, 문단에 바로 붙어 글자로 읽히는 `2.`, 글머리 안의 번호(글머리는 세지 않음), `1)` 형식
  const doc = [
    '1. 가', '   1. 나', '   1. 다', '      1. 라', '      2. 마', '         1. 바', '            1. 사',
    '2. 아', '', '   3. 자', '   4. 차', '5. 글', '   2. 문단에 붙음',
    '- 카', '  1. 타', '     1. 파', '     2. 하',
    '1) 괄', '   1) 호',
  ].join('\n')
  await setDoc(body(page), doc)
  // AC-1 원문 숫자는 그대로, 하위 단계만 글자로 보인다. 원문이 1. 1.이어도 차례로 센다(a. b.)
  await expect(numbers).toHaveText(['a.', 'b.', 'i.', 'ii.', 'a.', 'c.', 'd.', 'a.', 'b.', 'a.'])
  expect(await docOf(body(page))).toBe(doc)
  // AC-4 1단계와 4단계 번호는 원문 그대로, 글머리는 지금 모양 그대로다
  await expect(lines(page).nth(0)).toHaveText('1. 가')
  await expect(lines(page).nth(5)).toHaveText('         1. 바')
  // 학습자 화면이 문단 글자로 읽는 번호는 편집기도 숫자 그대로다
  await expect(lines(page).nth(12)).toHaveText('   2. 문단에 붙음')
  await expect(page.locator('.cm-lp-host .cm-lp-bullet')).toHaveCount(1)
  // 결정 ③ 커서가 하위 번호 줄에 있어도 글자 그대로다
  await caretAt(body(page), doc.indexOf('다') + 1)
  await expect(lines(page).nth(2)).toHaveText('   b. 다')
  // 결정 ③ 숨긴 숫자 사이(`1`과 `.`)로 커서가 들어가지 않는다. 글 앞에서 ←를 두 번 누르면 기호를 한 번에 건너 줄 앞 공백으로 간다
  const dataLine = doc.indexOf('   1. 다')
  await caretAt(body(page), dataLine + '   1. '.length)
  await page.keyboard.press('ArrowLeft')
  expect(await caretOf(body(page))).toBe(dataLine + '   1.'.length)
  await page.keyboard.press('ArrowLeft')
  expect(await caretOf(body(page))).toBe(dataLine + '   '.length)
  await page.keyboard.press('ArrowRight')
  expect(await caretOf(body(page))).toBe(dataLine + '   1.'.length)
  // 기호 바로 뒤에서 Backspace는 숫자 하나가 아니라 기호를 통째로 지운다
  await page.keyboard.press('Backspace')
  expect((await docOf(body(page))).split('\n')[2]).toBe('    다')
  await setDoc(body(page), doc)
  // AC-2 학습자 화면의 번호 모양이 같다(항목 글자와 번호 모양을 짝지어 본다)
  const learnerMarks = () => previewOf(page).locator('[data-note-body]').evaluate((root) => [...root.querySelectorAll('ol > li')].map((li) => {
    const list = li.parentElement as HTMLOListElement
    const ordinal = list.start + [...list.children].indexOf(li)
    return `${li.querySelector(':scope > p')?.textContent?.replace(/\s+/g, ' ')} ${getComputedStyle(li).listStyleType} ${ordinal}`
  }))
  await inPreview(page, () => expect.poll(learnerMarks).toEqual([
    '가 decimal 1', '나 lower-alpha 1', '다 lower-alpha 2', '라 lower-roman 1', '마 lower-roman 2', '바 decimal 1', '사 lower-alpha 1',
    '아 decimal 2', '자 lower-alpha 3', '차 lower-alpha 4', '글 2. 문단에 붙음 decimal 3',
    '타 decimal 1', '파 lower-alpha 1', '하 lower-alpha 2',
    '괄 decimal 1', '호 lower-alpha 1',
  ]))
  // 인용 안 목록도 같은 모양이다. 인용 바깥 번호 목록의 단계도 센다
  await setDoc(body(page), '> 1. 가\n>    1. 나\n>       1. 다\n\n1. 라\n   > 1. 마')
  await expect(numbers).toHaveText(['a.', 'i.', 'a.'])
  await inPreview(page, (learner) => expect.poll(() => learner.locator('[data-note-body] blockquote li').evaluateAll((items) => items.map((li) => getComputedStyle(li).listStyleType)))
    .toEqual(['decimal', 'lower-alpha', 'lower-roman', 'lower-alpha']))
  // AC-3 Enter·Tab·Shift+Tab·종류 바꾸기 뒤에도 단계에 맞게 바뀐다
  await setDoc(body(page), '1. 가\n   1. 나\n   2. 다')
  await caretAt(body(page), '1. 가\n   1. 나'.length)
  await page.keyboard.press('Enter')
  await typeText(page, '새')
  expect(await docOf(body(page))).toBe('1. 가\n   1. 나\n   2. 새\n   3. 다')
  await expect(numbers).toHaveText(['a.', 'b.', 'c.'])
  await page.keyboard.press('Tab')
  expect(await docOf(body(page))).toBe('1. 가\n   1. 나\n      1. 새\n   2. 다')
  await expect(numbers).toHaveText(['a.', 'i.', 'b.'])
  await page.keyboard.press('Shift+Tab')
  await expect(numbers).toHaveText(['a.', 'b.', 'c.'])
  const bullets = '- 가\n  - 나\n  - 다'
  await setDoc(body(page), bullets)
  await expect(numbers).toHaveCount(0)
  await selectText(body(page), bullets)
  await selectionMenu(page).getByRole('button', { name: /^글머리 목록/ }).click()
  await selectionMenu(page).getByRole('menuitemradio', { name: /^번호 목록/ }).click()
  expect(await docOf(body(page))).toBe('1. 가\n   1. 나\n   2. 다')
  await expect(numbers).toHaveText(['a.', 'b.'])
  await inPreview(page, (learner) => expect(learner.locator('ol ol > li').first()).toHaveCSS('list-style-type', 'lower-alpha'))
})

test('AC-4 점검 10 메뉴·단축키·기호 치기로 바꾼 서식을 Ctrl+Z로 하나씩 되돌린다', async ({ page }) => {
  await openNewNote(page)
  await body(page).click()
  await typeText(page, 'abc')
  await selectText(body(page), 'abc')
  await tool(page, '굵게').click()
  expect(await docOf(body(page))).toBe('**abc**')
  await page.keyboard.press(`${MOD}+z`)
  expect(await docOf(body(page))).toBe('abc')
  await setDoc(body(page), 'abc\n')
  await typeText(page, '/표')
  await page.keyboard.press('Enter')
  expect(await docOf(body(page))).toBe('abc\n\n| 열 1 | 열 2 |\n| --- | --- |\n|  |  |')
  await page.keyboard.press(`${MOD}+z`)
  expect(await docOf(body(page))).toBe('abc\n/표')
  await setDoc(body(page), '')
  await typeText(page, '[]')
  await page.keyboard.press('Space')
  expect(await docOf(body(page))).toBe('- [ ] ')
  await page.keyboard.press(`${MOD}+z`)
  expect(await docOf(body(page))).toBe('[]')
})

test('AC-9 본문이 비면 저장하지 않고 필수 입력을 알린다', async ({ page }) => {
  await openNewNote(page)
  await page.getByRole('textbox', { name: '제목' }).fill('합성 제목')
  await page.getByLabel('작성일').fill('2026-11-27')
  await page.getByRole('button', { name: '저장' }).click()
  await expect(page.getByText('제목, 작성일, 본문을 입력해 주세요.')).toBeVisible()
  await expect(page).toHaveURL(/\/admin\/notes\/new$/)
  await expect(body(page)).toHaveAttribute('aria-required', 'true')
})

test('AC-9 최대 글자 수를 넘는 명령과 입력은 원문을 바꾸지 않고 안내한다', async ({ page }) => {
  await openNewNote(page)
  const full = 'a'.repeat(200_000 - 2)
  await setDoc(body(page), full)
  await selectText(body(page), 'a')
  await tool(page, '굵게').click()
  await expect(page.getByText('최대 200,000자를 넘어서 이 서식을 넣지 못했어요.')).toBeVisible()
  expect((await docOf(body(page))).length).toBe(full.length)
  await caretAt(body(page), full.length)
  await typeText(page, 'bcd')
  expect((await docOf(body(page))).length).toBe(200_000)
})

test('리뷰 반영: 조합을 확정하며 줄바꿈하는 Enter(Windows 한글)도 목록을 잇고 메뉴 항목을 고른다', async ({ page }) => {
  await openNewNote(page)
  await setDoc(body(page), '- 사과')
  expect(await typeWithoutKeydown(body(page), '\n')).toBe(true)
  expect(await docOf(body(page))).toBe('- 사과\n- ')
  await setDoc(body(page), '')
  await typeText(page, '/표')
  await expect(menu(page)).toBeVisible()
  expect(await typeWithoutKeydown(body(page), '\n')).toBe(true)
  expect(await docOf(body(page))).toBe('| 열 1 | 열 2 |\n| --- | --- |\n|  |  |')
})

test('메뉴가 열려 있어도 Shift+Enter는 일반 줄바꿈이고, 편집 칸 밖을 누르면 메뉴만 닫힌다', async ({ page }) => {
  await openNewNote(page)
  await body(page).click()
  await typeText(page, '/')
  await expect(menu(page)).toBeVisible()
  await page.keyboard.press('Shift+Enter')
  expect(await docOf(body(page))).toBe('/\n')
  await typeText(page, '/')
  await expect(menu(page)).toBeVisible()
  await page.getByRole('textbox', { name: '제목' }).click()
  await expect(menu(page)).toHaveCount(0)
  expect(await docOf(body(page))).toBe('/\n/')
})

test('MEG-432 R7 늘 편집에서 시작하고, 미리보기로 바꾸면 편집 칸이 숨고 학습자 렌더러로 그린다', async ({ page }) => {
  await openNewNote(page)
  await expect(page.getByRole('radio', { name: '편집', exact: true })).toBeChecked()
  await expect(previewOf(page)).toBeHidden()
  await setDoc(body(page), '## 소제목\n\n**굵게**')
  await switchTo(page, '미리보기')
  await expect(page.getByRole('radio', { name: '미리보기', exact: true })).toBeFocused()
  await expect(previewOf(page).locator('[data-note-body]')).toBeVisible()
  await expect(previewOf(page).getByRole('heading', { name: '소제목' })).toBeVisible()
  await expect(previewOf(page).locator('strong')).toHaveText('굵게')
  await expect(body(page)).toBeHidden()
  await expect(page.getByLabel('제목')).toBeHidden()
})

test('AC-9 편집기를 불러오는 동안 안내를 보이고, 불러오지 못하면 다시 시도할 수 있다', async ({ page }) => {
  let fail = true
  await page.route('**/src/operator/editor/LiveEditor.tsx*', async (route) => {
    if (fail) return route.abort()
    return route.continue()
  })
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.goto('/login')
  await page.getByLabel('이메일').fill('operator@example.test')
  await page.getByLabel('비밀번호').fill(PASSWORD)
  await page.getByRole('button', { name: '로그인' }).click()
  await expect(page).toHaveURL(/\/$/)
  await goInApp(page, '/admin/notes/new')
  const alert = page.getByRole('alert').filter({ hasText: '편집기를 불러오지 못했어요. 저장된 본문은 그대로예요.' })
  await expect(alert).toBeVisible()
  fail = false
  await alert.getByRole('button', { name: '다시 시도' }).click()
  await expect(body(page)).toBeVisible()
})

test('AC-1 사전 설명에도 같은 편집기가 있고 미리보기는 간결한 모양이다(MEG-432 AC-4)', async ({ page }) => {
  await openNewNote(page, 1400)
  await goInApp(page, '/admin/glossary/new')
  const description = editor(page, '설명')
  await expect(description).toBeVisible()
  // 서식 버튼 줄은 사전 설명에도 없다(MEG-322)
  await expect(page.getByRole('group', { name: '서식' })).toHaveCount(0)
  await setDoc(description, 'abc')
  await selectText(description, 'abc')
  await page.keyboard.press(`${MOD}+b`)
  expect(await docOf(description)).toBe('**abc**')
  // `1` + 띄어쓰기도 같다(MEG-341)
  await setDoc(description, '')
  await typeText(page, '1')
  await page.keyboard.press('Space')
  expect(await docOf(description)).toBe('1. ')
  await setDoc(description, '**abc**')
  // 설명 칸만 미리보기로 바뀌고 다른 칸과 저장은 그대로 쓴다
  await page.getByLabel('용어 이름', { exact: true }).fill('합성 용어')
  await caretAt(description, 2)
  await switchTo(page, '미리보기')
  const panel = previewOf(page)
  await expect(panel.getByText('사전 용어 링크는 나오지 않아서 학습자 화면과 조금 달라요.', { exact: false })).toBeVisible()
  await expect(panel.locator('strong')).toHaveText('abc')
  await expect(panel.locator('[data-note-body]')).toHaveCount(0)
  await expect(description).toBeHidden()
  await expect(page.getByLabel('용어 이름', { exact: true })).toBeVisible()
  await switchTo(page, '편집')
  expect(await docOf(description)).toBe('**abc**')
  expect(await caretOf(description)).toBe(2)
  // 설명이 비면 미리보기에서 저장해도 편집으로 돌아가 설명 칸에 포커스를 둔다
  await setDoc(description, '')
  await switchTo(page, '미리보기')
  await page.getByRole('button', { name: '저장', exact: true }).click()
  await expect(description).toBeFocused()
})

test('AC-7 375px에서 고른 글자 서식 메뉴가 화면 안에 뜬다', async ({ page }) => {
  await openNewNote(page, 375)
  await setDoc(body(page), '좁은 화면 글자')
  await selectText(body(page), '화면')
  const menuBox = (await selectionMenu(page).boundingBox())!
  expect(menuBox.x).toBeGreaterThanOrEqual(0)
  expect(menuBox.x + menuBox.width).toBeLessThanOrEqual(375)
  await setDoc(body(page), '')
  await body(page).click()
  await typeText(page, '/제목')
  await expect(menu(page).getByRole('option')).toHaveCount(3)
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
  expect(await docOf(body(page))).toBe('## ')
  await expect(page.getByText('줄 처음에 ## · - · [] 를 치거나', { exact: false })).toBeVisible()
})

test('코드 리뷰 반영: 둘째 줄 목록에서 Home은 기호 뒤로 가고, 들여쓴 목록 Backspace는 내어쓰며, `>글자`는 글자를 숨기지 않는다', async ({ page }) => {
  await openNewNote(page)
  await setDoc(body(page), 'a\n- b')
  await page.keyboard.press('Home')
  expect(await caretOf(body(page))).toBe(4)
  await page.keyboard.press('ArrowLeft')
  expect(await caretOf(body(page))).toBe(1)
  await setDoc(body(page), 'a\n  - b')
  await caretAt(body(page), 6)
  await page.keyboard.press('Backspace')
  expect(await docOf(body(page))).toBe('a\n- b')
  await setDoc(body(page), '>인용\n\n다음')
  await expect(lines(page).nth(0)).toContainText('인용')
})

test('MEG-322 리뷰 반영: 코드 블록에 닿는 선택에는 서식 메뉴가 뜨지 않고, 줄 종류 목록은 키보드로 고른다', async ({ page }) => {
  await openNewNote(page)
  await setDoc(body(page), '앞 글자\n\n```js\nconst a = 1\n```')
  await selectText(body(page), 'const')
  await expect(selectionMenu(page)).toHaveCount(0)
  await selectText(body(page), '앞')
  await expect(selectionMenu(page)).toBeVisible()
  // 줄 종류 버튼을 키보드로 열면 지금 항목으로 포커스가 가고, 아래·Enter로 고른다
  const lineButton = selectionMenu(page).getByRole('button', { name: /^텍스트/ })
  await lineButton.focus()
  await page.keyboard.press('Enter')
  await expect(selectionMenu(page).getByRole('menuitemradio', { name: /^텍스트/ })).toBeFocused()
  await page.keyboard.press('ArrowDown')
  await expect(selectionMenu(page).getByRole('menuitemradio', { name: /^제목 1/ })).toBeFocused()
  await page.keyboard.press('Enter')
  expect(await docOf(body(page))).toBe('# 앞 글자\n\n```js\nconst a = 1\n```')
})
