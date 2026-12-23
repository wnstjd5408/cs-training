import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import { docOf, editor, setDoc } from './liveEditor.ts'

// MEG-351 만료된 사전 이미지(5분 서명 URL)를 AI 설명 시트와 운영자 용어 폼이 한 번만 다시 불러오는지 본다.
// VITE_API_MOCK을 끈 빌드(playwright.notes.config.ts)에서 합성 응답으로 시험한다. 실제 S3 서명 URL의 만료는 확인하지 못한다.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')

type Image = { id: number; url: string; alt: string }
const image = (id: number, state: 'expired' | 'fresh', name = '') => ({ id, url: `/signed/${id}${name}.png?state=${state}`, alt: `합성 그림 ${id}` })
const entry = (images: Image[], body = '합성 설명 문장입니다.') => ({ term: { id: 7, key: 'exampleterm', label: 'ExampleTerm' }, body_markdown: body, images })

// 만료된 URL은 S3처럼 403, 새 URL은 이미지를 준다. 요청한 이미지 주소를 모은다.
async function routeImages(page: Page, beforeExpired: (url: string) => Promise<void> = async () => {}) {
  const requested: string[] = []
  await page.route('**/signed/**', async (route) => {
    const url = route.request().url()
    requested.push(url)
    if (url.includes('state=fresh')) return route.fulfill({ contentType: 'image/png', body: PNG })
    await beforeExpired(url)
    return route.fulfill({ status: 403, contentType: 'application/xml', body: '<Error/>' })
  })
  return requested
}

const loaded = (page: Page, name: string) => page.getByRole('img', { name }).evaluate((el) => el instanceof HTMLImageElement && el.complete && el.naturalWidth > 0)

// name(새 URL의 표시)으로 받은 이미지가 열릴 때까지 기다린다.
const expectShown = (page: Page, name: string) => expect.poll(() => page.getByRole('img', { name: '합성 그림 3' })
  .evaluate((el, part) => el instanceof HTMLImageElement && el.src.includes(part) && el.complete && el.naturalWidth > 0, `/signed/3${name}.png?state=fresh`)).toBe(true)

// 열려 있던 이미지의 URL이 만료된 뒤 브라우저가 이미지를 다시 받는 상황을 만든다. 같은 주소는 브라우저가 메모리에서 꺼내 쓸 수 있어 만료된 주소로 바꾼다.
const expireAgain = (page: Page) => page.getByRole('img', { name: '합성 그림 3' })
  .evaluate((el) => { (el as HTMLImageElement).src = (el as HTMLImageElement).src.replace('state=fresh', 'state=expired') })

type Reply = { status?: number; json: unknown }

// 노트에서 사전 용어를 골라 AI 설명 시트를 연다. E09는 만료된 이미지 URL을, E06은 reads가 정한 응답을 준다.
async function openAiSheet(page: Page, images: Image[], read: (count: number) => Reply | Promise<Reply>) {
  const calls = { explain: 0, read: 0, views: 0 }
  await page.route('**/api/me', (route) => route.fulfill({ json: { authenticated: true, role: 'member', display_name: '합성 사용자' } }))
  await page.route('**/api/notes/31', (route) => route.fulfill({ json: {
    id: 31, revision: 5, title: 'AI 설명 시험', studied_on: null, subjects: [], sources: [], body_markdown: 'hello ExampleTerm 끝', images: {}, glossary_terms: [], glossary_spans: [],
  } }))
  await page.route('**/api/ai/explanations', (route) => {
    calls.explain += 1
    return route.fulfill({ json: { source: 'glossary', ...entry(images) } })
  })
  await page.route('**/api/glossary/7', async (route) => {
    calls.read += 1
    return route.fulfill(await read(calls.read))
  })
  await page.route('**/api/term-views', (route) => {
    calls.views += 1
    return route.fulfill({ json: { recorded: true } })
  })
  await page.goto('/notes/31')
  await page.locator('[data-note-body]').waitFor()
  await page.evaluate(() => {
    const walker = document.createTreeWalker(document.querySelector('[data-note-body]')!, NodeFilter.SHOW_TEXT)
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const at = node.textContent?.indexOf('ExampleTerm') ?? -1
      if (at < 0) continue
      const range = document.createRange()
      range.setStart(node, at)
      range.setEnd(node, at + 'ExampleTerm'.length)
      const selection = document.getSelection()!
      selection.removeAllRanges()
      selection.addRange(range)
      return
    }
    throw new Error('용어를 찾지 못했어요')
  })
  await page.getByRole('button', { name: 'AI 설명', exact: true }).click()
  await expect(page.getByRole('dialog', { name: 'ExampleTerm' }).getByText('합성 설명 문장입니다.')).toBeVisible()
  return calls
}

test('AC-1·AC-3 AI 설명 시트: 만료된 이미지는 E06으로 URL을 한 번 받아 다시 보이고 E09는 다시 보내지 않는다', async ({ page }) => {
  await routeImages(page)
  // 새 응답의 설명은 쓰지 않는다(이미지 URL만 바꾼다).
  const calls = await openAiSheet(page, [image(3, 'expired')], () => ({ json: entry([image(3, 'fresh')], '바뀐 설명') }))
  await expect.poll(() => loaded(page, '합성 그림 3')).toBe(true)
  await expect(page.getByText('합성 설명 문장입니다.')).toBeVisible()
  await expect(page.getByText('이미지를 불러오지 못했어요')).toHaveCount(0)
  expect(calls).toEqual({ explain: 1, read: 1, views: 0 })
})

test('AC-1 AI 설명 시트: 함께 만료된 이미지 둘은 E06 한 번으로 다시 보인다', async ({ page }) => {
  await routeImages(page)
  // 두 이미지가 모두 실패한 뒤에 E06이 끝나게 한다(먼저 끝나면 두 번째 이미지는 따로 새로 받는 것이 맞다).
  let failed = 0
  page.on('requestfinished', (request) => { if (request.url().includes('state=expired')) failed += 1 })
  const calls = await openAiSheet(page, [image(3, 'expired'), image(4, 'expired')], async () => {
    await expect.poll(() => failed).toBe(2)
    await page.waitForTimeout(300) // 응답이 끝난 뒤 img의 error 이벤트가 처리될 시간
    return { json: entry([image(3, 'fresh'), image(4, 'fresh')]) }
  })
  await expect.poll(() => loaded(page, '합성 그림 3')).toBe(true)
  await expect.poll(() => loaded(page, '합성 그림 4')).toBe(true)
  expect(calls).toEqual({ explain: 1, read: 1, views: 0 })
})

test('AC-1 AI 설명 시트: 앞선 E06이 끝난 뒤 처음 실패한 이미지는 오래된 응답 대신 E06을 새로 받는다', async ({ page }) => {
  let failFourth = () => {}
  const held = new Promise<void>((resolve) => { failFourth = resolve })
  await routeImages(page, async (url) => { if (url.includes('/signed/4')) await held })
  // 첫 응답의 그림 4는 만료된 URL이다. 그것을 다시 쓰면 그림 4가 대체 글이 된다.
  const calls = await openAiSheet(page, [image(3, 'expired'), image(4, 'expired')], (count) => ({ json: entry([image(3, 'fresh'), count === 1 ? image(4, 'expired', '-old') : image(4, 'fresh')]) }))
  await expect.poll(() => loaded(page, '합성 그림 3')).toBe(true)
  expect(calls.read).toBe(1)
  failFourth()
  await expect.poll(() => loaded(page, '합성 그림 4')).toBe(true)
  expect(calls).toEqual({ explain: 1, read: 2, views: 0 })
})

test('AC-1·AC-3 AI 설명 시트: 다시 열린 이미지가 또 만료되면 URL을 새로 받고, 이어서 실패하면 멈춘다', async ({ page }) => {
  await routeImages(page)
  // 세 번째로 받은 URL은 바로 실패한다.
  const calls = await openAiSheet(page, [image(3, 'expired')], (count) => ({ json: entry([image(3, count < 3 ? 'fresh' : 'expired', `-${count}`)]) }))
  await expectShown(page, '-1')
  await expireAgain(page)
  await expectShown(page, '-2')
  expect(calls.read).toBe(2)
  await expireAgain(page)
  await expect(page.getByText('이미지를 불러오지 못했어요 (합성 그림 3)')).toBeVisible()
  await page.waitForTimeout(300)
  expect(calls).toEqual({ explain: 1, read: 3, views: 0 })
})

test('AC-1 AI 설명 시트: E06이 매번 다른 만료 URL을 줘도 이어진 실패에는 한 번만 새로 받는다', async ({ page }) => {
  const requested = await routeImages(page)
  const calls = await openAiSheet(page, [image(3, 'expired')], (count) => ({ json: entry([image(3, 'expired', `-${count}`)]) }))
  await expect(page.getByText('이미지를 불러오지 못했어요 (합성 그림 3)')).toBeVisible()
  await page.waitForTimeout(300)
  expect(calls).toEqual({ explain: 1, read: 1, views: 0 })
  expect(requested).toHaveLength(2)
})

for (const [name, reply, imageRequests] of [
  ['새 URL도 실패하면', { json: entry([image(3, 'expired', '-again')]) }, 2],
  ['새 URL이 그대로면', { json: entry([image(3, 'expired')]) }, 1],
  ['새 응답에 이미지가 없으면', { json: entry([]) }, 1],
  ['URL을 새로 받지 못하면', { status: 500, json: { error: { code: 'internal_error', message: 'Internal server error', request_id: 'r-1' } } }, 1],
] as const) {
  test(`AC-1·AC-3 AI 설명 시트: ${name} 대체 글을 보이고 더 요청하지 않는다`, async ({ page }) => {
    const requested = await routeImages(page)
    const calls = await openAiSheet(page, [image(3, 'expired')], () => reply)
    await expect(page.getByText('이미지를 불러오지 못했어요 (합성 그림 3)')).toBeVisible()
    await page.waitForTimeout(300)
    expect(calls).toEqual({ explain: 1, read: 1, views: 0 })
    expect(requested).toHaveLength(imageRequests)
  })
}

// 운영자 용어 폼을 열고, 첫 이미지가 실패하기 전에 설명을 고치고 파일을 고른다. 그 뒤 release를 부르면 이미지가 실패한다.
async function openEditedForm(page: Page, refreshed: (count: number) => Image[]) {
  let released = false
  let release = () => {}
  const held = new Promise<void>((resolve) => {
    release = () => {
      released = true
      resolve()
    }
  })
  const requested = await routeImages(page, () => held)
  // refresh: 이미지가 실패한 뒤의 E06만 센다. 폼을 열 때의 E06은 개발 서버의 StrictMode 때문에 두 번 불린다.
  const calls = { refresh: 0, ai: 0, saves: [] as unknown[], uploads: [] as string[], deletes: [] as string[] }
  await page.route('**/api/me', (route) => route.fulfill({ json: { authenticated: true, role: 'operator', display_name: '합성 운영자' } }))
  await page.route('**/api/ai/**', (route) => {
    calls.ai += 1
    return route.fulfill({ status: 500, json: {} })
  })
  await page.route('**/api/admin/glossary?**', (route) => route.fulfill({ json: { terms: [{ id: 7, key: 'exampleterm', label: 'ExampleTerm' }], next_cursor: null } }))
  await page.route('**/api/admin/glossary', (route) => {
    calls.saves.push(route.request().postDataJSON())
    return route.fulfill({ json: { term: { id: 7, key: 'exampleterm', label: 'ExampleTerm' } } })
  })
  await page.route('**/api/admin/glossary/7/images', (route) => {
    calls.uploads.push(route.request().postDataBuffer()?.toString('latin1') ?? '')
    return route.fulfill({ status: 201, json: {} })
  })
  await page.route('**/api/admin/glossary/7/images/*', (route) => {
    calls.deletes.push(route.request().url().split('/').at(-1)!)
    return route.fulfill({ status: 204 })
  })
  await page.route('**/api/glossary/7', (route) => {
    if (!released) return route.fulfill({ json: entry([image(3, 'expired')], '처음 설명') })
    calls.refresh += 1
    return route.fulfill({ json: entry(refreshed(calls.refresh), '서버에서 바뀐 설명') })
  })
  await page.setViewportSize({ width: 1280, height: 900 })
  // 이미지 응답을 붙잡고 있어 load 이벤트가 오지 않으므로 DOM까지만 기다린다.
  await page.goto('/admin/glossary/7', { waitUntil: 'domcontentloaded' })
  await setDoc(editor(page, '설명'), '작성 중인 설명')
  await page.getByLabel('이미지 올리기 (선택, 한 장씩)').setInputFiles({ name: 'picked.png', mimeType: 'image/png', buffer: PNG })
  await expect(page.getByRole('img', { name: '새 이미지 미리보기' })).toBeVisible()
  return { calls, release, requested }
}

async function expectInputsKept(page: Page) {
  expect(await docOf(editor(page, '설명'))).toBe('작성 중인 설명')
  await expect.poll(() => loaded(page, '새 이미지 미리보기')).toBe(true)
  expect(await page.getByLabel('이미지 올리기 (선택, 한 장씩)').evaluate((el) => (el as HTMLInputElement).files?.[0]?.name)).toBe('picked.png')
}

test('AC-1·AC-2·AC-3 용어 폼: 만료된 이미지를 다시 불러와도 작성 중인 설명과 고른 파일이 남고 그대로 저장된다', async ({ page }) => {
  const { calls, release } = await openEditedForm(page, () => [image(3, 'fresh')])
  release()
  await expect.poll(() => loaded(page, '합성 그림 3')).toBe(true)
  expect(calls.refresh).toBe(1)
  await expectInputsKept(page)
  await page.getByRole('button', { name: '저장', exact: true }).click()
  await expect(page.getByText('사전 설명을 저장했어요.')).toBeVisible()
  expect(calls.saves).toEqual([{ label: 'ExampleTerm', body_markdown: '작성 중인 설명' }])
  expect(calls.uploads).toHaveLength(1)
  expect(calls.uploads[0]).toContain('filename="picked.png"')
  expect(calls.ai).toBe(0)
})

test('AC-1·AC-2·AC-3 용어 폼: 오래 열어 두어 이미지가 두 번 만료돼도 다시 보이고 입력이 남는다', async ({ page }) => {
  const { calls, release } = await openEditedForm(page, (count) => [image(3, 'fresh', `-${count}`)])
  release()
  await expectShown(page, '-1')
  await expireAgain(page)
  await expectShown(page, '-2')
  expect(calls.refresh).toBe(2)
  expect(calls.ai).toBe(0)
  await expectInputsKept(page)
})

test('AC-1·AC-2·AC-3 용어 폼: 새 URL도 실패하면 대체 글을 보이고, 입력이 남으며 그 이미지를 지울 수 있다', async ({ page }) => {
  const { calls, release, requested } = await openEditedForm(page, () => [image(3, 'expired', '-again')])
  release()
  const fallback = page.getByText('이미지를 불러오지 못했어요 (합성 그림 3)')
  await expect(fallback).toBeVisible()
  await page.waitForTimeout(300)
  expect(calls.refresh).toBe(1)
  expect(requested).toHaveLength(2)
  await expectInputsKept(page)
  await page.getByRole('button', { name: '이미지 삭제' }).first().click()
  await expect(fallback).toHaveCount(0)
  await expectInputsKept(page)
  await page.getByRole('button', { name: '저장', exact: true }).click()
  await expect.poll(() => calls.deletes).toEqual(['3'])
  expect(calls.uploads).toHaveLength(1)
  expect(calls.ai).toBe(0)
})
