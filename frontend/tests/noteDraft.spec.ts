import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import { docOf, editor, setDoc } from './liveEditor.ts'

// MEG-322 운영자 노트 편집: 위쪽 저장 막대, Ctrl+S, 브라우저 초안 보관·되살리기, 로그아웃 때 초안 삭제.
// VITE_API_MOCK을 끈 빌드(playwright.notes.config.ts)에서 합성 응답으로 시험한다. 본문은 합성 자료다.
const SERVER_BODY = ['## 합성 제목', '', ...Array.from({ length: 120 }, (_, i) => `합성 문단 ${i + 1}`)].join('\n')
const DRAFT_KEY = 'cs-training:note-draft:21'

type Calls = { writes: number; patchBody?: Record<string, unknown> }

async function setup(page: Page, options: { revision?: number; conflict?: boolean } = {}) {
  const calls: Calls = { writes: 0 }
  let loggedIn = true
  await page.route('**/api/me', (route) => route.fulfill({ json: loggedIn ? { authenticated: true, role: 'operator', display_name: '합성 운영자' } : { authenticated: false, role: 'visitor' } }))
  await page.route('**/api/auth/logout', (route) => {
    loggedIn = false
    return route.fulfill({ status: 204, body: '' })
  })
  await page.route('**/api/notes', (route) => route.fulfill({ json: { subjects: [], notes: [] } }))
  await page.route('**/api/admin/notes', (route) => {
    if (route.request().method() === 'POST') {
      calls.writes += 1
      return route.fulfill({ json: { id: 22, revision: 1 } })
    }
    return route.fallback()
  })
  await page.route('**/api/admin/notes/21', (route) => {
    if (route.request().method() === 'PATCH') {
      calls.writes += 1
      calls.patchBody = route.request().postDataJSON() as Record<string, unknown>
      if (options.conflict) return route.fulfill({ status: 409, json: { error: { code: 'conflict', message: 'stale', detail: 'stale_revision', request_id: 'r-1' } } })
      return route.fulfill({ json: { id: 21, revision: (options.revision ?? 3) + 1, is_published: true } })
    }
    return route.fulfill({ json: {
      id: 21, revision: options.revision ?? 3, title: '합성 노트', body_markdown: SERVER_BODY, studied_on: '2026-11-01', subjects: [], sources: [],
      is_published: true, parent_note_id: null, created_at: '2026-11-01T00:00:00Z', updated_at: '2026-11-01T00:00:00Z', images: {},
    } })
  })
  return calls
}

const body = (page: Page) => editor(page)
const saveBar = (page: Page) => page.getByRole('region', { name: '저장 막대' })
const saveButton = (page: Page) => saveBar(page).getByRole('button', { name: '저장' })
const status = (page: Page) => saveBar(page).getByRole('status')
// 초안 되살리기 창(MEG-322 V175: 모달, Esc로 닫히지 않는다)
const draftNotice = (page: Page) => page.getByRole('dialog', { name: '저장하지 않은 초안이 있어요' })
const storedDraft = (page: Page) => page.evaluate((key) => window.localStorage.getItem(key), DRAFT_KEY)

async function openNote(page: Page, width = 1280) {
  await page.setViewportSize({ width, height: 800 })
  await page.goto('/admin/notes/21')
  await expect(body(page)).toBeVisible()
}

// 본문 끝에 글을 더하고 초안이 보관될 때까지 기다린다.
async function editAndKeep(page: Page, extra = '\n초안으로 더한 문단') {
  await setDoc(body(page), SERVER_BODY + extra)
  await expect(status(page)).toContainText(/저장 안 됨 · 초안 보관됨 \d{2}:\d{2}/)
}

for (const width of [1280, 375]) {
  test(`AC-1 ${width}px: 끝까지 내려도 위쪽 저장 막대가 보이고 저장된다`, async ({ page }, testInfo) => {
    const calls = await setup(page)
    await openNote(page, width)
    await expect(status(page)).toHaveText('변경 없음')
    await expect(page.getByText('저장하면 이 노트로 만든 AI 설명은 더 이상 보이지 않아요.')).toBeVisible()
    await editAndKeep(page)
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight))
    const box = (await saveButton(page).boundingBox())!
    expect(box.y).toBeGreaterThanOrEqual(0)
    expect(box.y + box.height).toBeLessThanOrEqual(800)
    await expect(saveButton(page)).toBeInViewport()
    await testInfo.attach(`저장 막대 ${width}`, { body: await page.screenshot(), contentType: 'image/png' })
    // 서식 버튼 아래쪽 저장·취소는 없다(저장 버튼은 막대에 하나뿐)
    await expect(page.getByRole('button', { name: '저장', exact: true })).toHaveCount(1)
    await saveButton(page).click()
    await expect.poll(() => calls.writes).toBe(1)
    expect(calls.patchBody?.body_markdown).toBe(SERVER_BODY + '\n초안으로 더한 문단')
    await expect(page).toHaveURL(/\/admin\/?$/)
  })
}

test('AC-1 Ctrl+S로 저장하고, 409면 저장 막대 아래에 충돌 안내가 뜨며 「다시 불러오기」는 초안도 지운다', async ({ page }) => {
  const calls = await setup(page, { conflict: true })
  await openNote(page)
  await editAndKeep(page)
  await body(page).focus()
  await page.keyboard.press('Control+s')
  await expect.poll(() => calls.writes).toBe(1)
  const alert = page.getByRole('alert').filter({ hasText: '이 노트가 다른 곳에서 바뀌었어요' })
  await expect(alert).toBeVisible()
  // 안내는 저장 막대 바로 아래에 붙는다
  const bar = (await saveBar(page).boundingBox())!
  const box = (await alert.boundingBox())!
  expect(box.y).toBeGreaterThan(bar.y)
  expect(box.y - (bar.y + bar.height)).toBeLessThan(40)
  expect(await storedDraft(page)).not.toBeNull()
  await alert.getByRole('button', { name: '다시 불러오기' }).click()
  await expect(status(page)).toHaveText('변경 없음')
  expect(await storedDraft(page)).toBeNull()
  await expect(draftNotice(page)).toHaveCount(0)
})

test('AC-1 저장하는 중에는 버튼이 막히고 다시 눌러도 한 번만 보낸다', async ({ page }) => {
  const calls = await setup(page)
  let release: () => void = () => {}
  await page.route('**/api/admin/notes/21', async (route) => {
    if (route.request().method() !== 'PATCH') return route.fallback()
    calls.writes += 1
    await new Promise<void>((resolve) => { release = resolve })
    return route.fulfill({ json: { id: 21, revision: 4, is_published: true } })
  })
  await openNote(page)
  await editAndKeep(page)
  await saveButton(page).click()
  await expect(status(page)).toHaveText('저장하는 중이에요')
  const busy = saveBar(page).getByRole('button', { name: '저장하는 중…' })
  await expect(busy).toHaveAttribute('aria-disabled', 'true')
  // aria-disabled 버튼은 Playwright가 누르지 않으므로 클릭 이벤트를 직접 보낸다(사람이 다시 누른 것과 같다).
  await busy.dispatchEvent('click')
  await page.keyboard.press('Control+s')
  expect(calls.writes).toBe(1)
  release()
  await expect(page).toHaveURL(/\/admin\/?$/)
})

test('AC-2 고친 뒤 새로고침하면 초안 안내가 뜨고, 이어서 쓰기·버리기가 동작한다', async ({ page }) => {
  await setup(page)
  await openNote(page)
  await editAndKeep(page)
  page.on('dialog', (dialog) => void dialog.accept())
  await page.reload()
  await expect(draftNotice(page)).toBeVisible()
  await expect(draftNotice(page)).toContainText(/\d+월 \d+일 \d{2}:\d{2}에 이 브라우저에 보관한 내용이에요/)
  await expect(draftNotice(page)).not.toContainText('다른 곳에서 바뀌었어요')
  // 고르기 전에는 서버 내용이 보인다
  expect(await docOf(body(page))).toBe(SERVER_BODY)
  // 반드시 고른다: Esc를 눌러도 닫히지 않고, 포커스는 「이어서 쓰기」에 있다
  await expect(draftNotice(page).getByRole('button', { name: '이어서 쓰기' })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(draftNotice(page)).toBeVisible()
  await draftNotice(page).getByRole('button', { name: '이어서 쓰기' }).click()
  await expect(draftNotice(page)).toHaveCount(0)
  await expect.poll(() => docOf(body(page))).toBe(SERVER_BODY + '\n초안으로 더한 문단')
  await expect(status(page)).toContainText('저장 안 됨')
  // 다시 새로고침해 이번에는 버린다
  await page.reload()
  await draftNotice(page).getByRole('button', { name: '버리기' }).click()
  await expect(draftNotice(page)).toHaveCount(0)
  expect(await docOf(body(page))).toBe(SERVER_BODY)
  expect(await storedDraft(page)).toBeNull()
  await expect(status(page)).toHaveText('변경 없음')
})

test('AC-3 저장에 성공하면 초안이 지워져 다시 열어도 안내가 없다. 「취소」는 초안을 남긴다', async ({ page }) => {
  const calls = await setup(page)
  await openNote(page)
  await editAndKeep(page)
  page.on('dialog', (dialog) => void dialog.accept())
  await saveBar(page).getByRole('link', { name: '취소' }).click()
  await expect(page).toHaveURL(/\/admin\/?$/)
  expect(await storedDraft(page)).not.toBeNull()
  await page.goto('/admin/notes/21')
  await draftNotice(page).getByRole('button', { name: '이어서 쓰기' }).click()
  await saveButton(page).click()
  await expect.poll(() => calls.writes).toBe(1)
  await expect(page).toHaveURL(/\/admin\/?$/)
  expect(await storedDraft(page)).toBeNull()
  await page.goto('/admin/notes/21')
  await expect(body(page)).toBeVisible()
  await expect(draftNotice(page)).toHaveCount(0)
})

test('AC-4 초안을 만든 뒤 서버 노트가 바뀌었으면 안내에 그 사실이 함께 보인다', async ({ page }) => {
  await setup(page, { revision: 5 })
  await page.addInitScript((key) => {
    window.localStorage.setItem(key, JSON.stringify({ title: '합성 노트', studiedOn: '2026-11-01', body: '예전 초안', revision: 3, savedAt: '2026-12-02T05:32:00.000Z' }))
  }, DRAFT_KEY)
  await openNote(page, 375)
  await expect(draftNotice(page)).toContainText('초안을 보관한 뒤 이 노트가 다른 곳에서 바뀌었어요')
  await expect(draftNotice(page).getByRole('button', { name: '이어서 쓰기' })).toBeVisible()
})

test('리뷰 반영: 바뀌기 전 초안을 이어 쓰고 저장하면 초안의 revision으로 보내 충돌을 알린다(남의 변경을 덮지 않는다)', async ({ page }) => {
  const calls = await setup(page, { revision: 5 })
  await page.addInitScript((key) => {
    if (!window.sessionStorage.getItem('seeded')) {
      window.sessionStorage.setItem('seeded', '1')
      window.localStorage.setItem(key, JSON.stringify({ title: '합성 노트', studiedOn: '2026-11-01', body: '예전 초안', revision: 3, savedAt: '2026-12-02T05:32:00.000Z' }))
    }
  }, DRAFT_KEY)
  await openNote(page)
  await draftNotice(page).getByRole('button', { name: '이어서 쓰기' }).click()
  await page.waitForTimeout(1300)
  // 이어 쓴 뒤 다시 보관해도 초안의 기준 revision은 3 그대로다(새로고침해도 「바뀌었어요」 안내가 남는다)
  expect((JSON.parse((await storedDraft(page))!) as { revision: number }).revision).toBe(3)
  await saveButton(page).click()
  await expect.poll(() => calls.writes).toBe(1)
  expect(calls.patchBody?.expected_revision).toBe(3)
})

test('리뷰 반영: 입력하고 1초가 지나기 전에 「취소」를 눌러도 마지막 입력이 초안에 남는다', async ({ page }) => {
  await setup(page)
  await openNote(page)
  await setDoc(body(page), SERVER_BODY + '\n바로 취소한 문단')
  page.on('dialog', (dialog) => void dialog.accept())
  await saveBar(page).getByRole('link', { name: '취소' }).click()
  await expect(page).toHaveURL(/\/admin\/?$/)
  // 주소가 먼저 바뀌고 편집 화면은 조금 뒤에 닫히며 초안을 보관한다(느린 기기에서는 그 사이가 길다)
  await expect.poll(async () => (JSON.parse((await storedDraft(page)) ?? '{}') as { body?: string }).body).toBe(SERVER_BODY + '\n바로 취소한 문단')
})

test('AC-5 초안 보관만으로는 서버에 쓰기 요청이 나가지 않는다', async ({ page }) => {
  const calls = await setup(page)
  await openNote(page)
  await page.getByLabel('제목').fill('합성 노트 고침')
  await editAndKeep(page)
  await page.waitForTimeout(1500)
  expect(calls.writes).toBe(0)
  const draft = JSON.parse((await storedDraft(page))!) as Record<string, unknown>
  expect(draft).toMatchObject({ title: '합성 노트 고침', revision: 3 })
})

test('새 노트도 초안을 보관하고 되살린다(서버가 바뀐 안내 없음)', async ({ page }) => {
  await setup(page)
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.goto('/admin/notes/new')
  await expect(body(page)).toBeVisible()
  await page.getByLabel('제목').fill('합성 새 노트')
  await expect(status(page)).toContainText(/초안 보관됨/)
  page.on('dialog', (dialog) => void dialog.accept())
  await page.reload()
  await expect(draftNotice(page)).toContainText('이 브라우저에 보관한 내용이에요')
  await expect(draftNotice(page)).not.toContainText('다른 곳에서 바뀌었어요')
  await draftNotice(page).getByRole('button', { name: '이어서 쓰기' }).click()
  await expect(page.getByLabel('제목')).toHaveValue('합성 새 노트')
  // 고른 뒤에는 포커스가 제목 칸으로 간다
  await expect(page.getByLabel('제목')).toBeFocused()
})

test('로그아웃할 때 초안이 있으면 확인 창에 목록을 보이고, 로그아웃하면 이 브라우저의 초안을 지운다', async ({ page }) => {
  await setup(page)
  await page.addInitScript(() => {
    if (!window.sessionStorage.getItem('seeded-new')) {
      window.sessionStorage.setItem('seeded-new', '1')
      window.localStorage.setItem('cs-training:note-draft:new', JSON.stringify({ title: '', studiedOn: '', body: '새 초안', revision: null, savedAt: '2026-12-02T05:32:00.000Z' }))
    }
  })
  await openNote(page)
  await editAndKeep(page)
  const account = page.getByRole('button', { name: '내 계정' })
  const confirm = page.getByRole('dialog', { name: '저장하지 않은 노트 초안이 있어요' })
  await account.click()
  await page.getByRole('menuitem', { name: '로그아웃' }).click()
  await expect(confirm).toContainText('초안 2개가 모두 지워져요')
  await expect(confirm.getByRole('listitem')).toHaveText(['합성 노트', '새 노트(아직 저장하지 않음)'])
  // 기본 포커스는 「취소」. Esc로 닫으면 로그아웃하지 않고 초안도 남으며 포커스는 「내 계정」으로 돌아간다
  await expect(confirm.getByRole('button', { name: '취소' })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(confirm).toHaveCount(0)
  await expect(account).toBeFocused()
  expect(await storedDraft(page)).not.toBeNull()
  // 「취소」 버튼도 같다
  await account.click()
  await page.getByRole('menuitem', { name: '로그아웃' }).click()
  await confirm.getByRole('button', { name: '취소' }).click()
  await expect(confirm).toHaveCount(0)
  expect(await storedDraft(page)).not.toBeNull()
  // 이번에는 지우고 로그아웃한다(나가기 확인 창도 함께 받는다)
  page.on('dialog', (dialog) => void dialog.accept())
  await account.click()
  await page.getByRole('menuitem', { name: '로그아웃' }).click()
  await confirm.getByRole('button', { name: '초안 지우고 로그아웃' }).click()
  await expect.poll(() => storedDraft(page)).toBeNull()
  await expect.poll(() => page.evaluate(() => window.localStorage.getItem('cs-training:note-draft:new'))).toBeNull()
})

test('코드 리뷰 반영: 초안 창이 열려 있으면 Ctrl+S로 저장하지 않고, Esc를 연달아 눌러도 창이 남는다', async ({ page }) => {
  const calls = await setup(page)
  await openNote(page)
  await editAndKeep(page)
  page.on('dialog', (dialog) => void dialog.accept())
  await page.reload()
  await expect(draftNotice(page)).toBeVisible()
  await page.keyboard.press('Control+s')
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')
  await page.waitForTimeout(300)
  await expect(draftNotice(page)).toBeVisible()
  expect(calls.writes).toBe(0)
})

test('코드 리뷰 반영: 입력하고 1초가 지나기 전에 로그아웃해도 확인 창에 그 노트가 들어간다', async ({ page }) => {
  await setup(page)
  await openNote(page)
  await setDoc(body(page), SERVER_BODY + '\n바로 로그아웃한 문단')
  await page.getByRole('button', { name: '내 계정' }).click()
  await page.getByRole('menuitem', { name: '로그아웃' }).click()
  const confirm = page.getByRole('dialog', { name: '저장하지 않은 노트 초안이 있어요' })
  await expect(confirm.getByRole('listitem')).toHaveText(['합성 노트'])
  const draft = JSON.parse((await storedDraft(page))!) as { body: string }
  expect(draft.body).toBe(SERVER_BODY + '\n바로 로그아웃한 문단')
})

test('MEG-434 표의 칸에서 쓰는 중인 글자도 초안에 보관되고, 칸을 떠나지 않고 Ctrl+S로 저장된다', async ({ page }) => {
  const calls = await setup(page)
  await openNote(page)
  const table = '| 이름 | 값 |\n| - | - |\n| 가 | 나 |\n\n'
  await setDoc(body(page), table + SERVER_BODY)
  await page.locator('.cm-lp-tablebox td').first().click()
  await page.keyboard.type('다라')
  const want = (table + SERVER_BODY).replace('| 가 |', '| 가다라 |')
  await expect.poll(() => storedDraft(page)).toContain('| 가다라 |')
  await expect(page.locator('.cm-lp-tablebox textarea')).toBeFocused()
  await page.keyboard.press('Control+s')
  await expect.poll(() => calls.patchBody?.body_markdown).toBe(want)
})

test('MEG-434 저장이 409로 막혀도 쓰던 칸의 글자가 남고, 「다시 불러오기」는 서버 본문으로 돌아간다', async ({ page }) => {
  await setup(page, { conflict: true })
  await openNote(page)
  await setDoc(body(page), '| 이름 |\n| - |\n| 가 |\n\n끝')
  await page.locator('.cm-lp-tablebox td').first().click()
  await page.keyboard.type('다')
  await page.keyboard.press('Control+s')
  const alert = page.getByRole('alert').filter({ hasText: '이 노트가 다른 곳에서 바뀌었어요' })
  await expect(alert).toBeVisible()
  await expect(page.locator('.cm-lp-tablebox textarea')).toHaveValue('가다')
  await alert.getByRole('button', { name: '다시 불러오기' }).click()
  await expect(page.locator('.cm-lp-tablebox')).toHaveCount(0)
  expect(await docOf(body(page))).toBe(SERVER_BODY)
})
