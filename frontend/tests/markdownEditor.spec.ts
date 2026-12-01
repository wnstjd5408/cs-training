import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import { goInApp } from './inApp.ts'

// MEG-225 운영자 마크다운 편집기. 가짜 API(VITE_API_MOCK=true)의 합성 운영자 계정으로 새 노트 화면에서 시험한다.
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
}

const body = (page: Page) => page.getByRole('textbox', { name: '본문' })
const tool = (page: Page, name: string) => page.getByRole('group', { name: '서식' }).getByRole('button', { name, exact: true })

async function select(page: Page, text: string) {
  await body(page).evaluate((el: HTMLTextAreaElement, needle) => {
    const start = el.value.indexOf(needle)
    el.focus()
    el.setSelectionRange(start, start + needle.length)
  }, text)
}

test('AC-1.1·AC-8.2 굵게 버튼은 선택을 감싸고, 버튼마다 Tab으로 포커스가 간다', async ({ page }) => {
  await openNewNote(page)
  await body(page).fill('x abc y')
  await select(page, 'abc')
  await tool(page, '굵게').click()
  await expect(body(page)).toHaveValue('x **abc** y')
  await expect(body(page)).toBeFocused()
  const names = await page.getByRole('group', { name: '서식' }).getByRole('button').allInnerTexts()
  expect(names).toHaveLength(12)
  await tool(page, '제목 1').focus()
  await page.keyboard.press('Tab')
  await expect(tool(page, '제목 2')).toBeFocused()
})

// 키를 누른 뒤 그 keydown의 기본 동작이 막혔는지 본다. 헤드리스 브라우저는 주소창으로 포커스를 옮기지 않으므로
// 화면 결과가 아니라 defaultPrevented로 판정한다. 실제 주소창 동작은 Phase 6 수동 확인이 맡는다.
async function preventedOn(page: Page, key: string, run: () => Promise<void>): Promise<boolean> {
  await page.evaluate((k) => {
    const w = window as unknown as { __prevented?: boolean }
    w.__prevented = undefined
    // 수정 키(Control·Meta)의 keydown이 먼저 오므로 once를 쓰지 않고, 찾는 키를 본 뒤에 직접 뗀다.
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

test('AC-2.1·AC-2.2 단축키는 버튼과 같은 결과다', async ({ page }) => {
  await openNewNote(page)
  await body(page).fill('abc')
  await select(page, 'abc')
  await page.keyboard.press(`${MOD}+b`)
  await expect(body(page)).toHaveValue('**abc**')
  await select(page, 'abc')
  await page.keyboard.press(`${MOD}+i`)
  await expect(body(page)).toHaveValue('***abc***')
  await select(page, 'abc')
  await page.keyboard.press(`${MOD}+i`)
  await select(page, 'abc')
  await page.keyboard.press(`${MOD}+k`)
  await expect(body(page)).toHaveValue('**[abc](주소)**')
  await select(page, '주소')
  await page.keyboard.press(`${MOD}+e`)
  await expect(body(page)).toHaveValue('**[abc](`주소`)**')
  await expect(body(page)).toBeFocused()
})

test('AC-2.3·AC-2.4 입력 칸 안에서만 Ctrl+E·Ctrl+K 기본 동작을 막는다', async ({ page }) => {
  await openNewNote(page)
  await body(page).fill('abc')
  await body(page).focus()
  expect(await preventedOn(page, 'k', () => page.keyboard.press(`${MOD}+k`))).toBe(true)
  expect(await preventedOn(page, 'e', () => page.keyboard.press(`${MOD}+e`))).toBe(true)
  const title = page.getByRole('textbox', { name: '제목' })
  await title.fill('제목')
  await title.focus()
  expect(await preventedOn(page, 'b', () => page.keyboard.press(`${MOD}+b`))).toBe(false)
  expect(await preventedOn(page, 'k', () => page.keyboard.press(`${MOD}+k`))).toBe(false)
  await expect(title).toHaveValue('제목')
})

test('AC-3.1·AC-3.4·AC-5.3 목록 이어쓰기와 되돌리기', async ({ page }) => {
  await openNewNote(page)
  await body(page).click()
  await page.keyboard.type('- 사과')
  await page.keyboard.press('Enter')
  await expect(body(page)).toHaveValue('- 사과\n- ')
  await page.keyboard.press(`${MOD}+z`)
  await expect(body(page)).toHaveValue('- 사과')
  await page.keyboard.press('Enter')
  await page.keyboard.press('Enter')
  await expect(body(page)).toHaveValue('- 사과\n')
})

// AC-3.5(2026-11-27 개정): 이어쓰기는 브라우저가 실제로 줄바꿈을 넣을 때(beforeinput insertLineBreak)만 한다.
// 조합을 확정만 하는 Enter(macOS 등)는 줄바꿈 입력이 없어 이어쓰지 않는다. 실제 한글 입력기 확인은 Phase 6 수동 항목이다.
test('AC-3.5 줄바꿈 입력이 없는 조합 확정 Enter는 목록을 이어쓰지 않는다', async ({ page }) => {
  await openNewNote(page)
  await body(page).fill('- 사')
  await body(page).evaluate((el: HTMLTextAreaElement) => {
    el.focus()
    el.setSelectionRange(el.value.length, el.value.length)
    el.dispatchEvent(new CompositionEvent('compositionend', { data: '사', bubbles: true }))
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 229, isComposing: true, bubbles: true, cancelable: true }))
  })
  await expect(body(page)).toHaveValue('- 사')
})

test('AC-3.5 조합 중 줄바꿈 입력(Windows 동작)이면 목록을 이어쓴다', async ({ page }) => {
  await openNewNote(page)
  await body(page).fill('- 사과')
  await body(page).evaluate((el: HTMLTextAreaElement) => {
    el.focus()
    el.setSelectionRange(el.value.length, el.value.length)
    el.dispatchEvent(new InputEvent('beforeinput', { inputType: 'insertLineBreak', bubbles: true, cancelable: true }))
  })
  await expect(body(page)).toHaveValue('- 사과\n- ')
})

test('AC-5.1·AC-5.2 명령 하나와 직접 친 글자를 차례로 되돌린다', async ({ page }) => {
  await openNewNote(page)
  await body(page).click()
  await page.keyboard.type('abc')
  await select(page, 'abc')
  await tool(page, '굵게').click()
  await expect(body(page)).toHaveValue('**abc**')
  await page.keyboard.press(`${MOD}+z`)
  await expect(body(page)).toHaveValue('abc')
  await page.keyboard.press(`${MOD}+z`)
  // 직접 친 글자는 브라우저 기본 단위로 지워진다(시험 입력은 한 글자씩이라 Chrome은 한 글자씩 되돌린다).
  const value = await body(page).inputValue()
  expect(value.length).toBeLessThan(3)
  expect('abc'.startsWith(value)).toBe(true)
})

test('Error Scenario 되돌리기 방식이 실패하면 같은 결과를 값 직접 변경으로 넣는다', async ({ page }) => {
  await openNewNote(page)
  await body(page).fill('abc')
  await page.evaluate(() => { document.execCommand = () => false })
  await select(page, 'abc')
  await tool(page, '굵게').click()
  await expect(body(page)).toHaveValue('**abc**')
})

test('AC-7.2 본문이 비면 지금과 같이 저장되지 않는다', async ({ page }) => {
  await openNewNote(page)
  await page.getByRole('textbox', { name: '제목' }).fill('합성 제목')
  await page.getByLabel('학습일').fill('2026-11-27')
  const invalid = body(page).evaluate((el: HTMLTextAreaElement) => new Promise<boolean>((resolve) => {
    el.addEventListener('invalid', () => resolve(true), { once: true })
    setTimeout(() => resolve(false), 2_000)
  }))
  await page.getByRole('button', { name: '저장' }).click()
  // 저장을 눌렀을 때 본문 칸에서 필수 입력 검사가 실제로 일어나고, 화면을 떠나지 않는다.
  expect(await invalid).toBe(true)
  await expect(page).toHaveURL(/\/admin\/notes\/new$/)
  await expect(page.getByText('노트를 저장했어요.')).toHaveCount(0)
})

test('AC-7.5 최대 글자 수를 넘는 명령은 원문을 바꾸지 않고 안내한다', async ({ page }) => {
  await openNewNote(page)
  const full = 'a'.repeat(200_000 - 2)
  await body(page).fill(full)
  await body(page).evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(0, 1))
  await tool(page, '굵게').click()
  await expect(page.getByText('최대 200,000자를 넘어서 이 서식을 넣지 못했어요.')).toBeVisible()
  expect(await body(page).inputValue()).toBe(full)
})

test('AC-8.1 입력 칸에서 Tab을 누르면 다음 요소로 나간다', async ({ page }) => {
  await openNewNote(page)
  await body(page).fill('abc')
  await body(page).focus()
  await page.keyboard.press('Tab')
  await expect(body(page)).not.toBeFocused()
  await expect(body(page)).toHaveValue('abc')
})

// Phase 3: `/` 메뉴(spec Story 4·FR-4)
const menu = (page: Page) => page.getByRole('listbox', { name: '서식 고르기' })

test('AC-4.1·AC-4.2 줄 처음 `/`만 메뉴를 연다', async ({ page }) => {
  await openNewNote(page)
  await body(page).click()
  await page.keyboard.type('글자 /')
  await expect(menu(page)).toHaveCount(0)
  await page.keyboard.press('Enter')
  await page.keyboard.type('/')
  await expect(menu(page).getByRole('option')).toHaveCount(12)
  await expect(menu(page).getByRole('option').first()).toHaveAttribute('aria-selected', 'true')
})

test('AC-4.3·AC-4.5·AC-5.4 친 글자로 좁히고 Enter로 표를 넣고 되돌린다', async ({ page }) => {
  await openNewNote(page)
  await body(page).click()
  await page.keyboard.type('abc')
  await page.keyboard.press('Enter')
  await page.keyboard.type('/표')
  await expect(menu(page).getByRole('option')).toHaveText(['표'])
  await page.keyboard.press('Enter')
  await expect(menu(page)).toHaveCount(0)
  await expect(body(page)).toHaveValue('abc\n\n| 열 1 | 열 2 |\n| --- | --- |\n|  |  |')
  await page.keyboard.press(`${MOD}+z`)
  await expect(body(page)).toHaveValue('abc\n/표')
})

test('AC-4.4·AC-4.6 화살표로 고르고 줄 서식을 적용한다', async ({ page }) => {
  await openNewNote(page)
  await body(page).click()
  await page.keyboard.type('/제목')
  await page.keyboard.press('ArrowDown')
  await expect(menu(page).getByRole('option', { name: '제목 2' })).toHaveAttribute('aria-selected', 'true')
  const caret = await body(page).evaluate((el: HTMLTextAreaElement) => el.selectionStart)
  expect(caret).toBe(3)
  await page.keyboard.press('Enter')
  await expect(body(page)).toHaveValue('## ')
  expect(await body(page).evaluate((el: HTMLTextAreaElement) => el.selectionStart)).toBe(3)
})

test('AC-4.7~AC-4.9 Esc·맞는 항목 없음·Backspace로 닫고 글자는 남긴다', async ({ page }) => {
  await openNewNote(page)
  await body(page).click()
  await page.keyboard.type('/')
  await page.keyboard.press('Escape')
  await expect(menu(page)).toHaveCount(0)
  await expect(body(page)).toHaveValue('/')
  await page.keyboard.press('Backspace')
  await page.keyboard.type('/없는')
  await expect(menu(page)).toHaveCount(0)
  await expect(body(page)).toHaveValue('/없는')
  await body(page).fill('')
  await page.keyboard.type('/')
  await expect(menu(page)).toBeVisible()
  await page.keyboard.press('Backspace')
  await expect(menu(page)).toHaveCount(0)
})

test('AC-4.1 메뉴는 커서 근처(입력 칸 안 `/` 줄 바로 아래)에 뜬다', async ({ page }) => {
  await openNewNote(page)
  await body(page).click()
  await page.keyboard.type('첫 줄\n둘째 줄\n/')
  const box = (await body(page).boundingBox())!
  const list = (await menu(page).boundingBox())!
  expect(list.y).toBeGreaterThan(box.y + 40)
  expect(list.y).toBeLessThan(box.y + box.height)
  expect(list.x).toBeLessThan(box.x + 40)
})

test('한글 조합 중 자모만 있어도 메뉴를 닫지 않고, 조합이 끝나면 좁힌다', async ({ page }) => {
  await openNewNote(page)
  await body(page).click()
  await page.keyboard.type('/')
  await expect(menu(page)).toBeVisible()
  await body(page).evaluate((el: HTMLTextAreaElement) => {
    el.setRangeText('ㅍ', el.selectionStart, el.selectionEnd, 'end')
    el.dispatchEvent(new InputEvent('input', { inputType: 'insertCompositionText', data: 'ㅍ', isComposing: true, bubbles: true }))
  })
  await expect(menu(page)).toBeVisible()
  await body(page).evaluate((el: HTMLTextAreaElement) => {
    el.setRangeText('표', el.selectionStart - 1, el.selectionEnd, 'end')
    el.dispatchEvent(new InputEvent('input', { inputType: 'insertCompositionText', data: '표', isComposing: true, bubbles: true }))
    el.dispatchEvent(new CompositionEvent('compositionend', { data: '표', bubbles: true }))
  })
  await expect(menu(page).getByRole('option')).toHaveText(['표'])
})

test('AC-4.10·AC-4.11 마우스로 고를 수 있고 강조 항목을 읽어 준다', async ({ page }) => {
  await openNewNote(page)
  await body(page).click()
  await page.keyboard.type('/')
  await expect(page.getByText('서식 고르기, 제목 1, 12개 중 1번째')).toBeAttached()
  await menu(page).getByRole('option', { name: '인용' }).click()
  await expect(body(page)).toHaveValue('> ')
  await expect(body(page)).toBeFocused()
})

test('입력 칸 밖을 누르면 메뉴를 닫고 글자는 남긴다', async ({ page }) => {
  await openNewNote(page)
  await body(page).click()
  await page.keyboard.type('/')
  await page.getByRole('textbox', { name: '제목' }).click()
  await expect(menu(page)).toHaveCount(0)
  await expect(body(page)).toHaveValue('/')
})

test('AC-6.5·AC-7.6 사전 설명에도 같은 편집기가 있고 미리보기는 간결한 모양이다', async ({ page }) => {
  // 원문과 미리보기를 나란히 보는 폭(사전 설명 기준 1280px 이상). 좁은 화면의 편집 탭에서는 미리보기를 그리지 않는다.
  await page.setViewportSize({ width: 1400, height: 900 })
  await openNewNote(page)
  await goInApp(page, '/admin/glossary/new')
  const description = page.getByRole('textbox', { name: '설명' })
  await expect(description).toBeVisible()
  await expect(page.getByRole('group', { name: '서식' }).getByRole('button')).toHaveCount(12)
  await description.fill('abc')
  await description.evaluate((el: HTMLTextAreaElement) => { el.focus(); el.setSelectionRange(0, 3) })
  await page.keyboard.press(`${MOD}+b`)
  await expect(description).toHaveValue('**abc**')
  const preview = page.locator('section[aria-label="미리보기"]')
  await expect(preview.locator('strong')).toHaveText('abc')
  await expect(preview.locator('[data-note-body]')).toHaveCount(0)
  await description.press('End')
  await page.keyboard.press('Enter')
  await page.keyboard.type('/')
  await expect(page.getByRole('listbox', { name: '서식 고르기' })).toBeVisible()
})

// 위 AC-6.5 시험은 미리보기(Phase 4)·`/` 메뉴(Phase 3)가 합쳐진 뒤에 통과한다. 이 시험은 사전 설명 칸이 편집기로 바뀐 것만 따로 본다.
test('AC-7.6 사전 설명에 서식 버튼·단축키가 있다', async ({ page }) => {
  await openNewNote(page)
  await goInApp(page, '/admin/glossary/new')
  const description = page.getByRole('textbox', { name: '설명' })
  await expect(description).toBeVisible()
  await expect(page.getByRole('group', { name: '서식' }).getByRole('button')).toHaveCount(12)
  await description.fill('abc')
  await description.evaluate((el: HTMLTextAreaElement) => { el.focus(); el.setSelectionRange(0, 3) })
  await page.keyboard.press(`${MOD}+b`)
  await expect(description).toHaveValue('**abc**')
  await expect(description).toBeFocused()
})

// 코드 리뷰 반영(2026-11-30)
test('리뷰 반영: 조합을 확정하며 줄바꿈하는 Enter(Windows 한글)도 메뉴 항목을 고른다', async ({ page }) => {
  await openNewNote(page)
  await body(page).click()
  await page.keyboard.type('/표')
  await expect(menu(page).getByRole('option')).toHaveText(['표'])
  // Windows 입력기는 keydown이 조합 중(229)이라 넘어가고, 확정 뒤 줄바꿈 입력(beforeinput insertLineBreak)만 온다. 그 이벤트를 그대로 보낸다.
  const prevented = await body(page).evaluate((el: HTMLTextAreaElement) => {
    const event = new InputEvent('beforeinput', { inputType: 'insertLineBreak', cancelable: true, bubbles: true })
    el.dispatchEvent(event)
    return event.defaultPrevented
  })
  expect(prevented).toBe(true)
  await expect(body(page)).toHaveValue('| 열 1 | 열 2 |\n| --- | --- |\n|  |  |')
  await expect(menu(page)).toHaveCount(0)
})

test('리뷰 반영: 메뉴가 열려 있어도 Shift+Enter는 일반 줄바꿈이다', async ({ page }) => {
  await openNewNote(page)
  await body(page).click()
  await page.keyboard.type('/')
  await expect(menu(page)).toBeVisible()
  await page.keyboard.press('Shift+Enter')
  await expect(body(page)).toHaveValue('/\n')
  await expect(menu(page)).toHaveCount(0)
})

test('리뷰 반영: 메뉴가 열려도 입력 칸에 aria-expanded를 달지 않는다', async ({ page }) => {
  await openNewNote(page)
  await body(page).click()
  await page.keyboard.type('/')
  await expect(menu(page)).toBeVisible()
  await expect(body(page)).not.toHaveAttribute('aria-expanded', /.*/)
  await expect(body(page)).toHaveAttribute('aria-controls', /.+/)
})

test('리뷰 반영: 한도 가까이에서 목록 Enter는 일반 줄바꿈으로 넣고, 한도를 넘은 원문도 줄이는 서식은 된다', async ({ page }) => {
  await openNewNote(page)
  const near = 'a'.repeat(200_000 - 9) + '\n- item'
  await body(page).fill(near)
  await body(page).evaluate((el: HTMLTextAreaElement) => { el.focus(); el.setSelectionRange(el.value.length, el.value.length) })
  await page.keyboard.press('Enter')
  expect(await body(page).inputValue()).toBe(near + '\n')
  // 한도를 넘은 원문은 서버에서 온 경우만 생긴다. fill은 maxLength에서 잘리므로 값을 직접 넣고 input 이벤트를 보낸다.
  const over = '**b**' + 'a'.repeat(199_998)
  await body(page).evaluate((el: HTMLTextAreaElement, text) => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(el, text)
    el.dispatchEvent(new Event('input', { bubbles: true }))
  }, over)
  expect((await body(page).inputValue()).length).toBe(200_003)
  await select(page, 'b')
  await tool(page, '굵게').click()
  expect(await body(page).inputValue()).toBe('b' + 'a'.repeat(199_998))
})

test('리뷰 반영: 좁은 화면 탭은 방향키로 옮기고 탭 패널로 읽힌다', async ({ page }) => {
  await openNewNote(page, 390)
  const tabs = page.getByRole('tablist', { name: '보기' })
  const editTab = tabs.getByRole('tab', { name: '편집' })
  const previewTab = tabs.getByRole('tab', { name: '미리보기' })
  await expect(previewTab).toHaveAttribute('tabindex', '-1')
  await editTab.focus()
  await page.keyboard.press('ArrowRight')
  await expect(previewTab).toBeFocused()
  await expect(previewTab).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByRole('tabpanel', { name: '미리보기' })).toBeVisible()
  await page.keyboard.press('Home')
  await expect(editTab).toBeFocused()
  await expect(page.getByRole('tabpanel', { name: '편집' })).toBeVisible()
})
