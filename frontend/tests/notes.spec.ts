import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { fromMarkdown } from 'mdast-util-from-markdown'

test('강조 보정은 문서 전체의 코드·여러 줄 링크·이미지를 승인해도 거부한다', () => {
  const cases = [
    { body: '  \t**word **', type: 'code' },
    { body: '[\n**word **\n](https://example.test)', type: 'link' },
    { body: '![\n**word **\n](note-image:abc)', type: 'image' },
    { body: '[\n**word **\n][ref]\n\n[ref]: https://example.test', type: 'linkReference' },
    { body: '![\n**word **\n][ref]\n\n[ref]: note-image:abc', type: 'imageReference' },
  ]
  const backend = fileURLToPath(new URL('../../backend/', import.meta.url))
  for (const fixture of cases) {
    const types: string[] = []
    function visit(node: { type: string; children?: typeof node[] }) { types.push(node.type); node.children?.forEach(visit) }
    visit(fromMarkdown(fixture.body))
    expect(types).toContain(fixture.type)
    const result = JSON.parse(execFileSync('uv', ['run', '--no-sync', '--directory', backend, 'python', '-X', 'utf8', '-c',
      'import json,sys; from scripts.emphasis_recovery import survey,reviewed_changes; p=survey([{"id":1,"revision":1,"body_markdown":json.load(sys.stdin)}]); cs=p["notes"][0]["candidates"]; rejected=0\nfor c in cs:\n try: reviewed_changes(p,[c["candidate_id"]])\n except ValueError: rejected+=1\nprint(json.dumps({"eligible":sum(c["eligible"] for c in cs),"count":len(cs),"rejected":rejected,"changes":reviewed_changes(p,[])}))'],
    { input: JSON.stringify(fixture.body), encoding: 'utf8' }))
    expect(result.count).toBeGreaterThan(0)
    expect(result.eligible).toBe(0)
    expect(result.rejected).toBe(result.count)
    expect(result.changes).toEqual([])
  }
})

for (const width of [390, 1280]) {
  test(`강조 마이그레이션 전후 Mermaid·span·선택 위치 (${width}px)`, async ({ page }) => {
    const backend = fileURLToPath(new URL('../../backend/', import.meta.url))
    const result = JSON.parse(execFileSync('uv', ['run', '--no-sync', '--directory', backend, 'python', '-X', 'utf8', '-c',
      'import json; from dataclasses import asdict; from scripts.emphasis_recovery import survey,reviewed_changes; from app.glossary_spans import find_spans; body="😀 **한글용어 **(Example)\\n\\n```mermaid\\ngraph LR; A-->B\\n```"; plan=survey([{"id":11,"revision":1,"body_markdown":body}]); ids=[c["candidate_id"] for c in plan["notes"][0]["candidates"] if c["eligible"]]; after=reviewed_changes(plan,ids)[0]["after"]; print(json.dumps({"before":body,"after":after,"spans":[asdict(s) for s in find_spans(after,[(1,"한글용어")])]}))'],
    { encoding: 'utf8' }))
    await setup(page)
    await page.setViewportSize({ width, height: 844 })
    let applied = false
    await page.route('**/api/notes/11', route => route.fulfill({ json: {
      id: 11, revision: applied ? 2 : 1, title: '합성 마이그레이션', studied_on: null, subjects: [], sources: [],
      body_markdown: applied ? result.after : result.before, images: {}, glossary_terms: [], glossary_spans: applied ? result.spans : [],
    } }))
    await page.goto('/notes/11')
    const root = page.locator('[data-note-body]')
    await expect(root.locator('strong')).toHaveCount(0)
    await expect(root).toContainText('**한글용어 **')
    applied = true
    await page.reload()
    await expect(root.locator('strong')).toHaveText('한글용어')
    await expect(root.locator('[data-term-id="1"]')).toHaveText('한글용어')
    await expect(root.locator('img')).toHaveCount(1)
    await expect.poll(() => root.locator('img').evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0)
    const range = await root.evaluate(async element => {
      const { sourceRangeOfSelection } = await import('/src/notes/selection.ts')
      const selection = document.createRange()
      selection.selectNodeContents(element.querySelector('[data-term-id="1"]')!)
      return sourceRangeOfSelection(element, selection)
    })
    expect(range).not.toBeNull()
    expect(result.after.slice(range!.start, range!.end)).toBe('한글용어')
    expect([...result.after.slice(0, range!.start)].length).toBe(result.spans[0].start)
    expect([...result.after.slice(0, range!.end)].length).toBe(result.spans[0].end)
  })
}

test('MEG-430 AC-1·AC-3 괄호로 끝나는 굵은 글자와 조사: 굵게, 용어 밑줄, 선택 위치가 이모지 앞뒤에서 맞는다', async ({ page }) => {
  const backend = fileURLToPath(new URL('../../backend/', import.meta.url))
  const body = '😀 **출처(Origin)**는 😀 이것은**(출처)** 입니다 😀 출처'
  const spans: { start: number; end: number }[] = JSON.parse(execFileSync('uv', ['run', '--no-sync', '--directory', backend, 'python', '-X', 'utf8', '-c',
    'import json,sys; from dataclasses import asdict; from app.glossary_spans import find_spans; print(json.dumps([asdict(s) for s in find_spans(json.load(sys.stdin),[(1,"출처"),(2,"Origin")])]))'],
  { input: JSON.stringify(body), encoding: 'utf8' }))
  await setup(page)
  await page.route('**/api/notes/11', route => route.fulfill({ json: {
    id: 11, revision: 1, title: '합성 강조', studied_on: null, subjects: [], sources: [],
    body_markdown: body, images: {}, glossary_terms: [], glossary_spans: spans,
  } }))
  await page.goto('/notes/11')
  const root = page.locator('[data-note-body]')
  await expect(root.locator('strong')).toHaveText(['출처(Origin)', '(출처)'])
  await expect(root).toHaveText('😀 출처(Origin)는 😀 이것은(출처) 입니다 😀 출처')
  const terms = root.locator('[data-term-id]')
  await expect(terms).toHaveText(['출처', 'Origin', '출처', '출처'])
  const ranges = await root.evaluate(async element => {
    const { sourceRangeOfSelection } = await import('/src/notes/selection.ts')
    return [...element.querySelectorAll('[data-term-id]')].map(term => {
      const selection = document.createRange()
      selection.selectNodeContents(term)
      return sourceRangeOfSelection(element, selection)
    })
  })
  expect(ranges.map(range => body.slice(range!.start, range!.end))).toEqual(['출처', 'Origin', '출처', '출처'])
  // 화면 위치는 UTF-16, 서버 위치는 코드포인트다
  expect(ranges.map(range => [[...body.slice(0, range!.start)].length, [...body.slice(0, range!.end)].length]))
    .toEqual(spans.map(span => [span.start, span.end]))
})

for (const width of [390, 1280]) {
  test(`Notion 강조 공백 가져오기와 실제 span·선택 위치 (${width}px)`, async ({ page }) => {
    const backend = fileURLToPath(new URL('../../backend/', import.meta.url))
    const items = [
      { plain_text: '😀 시작 ' },
      { plain_text: '한글용어 ', annotations: { bold: true } },
      { plain_text: ' 기울임 ', annotations: { italic: true } },
      { plain_text: '복합 ', annotations: { bold: true, italic: true } },
      { plain_text: 'A* ', annotations: { bold: true } },
      { plain_text: '코드*', annotations: { code: true } },
    ]
    const result = JSON.parse(execFileSync('uv', ['run', '--no-sync', '--directory', backend, 'python', '-X', 'utf8', '-c',
      'import json,sys; from dataclasses import asdict; from scripts.notion_content import rich_text; from app.glossary_spans import find_spans; body=rich_text(json.load(sys.stdin)); print(json.dumps({"body":body,"spans":[asdict(s) for s in find_spans(body,[(1,"한글용어")])]}))'],
    { input: JSON.stringify(items), encoding: 'utf8' }))
    const tree = fromMarkdown(result.body)
    const types: string[] = []
    function visit(node: { type: string; children?: typeof node[] }) { types.push(node.type); node.children?.forEach(visit) }
    visit(tree)
    expect(types.filter(t => t === 'strong')).toHaveLength(3)
    expect(types.filter(t => t === 'emphasis')).toHaveLength(2)
    await setup(page)
    await page.setViewportSize({ width, height: 844 })
    await page.route('**/api/notes/11', route => route.fulfill({ json: {
      id: 11, revision: 2, title: '합성 강조 회귀', studied_on: null, subjects: [], sources: [],
      body_markdown: result.body, images: {}, glossary_terms: [], glossary_spans: result.spans,
    } }))
    await page.goto('/notes/11')
    const root = page.locator('[data-note-body]')
    expect(await root.textContent()).toBe(items.map(i => i.plain_text).join(''))
    await expect(root.locator('strong').first()).toHaveText('한글용어')
    await expect(root.locator('em strong')).toHaveText('복합')
    await expect(root.locator('[data-term-id="1"]')).toHaveText('한글용어')
    const range = await root.evaluate(async element => {
      const { sourceRangeOfSelection } = await import('/src/notes/selection.ts')
      const selection = document.createRange()
      selection.selectNodeContents(element.querySelector('[data-term-id="1"]')!)
      return sourceRangeOfSelection(element, selection)
    })
    // DOM source ranges are UTF-16; the API contract uses codepoints.
    expect(range).not.toBeNull()
    expect({ start: [...result.body.slice(0, range!.start)].length,
      end: [...result.body.slice(0, range!.end)].length })
      .toEqual({ start: result.spans[0].start, end: result.spans[0].end })
    expect(result.body.slice(range!.start, range!.end)).toBe('한글용어')
  })
}

// Exercise the real importer output, not a hand-written approximation of Markdown.
function importedBody() {
  const backend = fileURLToPath(new URL('../../backend/', import.meta.url))
  const fixture = readFileSync(new URL('../../backend/tests/fixtures/notion_nested_blocks.json', import.meta.url), 'utf8')
  return execFileSync('uv', ['run', '--no-sync', '--directory', backend, 'python', '-c',
    'import json,sys; from types import SimpleNamespace; from scripts.notion_content import convert; tree=json.load(sys.stdin); print(convert(SimpleNamespace(children=lambda key: tree[key]), "00000000-0000-4000-8000-000000000001").markdown)'],
  { input: fixture, encoding: 'utf8' }).trimEnd()
}

for (const width of [390, 1280]) {
  test(`가져온 토글 코드·표를 구조와 원문 위치를 유지해 표시한다 (${width}px)`, async ({ page }) => {
    const body = importedBody()
    await setup(page)
    await page.setViewportSize({ width, height: 844 })
    const start = [...body.slice(0, body.indexOf('ExampleTerm'))].length
    await page.route('**/api/notes/11', (route) => route.fulfill({ json: {
      id: 11, revision: 1, title: 'Imported synthetic note', studied_on: null, subjects: [], sources: [],
      body_markdown: body, images: {}, glossary_terms: [],
      glossary_spans: [{ start, end: start + 'ExampleTerm'.length, term_id: 1 }],
    } }))
    await page.goto('/notes/11')
    const root = page.locator('[data-note-body]')
    await expect(root.locator('pre code')).toHaveText(['print(1)\n\nprint(2)', 'nested()'])
    await expect(root.getByRole('table')).toHaveCount(1)
    await expect(root.getByRole('columnheader')).toHaveText(['Name', 'Value'])
    await expect(root.getByRole('cell')).toHaveText(['ExampleTerm', 'A | B', '<script>bad()</script>', 'Reference'])
    await expect(root.locator('td strong')).toHaveText('ExampleTerm')
    await expect(root.locator('[data-term-id="1"]')).toHaveText('ExampleTerm')
    await expect(root.getByRole('link', { name: 'Reference' })).toHaveAttribute('href', 'https://example.test/reference')
    await expect(root.locator('script')).toHaveCount(0)
    await expect(root.getByText('Child paragraph', { exact: true })).toBeVisible()
    const range = await root.evaluate(async (element) => {
      const { sourceRangeOfSelection } = await import('/src/notes/selection.ts')
      const term = element.querySelector('[data-term-id="1"]')!
      const selection = document.createRange()
      selection.selectNodeContents(term)
      return sourceRangeOfSelection(element, selection)
    })
    expect(range && body.slice(range.start, range.end)).toBe('ExampleTerm')
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  })
}

const subjects = [{ id: 1, name: '네트워크', note_count: 2 }, { id: 2, name: 'AI', note_count: 1 }]
const notes = [
  { id: 11, title: '네트워크 기초', studied_on: '2026-10-14', subjects: [subjects[0]], parent_note_id: null },
  { id: 12, title: '연결과 학습', studied_on: null, subjects, parent_note_id: null },
]
async function setup(page: Page, operator = false) {
  await page.route('**/api/me', (route) => route.fulfill({ json: operator ? { authenticated: true, role: 'operator' } : { authenticated: false } }))
  await page.route('**/api/notes?*', (route) => {
    const subject = new URL(route.request().url()).searchParams.get('subject_id')
    return route.fulfill({ json: { subjects, notes: notes.filter((note) => note.subjects.some((s) => String(s.id) === subject)) } })
  })
  await page.route('**/api/notes', (route) => route.fulfill({ json: { subjects, notes } }))
}

test('AC-1·AC-2 과목 선택, 노트 열기, 뒤로 돌아오기', async ({ page }, testInfo) => {
  await setup(page)
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/')
  await expect(page.getByRole('region', { name: '노트 목록' }).getByRole('link')).toHaveCount(2)
  await testInfo.attach('목록 기본', { body: await page.screenshot(), contentType: 'image/png' })
  await page.getByRole('button', { name: 'AI', exact: true }).click()
  await expect(page).toHaveURL(/subject_id=2$/)
  await expect(page.getByRole('button', { name: 'AI', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByRole('link', { name: /네트워크 기초/ })).toHaveCount(0)
  await expect(page.getByRole('link', { name: /연결과 학습/ })).toBeVisible()
  await expect(page.getByText('null')).toHaveCount(0)
  await testInfo.attach('과목 선택', { body: await page.screenshot(), contentType: 'image/png' })
  await page.route('**/api/notes/12', (route) => route.fulfill({ json: { id: 12, revision: 1, title: '연결과 학습 노트', studied_on: null, subjects: [], sources: [], body_markdown: '본문', images: {}, glossary_terms: [], glossary_spans: [] } }))
  await page.getByRole('link', { name: /연결과 학습/ }).click()
  await expect(page).toHaveURL(/\/notes\/12$/)
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('연결과 학습 노트')
  await testInfo.attach('노트 읽기 경로', { body: await page.screenshot(), contentType: 'image/png' })
  await page.goBack()
  await expect(page.getByRole('button', { name: 'AI', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByRole('region', { name: '노트 목록' }).getByRole('link')).toHaveCount(1)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
})

test('빈 전체 목록과 빈 과목은 안내를 표시한다', async ({ page }) => {
  await setup(page)
  await page.route('**/api/notes', (route) => route.fulfill({ json: { subjects: [], notes: [] } }))
  await page.goto('/')
  await expect(page.getByText('아직 볼 수 있는 노트가 없어요.')).toBeVisible()
  await page.goto('/?subject_id=999')
  await expect(page.getByText('이 과목에는 노트가 없어요.')).toBeVisible()
  await page.getByRole('button', { name: '전체', exact: true }).click()
  await expect(page).toHaveURL(/\/$/)
})

test('조회 실패 안내 후 선택한 과목을 재시도한다', async ({ page }) => {
  await setup(page)
  let failed = true
  await page.route('**/api/notes?*', (route) => failed
    ? route.fulfill({ status: 503, json: { error: { code: 'service_unavailable', message: 'secret server detail', request_id: 'synthetic' } } })
    : route.fulfill({ json: { subjects, notes: [notes[1]] } }))
  await page.goto('/')
  await page.getByRole('button', { name: 'AI', exact: true }).click()
  await expect(page.getByRole('alert')).toContainText('노트를 불러오지 못했어요')
  await expect(page.getByText('secret server detail')).toHaveCount(0)
  await expect(page.getByRole('region', { name: '노트 목록' }).getByRole('link')).toHaveCount(0)
  failed = false
  await page.getByRole('button', { name: '다시 시도' }).click()
  await expect(page.getByRole('link', { name: /연결과 학습/ })).toBeVisible()
  await expect(page).toHaveURL(/subject_id=2$/)
})

test('늦은 과목 응답이 최신 선택을 덮어쓰지 않는다', async ({ page }) => {
  await setup(page)
  let release: () => void = () => {}
  let started: () => void = () => {}
  const held = new Promise<void>((resolve) => { release = resolve })
  const requested = new Promise<void>((resolve) => { started = resolve })
  await page.route('**/api/notes?subject_id=1', async (route) => {
    started()
    await held
    await route.fulfill({ json: { subjects, notes: [notes[0]] } }).catch(() => {})
  })
  await page.goto('/')
  await page.getByRole('button', { name: '네트워크', exact: true }).click()
  await requested
  await expect(page.getByRole('status')).toContainText('불러오는 중')
  await page.getByRole('button', { name: 'AI', exact: true }).click()
  await expect(page.getByRole('link', { name: /연결과 학습/ })).toBeVisible()
  release()
  await expect(page.getByRole('button', { name: 'AI', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByRole('link', { name: /네트워크 기초/ })).toHaveCount(0)
})

test('운영자 헤더와 서버가 반환한 비공개 노트를 표시한다', async ({ page }, testInfo) => {
  await setup(page, true)
  await page.route('**/api/notes', (route) => route.fulfill({ json: { subjects, notes: [{ ...notes[0], title: '운영자 비공개 노트', is_published: false, revision: 1, needs_review: true }] } }))
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/')
  await page.getByRole('button', { name: '내 계정(운영자)', exact: true }).click()
  await expect(page.getByRole('menuitem', { name: '운영자 메뉴' })).toHaveAttribute('href', '/admin')
  await page.keyboard.press('Escape')
  await expect(page.getByRole('link', { name: /운영자 비공개 노트/ })).toBeVisible()
  await testInfo.attach('운영자 목록', { body: await page.screenshot(), contentType: 'image/png' })
})

test('일반 사용자와 좁은 화면에서 목록·키보드 조작을 제공한다', async ({ page }) => {
  await setup(page)
  await page.route('**/api/me', (route) => route.fulfill({ json: { authenticated: true, role: 'member' } }))
  await page.setViewportSize({ width: 320, height: 700 })
  await page.goto('/')
  await expect(page.getByRole('button', { name: '내 계정', exact: true })).toBeVisible()
  await page.getByRole('button', { name: '내 계정', exact: true }).click()
  await expect(page.getByRole('menuitem')).toHaveText(['내 정보', '로그아웃'])
  await page.keyboard.press('Escape')
  await expect(page.getByRole('link', { name: '오늘의 퀴즈' })).toHaveAttribute('href', '/quiz')
  const ai = page.getByRole('button', { name: 'AI', exact: true })
  await ai.focus()
  await page.keyboard.press('Enter')
  await expect(page.getByRole('region', { name: '노트 목록' }).getByRole('link')).toHaveCount(1)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
})

test('네트워크 오류와 잘못된 과목을 복구할 수 있다', async ({ page }) => {
  await setup(page)
  await page.route('**/api/notes', (route) => route.abort('failed'))
  await page.goto('/')
  await expect(page.getByRole('alert')).toContainText('노트를 불러오지 못했어요')
  await page.unroute('**/api/notes')
  await page.route('**/api/notes', (route) => route.fulfill({ json: { subjects, notes } }))
  await page.getByRole('button', { name: '다시 시도' }).click()
  await expect(page.getByRole('region', { name: '노트 목록' }).getByRole('link')).toHaveCount(2)
  await page.route('**/api/notes?subject_id=bad', (route) => route.fulfill({ status: 422, json: { error: { code: 'validation_failed', message: 'invalid', request_id: 'synthetic' } } }))
  await page.goto('/?subject_id=bad')
  await expect(page.getByRole('alert')).toContainText('과목을 확인할 수 없어요')
  await page.getByRole('button', { name: '전체', exact: true }).click()
  await expect(page.getByRole('region', { name: '노트 목록' }).getByRole('link')).toHaveCount(2)
})

// MEG-74 노트 읽기(F1-2). 브라우저의 실제 fetch 경로로 E05 응답을 합성해 시험한다. 실제 백엔드의 E05는 아직 없어 확인하지 못한다.
test('이미지가 열리지 않으면 E05를 다시 부르고, 새 URL도 실패하면 대체 글로 보인다', async ({ page }) => {
  await page.route('**/api/me', (route) => route.fulfill({ json: { authenticated: false } }))
  // 실제 E05 모양(note-image 토큰)의 응답을 가로채 이미지 URL을 깨뜨린다. 응답 횟수를 센다.
  let calls = 0
  const failedImages: string[] = []
  page.on('requestfailed', (request) => { if (request.url().includes('/broken-')) failedImages.push(request.url()) })
  await page.route('**/api/notes/99', (route) => {
    calls += 1
    return route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({
        id: 99, revision: 1, title: '이미지 시험', studied_on: null, subjects: [], sources: [],
        body_markdown: '앞 ![그림](note-image:blk-1) 뒤',
        images: { 'blk-1': { url: `http://127.0.0.1:1/broken-${calls}.png`, alt: '그림', expires_at: '2026-10-23T05:35:00Z' } },
        glossary_terms: [], glossary_spans: [],
      }),
    })
  })
  await page.goto('/notes/99')
  await expect(page.getByText('이미지를 불러오지 못했어요')).toBeVisible()
  // 처음 URL과 다시 받은 URL이 각각 한 번씩만 실패하고 더 되풀이하지 않는다(개발 서버의 StrictMode가 E05를 한 번 더 부를 수 있어 호출 수로는 세지 않는다)
  await page.waitForTimeout(500)
  expect(failedImages).toHaveLength(2)
  expect(new Set(failedImages).size).toBe(2)
  expect(calls).toBeGreaterThanOrEqual(2)
})

test('본문 속 HTML은 해석하지 않고 글자 그대로 보인다', async ({ page }) => {
  await page.route('**/api/me', (route) => route.fulfill({ json: { authenticated: false } }))
  await page.route('**/api/notes/98', (route) => route.fulfill({
    status: 200, contentType: 'application/json',
    body: JSON.stringify({
      id: 98, revision: 1, title: 'HTML 시험', studied_on: null, subjects: [], sources: [],
      body_markdown: '<b>굵게 아님</b> <img src=x onerror="window.__xss=1">\n\n[나쁜 링크](javascript:window.__xss=1)',
      images: {}, glossary_terms: [], glossary_spans: [],
    }),
  }))
  await page.goto('/notes/98')
  await expect(page.getByText('<b>굵게 아님</b>')).toBeVisible()
  await expect(page.locator('[data-note-body] b')).toHaveCount(0)
  await expect(page.locator('[data-note-body] img')).toHaveCount(0)
  await expect(page.getByRole('link', { name: '나쁜 링크' })).toHaveCount(0)
  expect(await page.evaluate(() => (window as unknown as { __xss?: number }).__xss)).toBeUndefined()
})


// AC-3 안 되는 경우: 위치를 계산하지 못하는 글자(들여쓴 코드 블록, 지원하지 않는 이름 엔티티)에 걸친 선택은 추정하지 않고 null이다.
test('위치를 계산하지 못하는 글자에 걸친 선택은 null이다', async ({ page }) => {
  await page.route('**/api/me', (route) => route.fulfill({ json: { authenticated: false } }))
  await page.route('**/api/notes/97', (route) => route.fulfill({
    status: 200, contentType: 'application/json',
    body: JSON.stringify({
      id: 97, revision: 1, title: '위치 시험', studied_on: null, subjects: [], sources: [],
      body_markdown: '앞 글자\n\n    들여쓴 코드\n\n&eacute; 뒤 글자\n\n정상 글자',
      images: {}, glossary_terms: [], glossary_spans: [],
    }),
  }))
  await page.goto('/notes/97')
  await expect(page.getByText('들여쓴 코드')).toBeVisible()
  const result = (from: string, to: string) => page.evaluate(async ({ from, to }) => {
    const { sourceRangeOfSelection } = await import('/src/notes/selection.ts')
    const root = document.querySelector('[data-note-body]')!
    const find = (needle: string) => {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
      for (let node = walker.nextNode(); node; node = walker.nextNode()) if (node.textContent?.includes(needle)) return node as Text
      throw new Error(needle)
    }
    const a = find(from)
    const b = find(to)
    const range = document.createRange()
    range.setStart(a, 0)
    range.setEnd(b, b.textContent!.length)
    return sourceRangeOfSelection(root, range)
  }, { from, to })
  expect(await result('들여쓴 코드', '들여쓴 코드')).toBeNull()
  expect(await result('앞 글자', '들여쓴 코드')).toBeNull() // 위치를 모르는 글자가 범위 안에 끼어 있다
  expect(await result('뒤 글자', '뒤 글자')).toBeNull() // 지원하지 않는 엔티티가 든 글 덩어리(문단) 전체가 계산 불가다
  expect(await result('정상 글자', '정상 글자')).not.toBeNull() // 다른 문단은 그대로 계산된다
})

// PR #55 AI 리뷰 P2 ① E05를 다시 불러도 이미지 URL이 같으면 img의 src가 그대로라 다시 불러오지 않는다. 실패로 닫고 대체 글을 보여야 한다.
test('E05를 다시 불러도 이미지 URL이 같으면 대체 글로 닫는다', async ({ page }) => {
  await page.route('**/api/me', (route) => route.fulfill({ json: { authenticated: false } }))
  let calls = 0
  await page.route('**/api/notes/96', (route) => {
    calls += 1
    return route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({
        id: 96, revision: 1, title: '같은 URL 시험', studied_on: null, subjects: [], sources: [],
        body_markdown: '앞 ![그림](note-image:blk-1) 뒤',
        images: { 'blk-1': { url: 'http://127.0.0.1:1/same.png', alt: '그림', expires_at: '2026-10-23T05:35:00Z' } },
        glossary_terms: [], glossary_spans: [],
      }),
    })
  })
  await page.goto('/notes/96')
  await expect(page.getByText('이미지를 불러오지 못했어요')).toBeVisible()
  await page.waitForTimeout(300)
  expect(calls).toBeGreaterThanOrEqual(2)
  expect(calls).toBeLessThanOrEqual(3) // StrictMode의 첫 호출 한 번이 더 있을 수 있다
})

// PR #55 AI 리뷰 P2 ② 선택이 본문 밖이나 위치 없는 글자(이미지 대체 문구)에 걸치면 본문 부분만 잘라 돌려주지 않고 null이어야 한다.
test('선택이 본문 밖이나 이미지 대체 문구에 걸치면 null이다', async ({ page }) => {
  await page.route('**/api/me', (route) => route.fulfill({ json: { authenticated: false } }))
  await page.route('**/api/notes/95', (route) => route.fulfill({
    status: 200, contentType: 'application/json',
    body: JSON.stringify({
      id: 95, revision: 1, title: '선택 시험', studied_on: null, subjects: [], sources: [],
      body_markdown: 'abc ![그림](note-image:blk-1)',
      images: { 'blk-1': { url: 'http://127.0.0.1:1/x.png', alt: '그림', expires_at: '2026-10-23T05:35:00Z' } },
      glossary_terms: [], glossary_spans: [],
    }),
  }))
  await page.goto('/notes/95')
  await expect(page.getByText('이미지를 불러오지 못했어요')).toBeVisible()
  const select = (from: { selector: string; offset: number }, to: { selector: string; offset: number }) => page.evaluate(async ({ from, to }) => {
    const { sourceRangeOfSelection } = await import('/src/notes/selection.ts')
    const root = document.querySelector('[data-note-body]')!
    const textOf = (selector: string) => {
      const walker = document.createTreeWalker(document.querySelector(selector)!, NodeFilter.SHOW_TEXT)
      return walker.nextNode() as Text
    }
    const a = textOf(from.selector)
    const b = textOf(to.selector)
    const range = document.createRange()
    range.setStart(a, from.offset)
    range.setEnd(b, to.offset)
    return sourceRangeOfSelection(root, range)
  }, { from, to })
  const bodyText = '[data-note-body] [data-src]'
  const fallback = '[data-note-body] [role="img"]'
  // 본문 글자만 고르면 계산된다
  expect(await select({ selector: bodyText, offset: 1 }, { selector: bodyText, offset: 3 })).toEqual({ start: 1, end: 3 })
  // 본문에서 이미지 대체 문구까지 걸치면 null
  expect(await select({ selector: bodyText, offset: 1 }, { selector: fallback, offset: 5 })).toBeNull()
  // 제목에서 본문까지 걸치면 null
  expect(await select({ selector: 'h1', offset: 0 }, { selector: bodyText, offset: 3 })).toBeNull()
})

// MEG-76 용어 바텀시트의 E06·E07 호출 규칙. 브라우저의 실제 fetch 경로로 서버 응답을 합성해 호출 횟수와 실패 분기를 시험한다.
// 실제 백엔드의 E06·E07은 이 시험이 확인하지 못한다.
const termNote = {
  id: 11, revision: 1, title: '용어 시험', studied_on: null, subjects: [], sources: [],
  body_markdown: '앞 ExampleTerm 뒤', images: {},
  glossary_terms: [{ term_id: 7, key: 'exampleterm', label: 'ExampleTerm' }],
  glossary_spans: [{ term_id: 7, start: 2, end: 13 }],
}
const glossary = (images: { id: number; url: string; alt: string }[] = []) => ({
  term: { id: 7, key: 'exampleterm', label: 'ExampleTerm' }, body_markdown: '합성 설명 문장입니다.', images,
})
const serverError = (status: number) => ({
  status,
  json: { error: { code: status === 404 ? 'not_found' : status === 429 ? 'rate_limited' : 'internal_error', message: 'x', request_id: 'r-test-0001' } },
})

type TermRoutes = {
  member?: boolean
  glossaryStatus?: number // 200이 아니면 그 상태의 오류로 답한다
  glossaryBody?: () => object
  viewStatus?: number // 200이 아니면 그 상태의 오류로 답한다
  recorded?: boolean
}

// 노트·사전·열람 기록 응답을 합성하고 E06·E07 호출 횟수를 센다.
async function setupTerm(page: Page, options: TermRoutes = {}) {
  const calls = { glossary: 0, views: 0, viewBodies: [] as unknown[] }
  await page.route('**/api/me', (route) => route.fulfill({
    json: options.member ? { authenticated: true, role: 'member', display_name: '합성 사용자' } : { authenticated: false },
  }))
  await page.route('**/api/notes/11', (route) => route.fulfill({ json: termNote }))
  await page.route('**/api/glossary/7', (route) => {
    calls.glossary += 1
    if (options.glossaryStatus && options.glossaryStatus !== 200) return route.fulfill(serverError(options.glossaryStatus))
    return route.fulfill({ json: (options.glossaryBody ?? glossary)() })
  })
  await page.route('**/api/term-views', (route) => {
    calls.views += 1
    calls.viewBodies.push(route.request().postDataJSON())
    if (options.viewStatus && options.viewStatus !== 200) return route.fulfill(serverError(options.viewStatus))
    return route.fulfill({ json: { recorded: options.recorded ?? Boolean(options.member) } })
  })
  return calls
}

const termLink = (page: Page) => page.getByRole('link', { name: 'ExampleTerm' })
const termSheet = (page: Page) => page.getByRole('dialog', { name: 'ExampleTerm' })
const viewNotice = (page: Page) => page.getByText('열람 기록을 저장하지 못했어요')

test('E07은 E06 성공 뒤 열 때마다 한 번, 용어 번호와 함께 부른다', async ({ page }) => {
  const calls = await setupTerm(page, { member: true })
  await page.goto('/notes/11')
  await termLink(page).click()
  await expect(termSheet(page).getByText('합성 설명 문장입니다.')).toBeVisible()
  await expect.poll(() => calls.views).toBe(1)
  expect(calls.viewBodies).toEqual([{ term_id: 7 }])
  await expect(viewNotice(page)).toHaveCount(0)
  // 닫았다 다시 열면 새로 한 번 더(열기당 한 번)
  await page.keyboard.press('Escape')
  await termLink(page).click()
  await expect(termSheet(page).getByText('합성 설명 문장입니다.')).toBeVisible()
  await expect.poll(() => calls.views).toBe(2)
})

test('방문자도 E07을 부르고 recorded: false는 정상이라 안내도 로그인 시트도 뜨지 않는다', async ({ page }) => {
  const calls = await setupTerm(page, { member: false })
  await page.goto('/notes/11')
  await termLink(page).click()
  await expect(termSheet(page).getByText('합성 설명 문장입니다.')).toBeVisible()
  await expect.poll(() => calls.views).toBe(1)
  await page.waitForTimeout(300)
  await expect(viewNotice(page)).toHaveCount(0)
  await expect(page.getByRole('dialog', { name: '로그인이 필요해요' })).toHaveCount(0)
})

for (const [name, options] of [
  ['recorded: false', { recorded: false }],
  ['500 실패', { viewStatus: 500 }],
] as const) {
  test(`로그인 상태에서 E07이 ${name}이면 설명은 유지하고 짧게 안내하며 로그인 안내는 띄우지 않는다`, async ({ page }) => {
    const calls = await setupTerm(page, { member: true, ...options })
    await page.goto('/notes/11')
    await termLink(page).click()
    await expect(viewNotice(page)).toBeVisible()
    await expect(termSheet(page).getByText('합성 설명 문장입니다.')).toBeVisible()
    expect(calls.views).toBe(1)
    await expect(page.getByRole('dialog', { name: '로그인이 필요해요' })).toHaveCount(0)
  })
}

test('E06이 404면 안내만 보이고 열람은 기록하지 않는다', async ({ page }) => {
  const calls = await setupTerm(page, { glossaryStatus: 404 })
  await page.goto('/notes/11')
  await termLink(page).click()
  await expect(termSheet(page).getByText('설명을 찾을 수 없어요')).toBeVisible()
  await page.waitForTimeout(300)
  expect(calls.views).toBe(0)
})

test('E06이 실패하면 오류와 다시 시도가 보이고, 다시 시도해 성공하면 열람을 한 번 기록한다', async ({ page }) => {
  const calls = await setupTerm(page, { glossaryStatus: 500 })
  await page.goto('/notes/11')
  await termLink(page).click()
  await expect(termSheet(page).getByRole('alert')).toContainText('설명을 불러오지 못했어요')
  expect(calls.views).toBe(0)
  await page.unroute('**/api/glossary/7')
  await page.route('**/api/glossary/7', (route) => route.fulfill({ json: glossary() }))
  await termSheet(page).getByRole('button', { name: '다시 시도' }).click()
  await expect(termSheet(page).getByText('합성 설명 문장입니다.')).toBeVisible()
  await expect.poll(() => calls.views).toBe(1)
})

test('이미지가 안 열리면 E06을 한 번 다시 부르고, 재실패하면 대체 글을 보이며 E07은 다시 보내지 않는다', async ({ page }) => {
  let n = 0
  const failedImages: string[] = []
  page.on('requestfailed', (request) => { if (request.url().includes('/glossary-broken-')) failedImages.push(request.url()) })
  const calls = await setupTerm(page, {
    member: true,
    glossaryBody: () => {
      n += 1
      return glossary([{ id: 3, url: `http://127.0.0.1:1/glossary-broken-${n}.png`, alt: '합성 구조도' }])
    },
  })
  await page.goto('/notes/11')
  await termLink(page).click()
  await expect(termSheet(page).getByText('이미지를 불러오지 못했어요')).toBeVisible()
  await page.waitForTimeout(500)
  // 처음 URL과 다시 받은 URL이 각각 한 번씩만 실패하고 더 되풀이하지 않는다
  expect(new Set(failedImages).size).toBe(failedImages.length)
  expect(failedImages.length).toBeLessThanOrEqual(2)
  // 이미지 때문에 E06을 다시 받아도 E07은 열기당 한 번이다
  expect(calls.views).toBe(1)
})

// PR #58 Codex 리뷰 P2: 다시 받은 E06 응답에서 실패한 이미지가 빠지면 이미지 영역이 대체 글도 없이 사라졌다.
test('E06을 다시 불러 응답에서 이미지가 빠져도 대체 글로 보이고 설명은 유지되며 E07은 다시 보내지 않는다', async ({ page }) => {
  let imageFailed = false
  page.on('requestfailed', (request) => { if (request.url().includes('/glossary-dropped.png')) imageFailed = true })
  const calls = await setupTerm(page, {
    member: true,
    // 이미지가 한 번 실패한 뒤(다시 받는 요청)에는 이미지 목록이 비어 온다
    glossaryBody: () => glossary(imageFailed ? [] : [{ id: 3, url: 'http://127.0.0.1:1/glossary-dropped.png', alt: '합성 구조도' }]),
  })
  await page.goto('/notes/11')
  await termLink(page).click()
  await expect(termSheet(page).getByText('이미지를 불러오지 못했어요')).toBeVisible()
  await expect(termSheet(page).getByText('(합성 구조도)')).toBeVisible()
  await expect(termSheet(page).getByText('합성 설명 문장입니다.')).toBeVisible()
  await page.waitForTimeout(300)
  expect(calls.views).toBe(1)
  await expect(viewNotice(page)).toHaveCount(0)
})

test('E06을 다시 불러도 이미지 URL이 같으면 대체 글로 닫는다', async ({ page }) => {
  const calls = await setupTerm(page, { glossaryBody: () => glossary([{ id: 3, url: 'http://127.0.0.1:1/glossary-same.png', alt: '합성 구조도' }]) })
  await page.goto('/notes/11')
  await termLink(page).click()
  await expect(termSheet(page).getByText('이미지를 불러오지 못했어요')).toBeVisible()
  await page.waitForTimeout(300)
  expect(calls.glossary).toBeGreaterThanOrEqual(2)
  expect(calls.glossary).toBeLessThanOrEqual(4) // StrictMode의 첫 호출이 더 있을 수 있다
  expect(calls.views).toBe(1)
})

// MEG-77 로그인 안내 시트의 오류 분기. 브라우저의 실제 fetch 경로로 서버 응답을 합성한다.
// handleLoginRequired는 HTTP 401이면서 code가 login_required일 때만 시트를 연다. 그 밖은 호출한 화면의 기존 오류 처리다.
// 실제 백엔드의 401은 이 시험이 확인하지 못한다.
const errorBody = (code: string, message: string) => ({ error: { code, message, request_id: 'r-test-0001' } })

for (const [name, status, code, message, opens] of [
  ['401 login_required는 시트를 연다', 401, 'login_required', 'Login is required', true],
  ['403 login_required(상태가 다름)는 시트를 열지 않는다', 403, 'login_required', 'Login is required', false],
  ['401 invalid_credentials(code가 다름)는 시트를 열지 않는다', 401, 'invalid_credentials', 'Invalid email or password', false],
  ['401이어도 message만 같고 code가 다르면 시트를 열지 않는다', 401, 'something_else', 'Login is required', false],
  ['500 서버 오류는 시트를 열지 않는다', 500, 'internal_error', 'Internal server error', false],
  ['429 요청 과다는 시트를 열지 않는다', 429, 'rate_limited', 'Too many requests', false],
] as const) {
  test(`즐겨찾기 ${name}`, async ({ page }) => {
    await page.route('**/api/me', (route) => route.fulfill({ json: { authenticated: false } }))
    await page.route('**/api/favorites/7', (route) => route.fulfill({ status, json: errorBody(code, message) }))
    await page.goto('/dev/components')
    const demo = page.getByRole('region', { name: '로그인 안내 시트 (MEG-77)' })
    await demo.getByRole('button', { name: '즐겨찾기', exact: true }).click()
    const sheet = page.getByRole('dialog', { name: '로그인이 필요해요' })
    if (opens) {
      await expect(sheet).toBeVisible()
      await expect(page.getByTestId('favorite-status')).toHaveText('')
    } else {
      // 기존 오류 처리(데모의 실패 문구)로 넘어가고 시트는 열리지 않는다
      await expect(page.getByTestId('favorite-status')).toHaveText('즐겨찾기를 저장하지 못했어요')
      await expect(sheet).toHaveCount(0)
    }
    // 어느 경우에도 저장 성공 표시와 눌림 상태는 남지 않는다
    await expect(demo.getByRole('button', { name: '즐겨찾기함' })).toHaveCount(0)
  })
}

test('AI 설명도 401 login_required만 시트를 열고 다른 오류는 기존 오류 처리로 넘어간다', async ({ page }) => {
  await page.route('**/api/me', (route) => route.fulfill({ json: { authenticated: false } }))
  let status = 500
  await page.route('**/api/ai/explanations', (route) => route.fulfill(
    status === 401 ? { status, json: errorBody('login_required', 'Login is required') } : { status, json: errorBody('internal_error', 'Internal server error') },
  ))
  await page.goto('/dev/components')
  const demo = page.getByRole('region', { name: '로그인 안내 시트 (MEG-77)' })
  const sheet = page.getByRole('dialog', { name: '로그인이 필요해요' })
  await demo.getByRole('button', { name: 'AI 설명', exact: true }).click()
  await expect(page.getByTestId('ai-status')).toHaveText('AI 설명을 불러오지 못했어요')
  await expect(sheet).toHaveCount(0)
  status = 401
  await demo.getByRole('button', { name: 'AI 설명', exact: true }).click()
  await expect(sheet).toBeVisible()
})

// MEG-90 용어 시트 안 즐겨찾기(E08)의 요청 규칙과 오류 분기. 브라우저의 실제 fetch 경로로 서버 응답을 합성해 요청 횟수·본문·실패 처리를 시험한다.
// 실제 백엔드의 E08과 서버 측 "저장되지 않음"은 이 시험이 확인하지 못한다.
type FavoriteRoutes = {
  member?: boolean
  initialFavorite?: boolean // E06의 is_favorite(로그인 사용자만 응답에 포함)
  favoriteResponse?: () => { status: number; body?: object } | null // null이면 정상 저장
  delayMs?: number
  gate?: Promise<void> // 이 약속이 풀릴 때까지 E08 응답을 보류한다(요청 중 시트를 닫는 경우를 시험한다)
  note?: object // 노트 응답을 바꾼다(같은 용어가 여러 번 나오는 본문 등)
}

async function setupFavorite(page: Page, options: FavoriteRoutes = {}) {
  const calls = { favorites: 0, bodies: [] as unknown[], glossary: 0 }
  let saved = options.initialFavorite ?? false
  await page.route('**/api/me', (route) => route.fulfill({
    json: options.member ? { authenticated: true, role: 'member', display_name: '합성 사용자' } : { authenticated: false },
  }))
  await page.route('**/api/notes/11', (route) => route.fulfill({ json: options.note ?? termNote }))
  // 노트 목록으로 옮기는 시험이 쓴다(앱 안 링크 이동)
  await page.route('**/api/notes', (route) => route.fulfill({ json: { subjects: [], notes: [] } }))
  await page.route('**/api/glossary/7', (route) => {
    calls.glossary += 1
    return route.fulfill({ json: options.member ? { ...glossary(), is_favorite: saved } : glossary() })
  })
  await page.route('**/api/term-views', (route) => route.fulfill({ json: { recorded: Boolean(options.member) } }))
  await page.route('**/api/favorites/7', async (route) => {
    calls.favorites += 1
    const body = route.request().postDataJSON() as { favorited: boolean }
    calls.bodies.push(body)
    if (options.delayMs) await new Promise((resolve) => setTimeout(resolve, options.delayMs))
    if (options.gate) await options.gate
    const failure = options.favoriteResponse?.()
    if (failure) return route.fulfill({ status: failure.status, json: failure.body ?? serverError(failure.status).json })
    saved = body.favorited
    return route.fulfill({ json: { term_id: 7, is_favorite: saved } })
  })
  return calls
}

const favoriteOff = (page: Page) => termSheet(page).getByRole('button', { name: '즐겨찾기', exact: true })
const favoriteOn = (page: Page) => termSheet(page).getByRole('button', { name: '즐겨찾기함' })
const favoriteAlert = (page: Page) => termSheet(page).getByRole('alert')
const loginPromptSheet = (page: Page) => page.getByRole('dialog', { name: '로그인이 필요해요' })

for (const [theme, waiting, saved] of [
  ['light', 'rgb(184, 129, 0)', 'rgb(255, 194, 26)'],
  ['dark', 'rgb(255, 194, 26)', 'rgb(184, 129, 0)'],
] as const) {
  test(`해제를 기다리는 동안 버튼 바탕이 투명해지면 노란 별도 페이지 바탕에 맞춘 색이 된다(${theme})`, async ({ page }) => {
    const held = gate()
    await setupFavorite(page, { member: true, initialFavorite: true, gate: held.promise, favoriteResponse: () => ({ status: 500 }) })
    await page.goto('/notes/11')
    await page.evaluate((value) => { document.documentElement.dataset.theme = value }, theme)
    await termLink(page).click()
    const star = favoriteOn(page).locator('svg')
    await expect(star).toHaveCSS('fill', saved)
    await favoriteOn(page).click()
    await expect(favoriteOn(page)).toHaveAttribute('aria-disabled', 'true')
    await expect(favoriteOn(page)).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
    await expect(star).toHaveCSS('fill', waiting)
    await expect(star).toHaveCSS('stroke', waiting)
    held.release() // 해제에 실패하면 저장된 모습으로 돌아온다
    await expect(star).toHaveCSS('fill', saved)
  })
}

test('즐겨찾기는 응답을 받은 뒤에만 눌림으로 바뀌고, 요청 중 중복 클릭은 한 번만 보낸다', async ({ page }) => {
  const calls = await setupFavorite(page, { member: true, delayMs: 500 })
  await page.goto('/notes/11')
  await termLink(page).click()
  await expect(termSheet(page).getByText('합성 설명 문장입니다.')).toBeVisible()
  await favoriteOff(page).click()
  // 응답 전에는 눌린 것처럼 보이지 않고, 버튼은 막혀 있다
  await expect(favoriteOff(page)).toHaveAttribute('aria-pressed', 'false')
  await expect(favoriteOff(page)).toHaveAttribute('aria-disabled', 'true')
  await favoriteOff(page).click({ force: true })
  await expect(favoriteOn(page)).toHaveAttribute('aria-pressed', 'true')
  expect(calls.favorites).toBe(1)
  expect(calls.bodies).toEqual([{ favorited: true }])
})

test('E06의 is_favorite가 true면 눌린 채 열리고, 누르면 해제 요청을 보낸다', async ({ page }) => {
  const calls = await setupFavorite(page, { member: true, initialFavorite: true })
  await page.goto('/notes/11')
  await termLink(page).click()
  await expect(favoriteOn(page)).toHaveAttribute('aria-pressed', 'true')
  await favoriteOn(page).click()
  await expect(favoriteOff(page)).toHaveAttribute('aria-pressed', 'false')
  expect(calls.bodies).toEqual([{ favorited: false }])
})

test('방문자도 E08을 보내 401 login_required를 받고, 용어 시트가 닫히며 로그인 안내가 열린다', async ({ page }) => {
  const calls = await setupFavorite(page, { member: false, favoriteResponse: () => ({ status: 401, body: { error: { code: 'login_required', message: 'Login is required', request_id: 'r-test-0001' } } }) })
  await page.goto('/notes/11')
  await termLink(page).click()
  await expect(termSheet(page).getByText('합성 설명 문장입니다.')).toBeVisible()
  await favoriteOff(page).click()
  await expect(loginPromptSheet(page)).toBeVisible()
  await expect(termSheet(page)).toBeHidden()
  expect(calls.favorites).toBe(1)
  // 저장된 것처럼 보이지 않는다
  await expect(page.getByText('즐겨찾기에 저장했어요')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(termLink(page)).toBeFocused()
})

for (const [name, status, code, message] of [
  ['403 login_required(상태가 다름)', 403, 'login_required', 'Login is required'],
  ['401 invalid_credentials(code가 다름)', 401, 'invalid_credentials', 'Invalid email or password'],
  ['401이어도 message만 같고 code가 다름', 401, 'something_else', 'Login is required'],
  ['404 not_found', 404, 'not_found', 'Resource not found'],
  ['422 validation_failed', 422, 'validation_failed', 'Validation failed'],
  ['429 rate_limited', 429, 'rate_limited', 'Too many requests'],
  ['500 internal_error', 500, 'internal_error', 'Internal server error'],
] as const) {
  test(`즐겨찾기 ${name}는 로그인 안내를 열지 않고 시트 안에 오류를 보이며 눌림 상태를 바꾸지 않는다`, async ({ page }) => {
    const calls = await setupFavorite(page, { member: true, favoriteResponse: () => ({ status, body: { error: { code, message, request_id: 'r-test-0001' } } }) })
    await page.goto('/notes/11')
    await termLink(page).click()
    await expect(termSheet(page).getByText('합성 설명 문장입니다.')).toBeVisible()
    await favoriteOff(page).click()
    await expect(favoriteAlert(page)).toHaveText('즐겨찾기를 저장하지 못했어요')
    await expect(loginPromptSheet(page)).toHaveCount(0)
    await expect(termSheet(page)).toBeVisible()
    await expect(favoriteOff(page)).toHaveAttribute('aria-pressed', 'false')
    await expect(favoriteOn(page)).toHaveCount(0)
    expect(calls.favorites).toBe(1)
  })
}

test('즐겨찾기 오류 뒤 다시 누르면 성공하고 오류 안내는 사라진다', async ({ page }) => {
  let failing = true
  const calls = await setupFavorite(page, { member: true, favoriteResponse: () => (failing ? { status: 500 } : null) })
  await page.goto('/notes/11')
  await termLink(page).click()
  await expect(termSheet(page).getByText('합성 설명 문장입니다.')).toBeVisible()
  await favoriteOff(page).click()
  await expect(favoriteAlert(page)).toBeVisible()
  failing = false
  await favoriteOff(page).click()
  await expect(favoriteOn(page)).toHaveAttribute('aria-pressed', 'true')
  await expect(favoriteAlert(page)).toHaveCount(0)
  expect(calls.favorites).toBe(2)
})

// PR #61 Codex 리뷰 P2: 요청을 보낸 뒤 시트를 닫거나 화면을 옮겼을 때 늦게 도착한 E08 응답이 현재 화면에 영향을 주면 안 된다.
// 응답을 약속(gate)으로 붙잡아 두었다가 원하는 때 푼다. 서버 저장이 취소되는 것은 아니고, 화면이 그 결과를 쓰지 않는 것만 확인한다.
function gate() {
  let release!: () => void
  const promise = new Promise<void>((resolve) => { release = resolve })
  return { promise, release }
}

const loginRequiredFailure = () => ({ status: 401, body: { error: { code: 'login_required', message: 'Login is required', request_id: 'r-test-0001' } } })

test('E08 응답을 기다리는 중 시트를 닫으면 늦게 온 401이 로그인 안내를 열지 않는다', async ({ page }) => {
  const held = gate()
  const calls = await setupFavorite(page, { member: true, gate: held.promise, favoriteResponse: loginRequiredFailure })
  await page.goto('/notes/11')
  await termLink(page).click()
  await expect(termSheet(page).getByText('합성 설명 문장입니다.')).toBeVisible()
  await favoriteOff(page).click()
  await expect.poll(() => calls.favorites).toBe(1)
  await page.keyboard.press('Escape')
  await expect(termSheet(page)).toBeHidden()
  held.release()
  await page.waitForTimeout(400)
  await expect(loginPromptSheet(page)).toHaveCount(0)
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(termLink(page)).toBeFocused()
})

test('E08 응답을 기다리는 중 목록으로 옮겨도 늦게 온 401이 이전 안내·포커스 이동·스크롤 잠금을 남기지 않는다', async ({ page }) => {
  const held = gate()
  const calls = await setupFavorite(page, { member: true, gate: held.promise, favoriteResponse: loginRequiredFailure })
  await page.goto('/notes/11')
  await termLink(page).click()
  await expect(termSheet(page).getByText('합성 설명 문장입니다.')).toBeVisible()
  await favoriteOff(page).click()
  await expect.poll(() => calls.favorites).toBe(1)
  // 시트를 닫고 앱 안 링크로 목록(/)으로 옮긴다(SPA 이동)
  await page.keyboard.press('Escape')
  await page.getByRole('link', { name: '목록' }).click()
  await expect(page).toHaveURL(/\/$/)
  held.release()
  await page.waitForTimeout(400)
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page.locator('body')).not.toHaveCSS('overflow', 'hidden')
  expect(await page.evaluate(() => document.activeElement?.closest('dialog') ?? null)).toBeNull()
})

test('E08 응답을 기다리는 중 시트를 닫고 새 시트를 열면 이전 응답(401)이 새 시트를 닫거나 바꾸지 않는다', async ({ page }) => {
  const held = gate()
  const calls = await setupFavorite(page, { member: true, gate: held.promise, favoriteResponse: loginRequiredFailure })
  await page.goto('/notes/11')
  await termLink(page).click()
  await expect(termSheet(page).getByText('합성 설명 문장입니다.')).toBeVisible()
  await favoriteOff(page).click()
  await expect.poll(() => calls.favorites).toBe(1)
  await page.keyboard.press('Escape')
  await expect(termSheet(page)).toBeHidden()
  // 같은 용어를 다시 열면 새 시트다
  await termLink(page).click()
  await expect(termSheet(page).getByText('합성 설명 문장입니다.')).toBeVisible()
  held.release()
  await page.waitForTimeout(400)
  await expect(termSheet(page)).toBeVisible()
  await expect(loginPromptSheet(page)).toHaveCount(0)
  await expect(favoriteOff(page)).toHaveAttribute('aria-pressed', 'false')
  await expect(favoriteOff(page)).not.toHaveAttribute('aria-disabled', 'true')
  await expect(favoriteAlert(page)).toHaveCount(0)
})

for (const [name, failure] of [
  ['성공', null],
  ['일반 오류(500)', { status: 500 }],
] as const) {
  test(`E08 응답을 기다리는 중 시트를 닫고 새 시트를 연 뒤 ${name} 응답이 와도 새 시트에 오류·저장 완료 안내가 남지 않고 버튼은 서버가 저장한 값에 맞춰진다`, async ({ page }) => {
    const held = gate()
    const calls = await setupFavorite(page, { member: true, gate: held.promise, favoriteResponse: () => failure })
    await page.goto('/notes/11')
    await termLink(page).click()
    await expect(termSheet(page).getByText('합성 설명 문장입니다.')).toBeVisible()
    await favoriteOff(page).click()
    await expect.poll(() => calls.favorites).toBe(1)
    await page.keyboard.press('Escape')
    await expect(termSheet(page)).toBeHidden()
    await termLink(page).click()
    await expect(termSheet(page).getByText('합성 설명 문장입니다.')).toBeVisible()
    held.release()
    await page.waitForTimeout(400)
    // 이 시트에서 누른 요청이 아니라 오류 안내도 저장 완료 안내도 없다. 버튼은 서버가 저장한 값에 맞춰진다(성공이면 켜짐, 실패면 꺼짐 그대로).
    if (failure === null) await expect(favoriteOn(page)).toHaveAttribute('aria-pressed', 'true')
    else await expect(favoriteOff(page)).toHaveAttribute('aria-pressed', 'false')
    await expect(favoriteAlert(page)).toHaveCount(0)
    await expect(termSheet(page).getByText('즐겨찾기에 저장했어요')).toHaveCount(0)
    await expect(loginPromptSheet(page)).toHaveCount(0)
  })
}

// PR #61 Codex 리뷰 P2(2): 저장 요청이 진행 중일 때 시트를 닫았다 다시 열면, 서버는 이미 저장했는데 새 시트의 버튼이 꺼진 채로 남았다.
// 다시 연 시트는 진행 중인 요청을 이어서 보고(버튼이 막힘), 끝나면 서버가 저장한 값으로 버튼이 맞춰져야 한다. 요청을 취소하는 것이 서버 저장을 취소한다고 보지 않는다.
test('저장 중 시트를 닫았다 다시 열면 버튼이 막혀 있다가 끝나면 서버가 저장한 값(켜짐)으로 맞춰지고, 다음 클릭은 해제 요청을 보낸다', async ({ page }) => {
  const held = gate()
  const calls = await setupFavorite(page, { member: true, gate: held.promise })
  await page.goto('/notes/11')
  await termLink(page).click()
  await expect(termSheet(page).getByText('합성 설명 문장입니다.')).toBeVisible()
  await favoriteOff(page).click()
  await expect.poll(() => calls.favorites).toBe(1)
  await page.keyboard.press('Escape')
  await expect(termSheet(page)).toBeHidden()
  // 다시 열면 E06은 아직 저장 전이라 꺼짐이지만, 진행 중인 요청이 있어 버튼은 막혀 있다
  await termLink(page).click()
  await expect(termSheet(page).getByText('합성 설명 문장입니다.')).toBeVisible()
  await expect(favoriteOff(page)).toHaveAttribute('aria-pressed', 'false')
  await expect(favoriteOff(page)).toHaveAttribute('aria-disabled', 'true')
  await favoriteOff(page).click({ force: true }) // 막혀 있으므로 새 요청이 나가지 않는다
  expect(calls.favorites).toBe(1)
  held.release()
  // 서버가 저장한 값(켜짐)으로 맞춰지고 버튼이 풀린다. 이 시트에서 누른 것이 아니라 저장 완료 안내는 없다.
  await expect(favoriteOn(page)).toHaveAttribute('aria-pressed', 'true')
  await expect(favoriteOn(page)).not.toHaveAttribute('aria-disabled', 'true')
  await expect(termSheet(page).getByText('즐겨찾기에 저장했어요')).toHaveCount(0)
  // 사용자가 해제하려고 누르면 켜기(true)를 다시 보내지 않고 해제(false)를 보낸다
  await favoriteOn(page).click()
  await expect(favoriteOff(page)).toHaveAttribute('aria-pressed', 'false')
  expect(calls.bodies).toEqual([{ favorited: true }, { favorited: false }])
})

test('저장 중 시트를 닫았다 다시 열어 둔 채 요청이 실패하면 버튼은 풀리고 오류 안내·로그인 안내는 뜨지 않으며 꺼짐 그대로다', async ({ page }) => {
  const held = gate()
  const calls = await setupFavorite(page, { member: true, gate: held.promise, favoriteResponse: () => ({ status: 500 }) })
  await page.goto('/notes/11')
  await termLink(page).click()
  await expect(termSheet(page).getByText('합성 설명 문장입니다.')).toBeVisible()
  await favoriteOff(page).click()
  await expect.poll(() => calls.favorites).toBe(1)
  await page.keyboard.press('Escape')
  await termLink(page).click()
  await expect(termSheet(page).getByText('합성 설명 문장입니다.')).toBeVisible()
  await expect(favoriteOff(page)).toHaveAttribute('aria-disabled', 'true')
  held.release()
  await expect(favoriteOff(page)).not.toHaveAttribute('aria-disabled', 'true')
  await expect(favoriteOff(page)).toHaveAttribute('aria-pressed', 'false')
  await expect(favoriteAlert(page)).toHaveCount(0)
  await expect(loginPromptSheet(page)).toHaveCount(0)
})

// 같은 용어가 본문에 여러 번 나올 때 두 번째 링크로 열었다면 포커스는 첫 번째가 아니라 그 링크로 돌아와야 한다.
const twiceNote = {
  ...termNote,
  body_markdown: 'ExampleTerm 그리고 ExampleTerm',
  glossary_spans: [{ term_id: 7, start: 0, end: 11 }, { term_id: 7, start: 16, end: 27 }],
}

for (const [name, close] of [
  ['Esc', (page: Page) => page.keyboard.press('Escape')],
  ['닫기 버튼', (page: Page) => page.getByRole('button', { name: '닫기' }).click()],
  ['막(스크림) 누르기', (page: Page) => page.mouse.click(195, 20)],
] as const) {
  test(`같은 용어가 두 번 나와도 두 번째 링크로 연 로그인 안내를 ${name}로 닫으면 그 링크로 포커스가 돌아오고 Enter로 다시 열린다`, async ({ page }) => {
    await setupFavorite(page, { member: false, note: twiceNote, favoriteResponse: loginRequiredFailure })
    await page.goto('/notes/11')
    await expect(termLink(page)).toHaveCount(2)
    await termLink(page).nth(1).click()
    await expect(termSheet(page).getByText('합성 설명 문장입니다.')).toBeVisible()
    await favoriteOff(page).click()
    await expect(loginPromptSheet(page)).toBeVisible()
    await close(page)
    await expect(loginPromptSheet(page)).toBeHidden()
    await expect(termLink(page).nth(1)).toBeFocused()
    await expect(termLink(page).nth(0)).not.toBeFocused()
    await termLink(page).nth(1).press('Enter')
    await expect(termSheet(page).getByText('합성 설명 문장입니다.')).toBeVisible()
  })
}

// ---- MEG-106 AI 설명(E09): 요청 규칙, 오류 코드별 안내, 재시도 키. 브라우저의 실제 fetch 경로에 합성 HTTP 응답을 준다. ----
// 실제 백엔드의 E09(서버 저장·원장·세션 만료)는 확인하지 못한다.

const aiButton = (page: Page) => page.getByRole('button', { name: 'AI 설명', exact: true })
const aiLoginSheet = (page: Page) => page.getByRole('dialog', { name: '로그인이 필요해요' })
const retryButton = (page: Page) => page.getByRole('button', { name: '다시 시도' })

const aiNote = (body: string, revision = 5) => ({
  id: 31, revision, title: 'AI 설명 시험', studied_on: null, subjects: [], sources: [], body_markdown: body, images: {}, glossary_terms: [], glossary_spans: [],
})
const aiSuccess = { source: 'ai', term: { id: 12, key: 'unknownword', label: 'UnknownWord' }, explanation: { id: 31, body: '합성 AI 설명입니다.', review_status: 'pending', cached: false }, reportable: true, is_favorite: false }
const aiError = (code: string, detail?: string) => ({ error: { code, message: 'synthetic english message', request_id: 'r-test-0001', ...(detail ? { detail } : {}) } })

type AiCall = { key: string | undefined; body: { note_id: number; note_revision: number; selection: { start: number; end: number } } }
type AiReply = { status: number; json: unknown } | 'abort'

async function setupAi(page: Page, options: { member: boolean; body?: string; revision?: number; respond?: (call: AiCall, n: number) => AiReply | Promise<AiReply> }) {
  const calls: AiCall[] = []
  const notes = { count: 0 }
  await page.route('**/api/me', (route) => route.fulfill({ json: options.member ? { authenticated: true, role: 'member', display_name: '합성 사용자' } : { authenticated: false } }))
  await page.route('**/api/notes/31', (route) => {
    notes.count += 1
    return route.fulfill({ json: aiNote(options.body ?? 'hello UnknownWord 끝', options.revision ?? 5) })
  })
  await page.route('**/api/ai/explanations', async (route) => {
    const request = route.request()
    const call: AiCall = { key: request.headers()['idempotency-key'], body: request.postDataJSON() }
    calls.push(call)
    const reply = await (options.respond?.(call, calls.length) ?? { status: 200, json: aiSuccess })
    if (reply === 'abort') return route.abort()
    return route.fulfill(reply)
  })
  return { calls, notes }
}

async function selectAiText(page: Page, needle: string) {
  await page.locator('[data-note-body]').waitFor()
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

async function askAi(page: Page, needle = 'UnknownWord') {
  await selectAiText(page, needle)
  await aiButton(page).click()
}

test('E09 요청은 Idempotency-Key 헤더와 코드포인트 위치의 본문을 보낸다(이모지 뒤 선택)', async ({ page }) => {
  const { calls } = await setupAi(page, { member: true, body: '😀😀 앞 글자 UnknownWord 뒤', revision: 7 })
  await page.goto('/notes/31')
  await askAi(page)
  await expect(page.getByText('합성 AI 설명입니다.')).toBeVisible()
  expect(calls).toHaveLength(1)
  // 😀는 UTF-16으로 두 칸이지만 코드포인트로는 한 칸이다. 이모지 둘 + " 앞 글자 " 6칸 → 8부터 11글자
  expect(calls[0].body).toEqual({ note_id: 31, note_revision: 7, selection: { start: 8, end: 19 } })
  expect(calls[0].key).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
})

test('방문자는 E09 요청 없이 로그인 안내가 열린다', async ({ page }) => {
  const { calls } = await setupAi(page, { member: false })
  await page.goto('/notes/31')
  await expect(page.getByText('hello')).toBeVisible()
  await askAi(page)
  await expect(aiLoginSheet(page)).toBeVisible()
  await page.waitForTimeout(300)
  expect(calls).toHaveLength(0)
})

test('위치를 계산하지 못하는 선택과 공백만 고른 선택에는 AI 설명 버튼이 없다', async ({ page }) => {
  const { calls } = await setupAi(page, { member: true, body: '정상 글자\n\n    들여쓴 코드\n\n앞   뒤' })
  await page.goto('/notes/31')
  await expect(page.getByText('들여쓴 코드')).toBeVisible()
  await selectAiText(page, '들여쓴 코드')
  await page.waitForTimeout(200)
  await expect(aiButton(page)).toHaveCount(0)
  await selectAiText(page, '   ')
  await page.waitForTimeout(200)
  await expect(aiButton(page)).toHaveCount(0)
  await selectAiText(page, '정상 글자')
  await expect(aiButton(page)).toBeVisible()
  expect(calls).toHaveLength(0)
})

// AC-3: 오류 코드마다 다른 안내가 보이고, 어느 것도 로그인 안내로 바뀌지 않는다.
const FAILURES = [
  ['429 ai_limit_reached', { status: 429, json: aiError('ai_limit_reached') }, '오늘 쓸 수 있는 AI 설명을 모두 썼어요. 나중에 다시 시도해 주세요.', false],
  ['502 ai_unavailable', { status: 502, json: aiError('ai_unavailable') }, 'AI가 설명을 만들지 못했어요. 다시 시도해 주세요.', true],
  ['409 in_progress', { status: 409, json: aiError('conflict', 'in_progress') }, '같은 설명을 만드는 중이에요. 잠시 뒤에 다시 확인해 주세요.', true],
  ['409 result_unavailable', { status: 409, json: aiError('conflict', 'result_unavailable') }, '이전 요청의 설명을 다시 가져올 수 없어요. 새로 요청해 주세요.', true],
  ['409 stale_revision', { status: 409, json: aiError('conflict', 'stale_revision') }, '노트가 바뀌었어요. 노트를 다시 불러온 뒤 단어를 다시 골라 주세요.', false],
  ['429 rate_limited', { status: 429, json: aiError('rate_limited') }, '요청이 많아요. 잠시 뒤에 다시 시도해 주세요.', true],
  ['404 not_found', { status: 404, json: aiError('not_found') }, '설명할 수 없는 노트예요', false],
  ['422 validation_failed', { status: 422, json: { error: { ...aiError('validation_failed').error, fields: [{ name: 'selection.end', reason: 'out_of_range', message: 'Value is out of range' }] } } }, '이 선택으로는 설명을 만들 수 없어요. 다른 단어를 골라 주세요.', false],
  ['500 internal_error', { status: 500, json: aiError('internal_error') }, 'AI 설명을 불러오지 못했어요', true],
] as const

for (const [name, reply, message, retryable] of FAILURES) {
  test(`E09 ${name}는 전용 안내를 보이고 로그인 안내로 바뀌지 않는다`, async ({ page }) => {
    await setupAi(page, { member: true, respond: () => reply })
    await page.goto('/notes/31')
    await askAi(page)
    const sheet = page.getByRole('dialog', { name: 'UnknownWord' })
    await expect(sheet.getByRole('alert')).toContainText(message)
    // message(영어 고정 문구) 글자는 화면에 나오지 않는다
    await expect(page.getByText('synthetic english message')).toHaveCount(0)
    await expect(aiLoginSheet(page)).toHaveCount(0)
    await expect(retryButton(page)).toHaveCount(retryable ? 1 : 0)
  })
}

test('오류 안내 문구는 서로 모두 다르다', () => {
  const texts = FAILURES.map(([, , message]) => message)
  expect(new Set(texts).size).toBe(texts.length)
})

test('502 뒤 다시 시도하면 새 키, 409 in_progress 뒤 다시 시도하면 같은 키를 쓴다', async ({ page }) => {
  const { calls } = await setupAi(page, {
    member: true,
    respond: (_call, n) => n === 1 ? { status: 502, json: aiError('ai_unavailable') }
      : n <= 3 ? { status: 409, json: aiError('conflict', 'in_progress') }
      : { status: 200, json: aiSuccess },
  })
  await page.goto('/notes/31')
  await askAi(page)
  await expect(page.getByText('AI가 설명을 만들지 못했어요. 다시 시도해 주세요.')).toBeVisible()
  await retryButton(page).click()
  await expect(page.getByText('같은 설명을 만드는 중이에요. 잠시 뒤에 다시 확인해 주세요.')).toBeVisible()
  expect(calls).toHaveLength(2)
  await retryButton(page).click()
  await expect.poll(() => calls.length).toBe(3)
  await expect(retryButton(page)).toBeVisible()
  await retryButton(page).click()
  await expect(page.getByText('합성 AI 설명입니다.')).toBeVisible()
  expect(calls).toHaveLength(4)
  expect(calls[1].key).not.toBe(calls[0].key) // 502(끝난 요청) 뒤: 새 키
  expect(calls[2].key).toBe(calls[1].key) // in_progress 뒤: 같은 키
  expect(calls[3].key).toBe(calls[1].key)
})

test('응답을 받지 못한 요청은 같은 키로, 409 result_unavailable 뒤에는 새 키로 다시 보낸다', async ({ page }) => {
  const { calls } = await setupAi(page, {
    member: true,
    respond: (_call, n) => n === 1 ? 'abort'
      : n === 2 ? { status: 409, json: aiError('conflict', 'result_unavailable') }
      : { status: 200, json: aiSuccess },
  })
  await page.goto('/notes/31')
  await askAi(page)
  await expect(page.getByText('AI 설명을 불러오지 못했어요')).toBeVisible()
  await retryButton(page).click() // 응답을 못 받았으니 서버가 처리했는지 모른다 → 같은 키
  await expect(page.getByText('이전 요청의 설명을 다시 가져올 수 없어요. 새로 요청해 주세요.')).toBeVisible()
  await retryButton(page).click() // result_unavailable 뒤 → 새 키
  await expect(page.getByText('합성 AI 설명입니다.')).toBeVisible()
  expect(calls).toHaveLength(3)
  expect(calls[1].key).toBe(calls[0].key)
  expect(calls[2].key).not.toBe(calls[1].key)
})

test('응답을 기다리는 중에는 다시 시도 버튼이 없고, 시트를 닫았다 같은 선택을 다시 열어도 요청은 한 번이다', async ({ page }) => {
  const held = gate()
  const { calls } = await setupAi(page, { member: true, respond: async () => { await held.promise; return { status: 200, json: aiSuccess } } })
  await page.goto('/notes/31')
  await askAi(page)
  const sheet = page.getByRole('dialog', { name: 'UnknownWord' })
  await expect(sheet.getByText('AI 설명을 만드는 중이에요')).toBeVisible()
  await expect(retryButton(page)).toHaveCount(0)
  await expect.poll(() => calls.length).toBe(1)
  await page.keyboard.press('Escape')
  await askAi(page)
  await expect(sheet.getByText('AI 설명을 만드는 중이에요')).toBeVisible()
  held.release()
  await expect(sheet.getByText('합성 AI 설명입니다.')).toBeVisible()
  expect(calls).toHaveLength(1)
})

test('로그인 사용자의 401 login_required만 로그인 안내를 연다', async ({ page }) => {
  await setupAi(page, { member: true, respond: () => ({ status: 401, json: aiError('login_required') }) })
  await page.goto('/notes/31')
  await askAi(page)
  await expect(aiLoginSheet(page)).toBeVisible()
  await expect(page.getByRole('dialog', { name: 'UnknownWord' })).toBeHidden()
})

test('401이어도 code가 login_required가 아니면 로그인 안내를 열지 않는다', async ({ page }) => {
  await setupAi(page, { member: true, respond: () => ({ status: 401, json: aiError('invalid_credentials') }) })
  await page.goto('/notes/31')
  await askAi(page)
  await expect(page.getByText('AI 설명을 불러오지 못했어요')).toBeVisible()
  await expect(aiLoginSheet(page)).toHaveCount(0)
})

test('시트를 닫은 뒤 늦게 도착한 401은 로그인 안내를 열지 않는다', async ({ page }) => {
  const held = gate()
  const { calls } = await setupAi(page, { member: true, respond: async () => { await held.promise; return { status: 401, json: aiError('login_required') } } })
  await page.goto('/notes/31')
  await askAi(page)
  await expect.poll(() => calls.length).toBe(1)
  await page.keyboard.press('Escape')
  held.release()
  await page.waitForTimeout(300)
  await expect(aiLoginSheet(page)).toHaveCount(0)
})

test('409 stale_revision이면 노트를 다시 불러오고 새 개정으로 단어를 다시 고를 수 있다', async ({ page }) => {
  const { calls, notes } = await setupAi(page, { member: true, respond: (call) => call.body.note_revision === 5 ? { status: 409, json: aiError('conflict', 'stale_revision') } : { status: 200, json: aiSuccess } })
  await page.goto('/notes/31')
  await askAi(page)
  await expect(page.getByText('노트가 바뀌었어요. 노트를 다시 불러온 뒤 단어를 다시 골라 주세요.')).toBeVisible()
  const before = notes.count
  // 노트가 개정 6으로 바뀌었다
  await page.route('**/api/notes/31', (route) => route.fulfill({ json: aiNote('hello UnknownWord 끝', 6) }))
  await page.getByRole('button', { name: '노트 다시 불러오기' }).click()
  await expect(page.getByRole('dialog', { name: 'UnknownWord' })).toBeHidden()
  await expect(page.getByText('hello')).toBeVisible()
  await expect(aiButton(page)).toHaveCount(0) // 이전 선택은 버린다
  await askAi(page)
  await expect(page.getByText('합성 AI 설명입니다.')).toBeVisible()
  expect(calls.map((call) => call.body.note_revision)).toEqual([5, 6])
  expect(before).toBeGreaterThanOrEqual(1)
})

// PR #67 AI 리뷰 P2 ② 서버가 retry_after_seconds로 정한 대기 시간 전에는 같은 선택의 요청을 다시 보내지 않는다.
const withRetryAfter = (code: string, seconds: number, detail?: string) => ({ error: { ...aiError(code, detail).error, retry_after_seconds: seconds } })

test('429 rate_limited의 retry_after_seconds 동안은 다시 시도해도 요청이 늘지 않고, 시트를 닫았다 열어도 같다', async ({ page }) => {
  await page.clock.install()
  const { calls } = await setupAi(page, {
    member: true,
    respond: (_call, n) => n === 1 ? { status: 429, json: withRetryAfter('rate_limited', 60) } : { status: 200, json: aiSuccess },
  })
  await page.goto('/notes/31')
  await askAi(page)
  const sheet = page.getByRole('dialog', { name: 'UnknownWord' })
  await expect(sheet.getByText('60초 뒤에 다시 시도할 수 있어요')).toBeVisible()
  await expect(retryButton(page)).toHaveAttribute('aria-disabled', 'true')
  await retryButton(page).click({ force: true }) // aria-disabled라 Playwright는 기본으로 누르지 않는다. 눌러도 요청이 나가지 않는지 본다
  await page.waitForTimeout(200)
  expect(calls).toHaveLength(1) // 대기 시간 전에는 요청이 나가지 않는다
  // 닫았다 같은 선택을 다시 열어도 대기가 이어진다(서버에 다시 묻지 않는다)
  await page.keyboard.press('Escape')
  await askAi(page)
  await expect(sheet.getByText('요청이 많아요. 잠시 뒤에 다시 시도해 주세요.')).toBeVisible()
  await expect(retryButton(page)).toHaveAttribute('aria-disabled', 'true')
  await page.waitForTimeout(200)
  expect(calls).toHaveLength(1)
  // 대기 시간이 지나면 다시 시도할 수 있다
  await page.clock.fastForward(61_000)
  await expect(retryButton(page)).not.toHaveAttribute('aria-disabled', 'true')
  await retryButton(page).click()
  await expect(sheet.getByText('합성 AI 설명입니다.')).toBeVisible()
  expect(calls).toHaveLength(2)
})

test('409 in_progress의 retry_after_seconds도 기다린 뒤 같은 키로 다시 보낸다', async ({ page }) => {
  await page.clock.install()
  const { calls } = await setupAi(page, {
    member: true,
    respond: (_call, n) => n === 1 ? { status: 409, json: withRetryAfter('conflict', 30, 'in_progress') } : { status: 200, json: aiSuccess },
  })
  await page.goto('/notes/31')
  await askAi(page)
  const sheet = page.getByRole('dialog', { name: 'UnknownWord' })
  await expect(sheet.getByText('30초 뒤에 다시 시도할 수 있어요')).toBeVisible()
  await retryButton(page).click({ force: true }) // aria-disabled라 Playwright는 기본으로 누르지 않는다. 눌러도 요청이 나가지 않는지 본다
  await page.waitForTimeout(200)
  expect(calls).toHaveLength(1)
  await page.clock.fastForward(31_000)
  await expect(retryButton(page)).not.toHaveAttribute('aria-disabled', 'true')
  await retryButton(page).click()
  await expect(sheet.getByText('합성 AI 설명입니다.')).toBeVisible()
  expect(calls).toHaveLength(2)
  expect(calls[1].key).toBe(calls[0].key)
})

// PR #67 AI 리뷰 P2 ① review_status가 없는 1회용 설명에도 "AI 생성·검수 전"을 보인다. 검수가 끝난 값이 오면 "AI 생성"이다.
test('review_status가 없는 1회용 설명은 "AI 생성·검수 전", 검수 끝난 설명은 "AI 생성"을 보인다', async ({ page }) => {
  let reviewed = false
  await setupAi(page, {
    member: true,
    respond: () => reviewed
      ? { status: 200, json: { ...aiSuccess, explanation: { ...aiSuccess.explanation, review_status: 'approved' } } }
      : { status: 200, json: { source: 'ai', term: null, explanation: { id: null, body: '합성 1회용 AI 설명입니다.' }, reportable: false } },
  })
  await page.goto('/notes/31')
  await askAi(page)
  const sheet = page.getByRole('dialog', { name: 'UnknownWord' })
  await expect(sheet.getByText('합성 1회용 AI 설명입니다.')).toBeVisible()
  await expect(sheet.getByText('AI 생성·검수 전')).toBeVisible()
  await page.keyboard.press('Escape')
  reviewed = true
  await askAi(page)
  await expect(sheet.getByText('합성 AI 설명입니다.')).toBeVisible()
  await expect(sheet.getByText('AI 생성', { exact: true })).toBeVisible()
  await expect(sheet.getByText('AI 생성·검수 전')).toHaveCount(0)
})

// PR #67 AI 리뷰(재검증) P2 서버가 준 대기 시간은 줄이지 않는다. 600초를 넘는 값도 기한 전에는 요청이 늘지 않는다.
test('429 retry_after_seconds가 600초를 넘어도 서버 기한 전에는 다시 보내지 않고 기한 뒤에 보낸다', async ({ page }) => {
  await page.clock.install()
  const { calls } = await setupAi(page, {
    member: true,
    respond: (_call, n) => n === 1 ? { status: 429, json: withRetryAfter('rate_limited', 900) } : { status: 200, json: aiSuccess },
  })
  await page.goto('/notes/31')
  await askAi(page)
  const sheet = page.getByRole('dialog', { name: 'UnknownWord' })
  await expect(sheet.getByText('900초 뒤에 다시 시도할 수 있어요')).toBeVisible()
  await page.clock.fastForward(601_000)
  await expect(retryButton(page)).toHaveAttribute('aria-disabled', 'true') // 600초가 지나도 서버 기한(900초)까지는 막혀 있다
  await retryButton(page).click({ force: true })
  await page.waitForTimeout(200)
  expect(calls).toHaveLength(1)
  await page.clock.fastForward(300_000)
  await expect(retryButton(page)).not.toHaveAttribute('aria-disabled', 'true')
  await retryButton(page).click()
  await expect(sheet.getByText('합성 AI 설명입니다.')).toBeVisible()
  expect(calls).toHaveLength(2)
})

// ---- MEG-108 오늘의 퀴즈(E11): 여섯 상태, generating 재조회, 오류별 안내. 브라우저의 실제 fetch 경로에 합성 HTTP 응답을 준다. ----
// 실제 백엔드의 E11(퀴즈 생성·저장, 서버의 08:30 경계, 세션 만료)은 확인하지 못한다.

type QuizReply = { status: number; json: unknown } | { status: number; body: string; contentType: string } | 'abort'

async function setupQuiz(page: Page, options: { member?: boolean; respond: (n: number) => QuizReply | Promise<QuizReply> }) {
  const calls = { count: 0 }
  await page.route('**/api/me', (route) => route.fulfill({ json: options.member === false ? { authenticated: false } : { authenticated: true, role: 'member', display_name: '합성 사용자' } }))
  await page.route('**/api/notes', (route) => route.fulfill({ json: { subjects: [], notes: [] } }))
  await page.route('**/api/quiz/reviews', (route) => route.fulfill({ json: { items: [] } }))
  await page.route('**/api/quiz/today', async (route) => {
    calls.count += 1
    const reply = await options.respond(calls.count)
    if (reply === 'abort') return route.abort()
    return route.fulfill(reply)
  })
  return calls
}

const quizItems = [
  { id: 41, kind: 'new', term: null, difficulty: '중', question: '합성 질문 1입니다.', revealed: false, answered: false, rating: null, next_review_on: null, followups: [], can_request_followup: false },
  { id: 42, kind: 'new', term: null, difficulty: '하', question: '합성 질문 2입니다.', revealed: true, answered: true, your_answer: '합성 답변', answered_on: '2026-10-23', correct_answer: '합성 정답', explanation: '합성 해설', rating: null, next_review_on: null, followups: [], can_request_followup: false },
]
const ok = (body: unknown): QuizReply => ({ status: 200, json: body })
const quizRetry = (page: Page) => page.getByRole('button', { name: '다시 시도' })
const quizRecheck = (page: Page) => page.getByRole('button', { name: '다시 확인', exact: true })

// AC-1~3: 여섯 상태는 모두 HTTP 200이고 각각 다른 화면으로 보인다.
const QUIZ_STATES = [
  ['ready', { status: 'ready', quiz_date: '2026-10-23', items: quizItems }, '합성 질문 1입니다.', false],
  ['not_open', { status: 'not_open' }, '지금 볼 수 있는 문제가 없어요', false],
  ['none', { status: 'none' }, '오늘 풀 퀴즈가 없어요', false],
  ['generating', { status: 'generating', retry_after_seconds: 30 }, '퀴즈를 만드는 중이에요', false],
  ['failed', { status: 'failed' }, '오늘의 퀴즈를 만들지 못했어요', false],
  ['ai_limit_reached', { status: 'ai_limit_reached' }, '지금은 AI 사용 한도가 차서 퀴즈를 만들 수 없어요', true],
] as const

for (const [name, body, text, canRecheck] of QUIZ_STATES) {
  test(`E11 ${name}는 HTTP 200의 전용 화면으로 보이고 로그인 안내가 아니다`, async ({ page }) => {
    const calls = await setupQuiz(page, { respond: () => ok(body) })
    await page.goto('/quiz')
    await expect(page.getByRole('heading', { name: text })).toBeVisible()
    await expect(page.getByRole('alert')).toHaveCount(name === 'failed' ? 1 : 0) // 시안에서 failed만 오류로 알린다(MEG-425)
    await expect(page.getByRole('dialog')).toHaveCount(0) // 로그인 안내가 아니다
    await expect(quizRecheck(page)).toHaveCount(canRecheck ? 1 : 0)
    await expect(quizRetry(page)).toHaveCount(0)
    expect(calls.count).toBe(1)
  })
}

test('여섯 상태의 안내 문구는 서로 모두 다르다', () => {
  const titles = QUIZ_STATES.map(([, , text]) => text)
  expect(new Set(titles).size).toBe(titles.length)
})

test('ready 응답에서 답한 문항의 정답·해설·내 답을 복원한다', async ({ page }) => {
  await setupQuiz(page, { respond: () => ok({ status: 'ready', quiz_date: '2026-10-23', items: quizItems }) })
  await page.goto('/quiz')
  await page.getByRole('button', { name: '다음 문제' }).click()
  await expect(page.getByRole('heading', { name: '합성 질문 2입니다.' })).toBeVisible()
  for (const restored of ['합성 정답', '합성 해설', '합성 답변']) await expect(page.getByText(restored, { exact: true })).toBeVisible()
})

test('not_open에서 오늘의 퀴즈를 누르면 다시 조회하고 08:30이 되어도 저절로 갱신하지 않는다', async ({ page }) => {
  await page.clock.install()
  const calls = await setupQuiz(page, { respond: (n) => n === 1 ? ok({ status: 'not_open' }) : ok({ status: 'ready', quiz_date: '2026-10-23', items: quizItems }) })
  await page.goto('/quiz')
  await expect(page.getByRole('heading', { name: '지금 볼 수 있는 문제가 없어요' })).toBeVisible()
  await page.clock.fastForward(60 * 60 * 1000) // 한 시간이 지나도 저절로 다시 부르지 않는다
  await page.waitForTimeout(200)
  expect(calls.count).toBe(1)
  await page.getByRole('link', { name: '오늘의 퀴즈', exact: true }).click()
  await expect(page.getByRole('heading', { name: '합성 질문 1입니다.' })).toBeVisible()
  expect(calls.count).toBe(2)
})

test('generating은 서버가 준 retry_after_seconds 뒤에 다시 부르고, 다른 상태가 되면 더 부르지 않는다', async ({ page }) => {
  await page.clock.install()
  const calls = await setupQuiz(page, {
    respond: (n) => n <= 2 ? ok({ status: 'generating', retry_after_seconds: 7 }) : ok({ status: 'ready', quiz_date: '2026-10-23', items: quizItems }),
  })
  await page.goto('/quiz')
  await expect(page.getByRole('heading', { name: '퀴즈를 만드는 중이에요' })).toBeVisible()
  expect(calls.count).toBe(1)
  await page.clock.fastForward(6_000)
  await page.waitForTimeout(200)
  expect(calls.count).toBe(1) // 아직 7초가 안 됐다
  await page.clock.fastForward(1_500)
  await expect.poll(() => calls.count).toBe(2)
  await expect(page.getByRole('heading', { name: '퀴즈를 만드는 중이에요' })).toBeVisible() // 다시 generating이어도 화면이 깜박이지 않는다
  await page.clock.fastForward(7_500)
  await expect(page.getByRole('heading', { name: '합성 질문 1입니다.' })).toBeVisible()
  expect(calls.count).toBe(3)
  await page.clock.fastForward(5 * 60 * 1000) // ready가 된 뒤에는 반복하지 않는다
  await page.waitForTimeout(200)
  expect(calls.count).toBe(3)
})

test('generating 응답에 retry_after_seconds가 없으면 임시로 5초 뒤에 다시 부르고, 너무 짧은 값은 1초로 맞춘다', async ({ page }) => {
  await page.clock.install()
  const calls = await setupQuiz(page, {
    respond: (n) => n === 1 ? ok({ status: 'generating' }) : n === 2 ? ok({ status: 'generating', retry_after_seconds: 0.2 }) : ok({ status: 'none' }),
  })
  await page.goto('/quiz')
  await expect(page.getByRole('heading', { name: '퀴즈를 만드는 중이에요' })).toBeVisible()
  await page.clock.fastForward(4_500)
  await page.waitForTimeout(200)
  expect(calls.count).toBe(1)
  await page.clock.fastForward(1_000)
  await expect.poll(() => calls.count).toBe(2)
  await page.clock.fastForward(500)
  await page.waitForTimeout(200)
  expect(calls.count).toBe(2) // 0.2초는 1초로 맞춰진다
  await page.clock.fastForward(1_000)
  await expect.poll(() => calls.count).toBe(3)
  await expect(page.getByRole('heading', { name: '오늘 풀 퀴즈가 없어요' })).toBeVisible()
})

test('generating 중 화면을 떠나면 반복 요청이 멈추고 응답을 기다리는 동안에는 요청이 겹치지 않는다', async ({ page }) => {
  await page.clock.install()
  const held = gate()
  const calls = await setupQuiz(page, {
    respond: async (n) => {
      if (n === 1) return ok({ status: 'generating', retry_after_seconds: 3 })
      await held.promise // 두 번째 응답은 붙잡아 둔다
      return ok({ status: 'generating', retry_after_seconds: 3 })
    },
  })
  await page.goto('/quiz')
  await expect(page.getByRole('heading', { name: '퀴즈를 만드는 중이에요' })).toBeVisible()
  await page.clock.fastForward(3_500)
  await expect.poll(() => calls.count).toBe(2)
  await page.clock.fastForward(30_000) // 두 번째 응답이 아직이라 세 번째를 겹쳐 보내지 않는다
  await page.waitForTimeout(200)
  expect(calls.count).toBe(2)
  await goInAppQuiz(page, '/') // 화면을 떠난다
  held.release()
  await page.clock.fastForward(60_000)
  await page.waitForTimeout(300)
  expect(calls.count).toBe(2) // 떠난 뒤에는 더 부르지 않는다
})

test('다시 확인을 누르면 요청이 하나만 나가고 응답 전에는 버튼이 없다', async ({ page }) => {
  const held = gate()
  const calls = await setupQuiz(page, {
    respond: async (n) => {
      if (n === 1) return ok({ status: 'ai_limit_reached' })
      await held.promise
      return ok({ status: 'ready', quiz_date: '2026-10-23', items: quizItems })
    },
  })
  await page.goto('/quiz')
  await quizRecheck(page).click()
  await expect(page.getByRole('heading', { name: '오늘의 퀴즈를 불러오는 중이에요' })).toBeVisible()
  await expect(quizRecheck(page)).toHaveCount(0)
  expect(calls.count).toBe(2)
  held.release()
  await expect(page.getByRole('heading', { name: '합성 질문 1입니다.' })).toBeVisible()
  expect(calls.count).toBe(2)
})

// AC-4 오류
test('방문자는 E11 요청 없이 로그인 안내가 열린다', async ({ page }) => {
  const calls = await setupQuiz(page, { member: false, respond: () => ok({ status: 'none' }) })
  await page.goto('/quiz')
  await expect(page.getByRole('dialog', { name: '로그인이 필요해요' }).getByText('오늘의 퀴즈는 로그인한 뒤에 볼 수 있어요. 계정은 운영자가 만들어 줘요.')).toBeVisible()
  await page.waitForTimeout(300)
  expect(calls.count).toBe(0)
})

test('E11 로그인 사용자의 401 login_required는 공통 로그인 안내를 연다', async ({ page }) => {
  await setupQuiz(page, { respond: () => ({ status: 401, json: aiError('login_required') }) })
  await page.goto('/quiz')
  await expect(page.getByRole('dialog', { name: '로그인이 필요해요' })).toBeVisible()
  await expect(page.getByRole('alert')).toHaveCount(0)
})

test('E11 401이어도 code가 login_required가 아니면 로그인 안내를 열지 않는다', async ({ page }) => {
  await setupQuiz(page, { respond: () => ({ status: 401, json: aiError('invalid_credentials') }) })
  await page.goto('/quiz')
  await expect(page.getByRole('alert')).toContainText('퀴즈를 불러오지 못했어요')
  await expect(page.getByRole('dialog')).toHaveCount(0)
})

const QUIZ_ERRORS = [
  ['429 rate_limited', { status: 429, json: aiError('rate_limited') }, '요청이 많아요. 잠시 뒤에 다시 시도해 주세요.'],
  ['502 ai_unavailable', { status: 502, json: aiError('ai_unavailable') }, '퀴즈를 만드는 중 AI에 문제가 생겼어요. 다시 시도해 주세요.'],
  ['500 internal_error', { status: 500, json: aiError('internal_error') }, '퀴즈를 불러오지 못했어요'],
  ['네트워크 오류', 'abort', '퀴즈를 불러오지 못했어요'],
] as const

for (const [name, reply, message] of QUIZ_ERRORS) {
  test(`E11 ${name}는 전용 안내와 다시 시도를 보이고 저절로 다시 부르지 않으며 로그인 안내가 아니다`, async ({ page }) => {
    await page.clock.install()
    const calls = await setupQuiz(page, { respond: (n) => n === 1 ? reply : ok({ status: 'none' }) })
    await page.goto('/quiz')
    await expect(page.getByRole('alert')).toContainText(message)
    await expect(page.getByText('synthetic english message')).toHaveCount(0) // 영어 message 글자는 보이지 않는다
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await page.clock.fastForward(10 * 60 * 1000)
    await page.waitForTimeout(200)
    expect(calls.count).toBe(1) // 저절로 다시 부르지 않는다
    await quizRetry(page).click() // 사용자가 누르면 다시 보낸다
    await expect(page.getByRole('heading', { name: '오늘 풀 퀴즈가 없어요' })).toBeVisible()
    expect(calls.count).toBe(2)
  })
}

test('429의 retry_after_seconds 동안은 다시 시도해도 요청이 늘지 않고, 화면을 나갔다 돌아와도 같으며, 기한 뒤에 보낸다', async ({ page }) => {
  await page.clock.install()
  const calls = await setupQuiz(page, {
    respond: (n) => n === 1 ? { status: 429, json: { error: { ...aiError('rate_limited').error, retry_after_seconds: 60 } } } : ok({ status: 'none' }),
  })
  await page.goto('/quiz')
  await expect(page.getByText('60초 뒤에 다시 시도할 수 있어요')).toBeVisible()
  await expect(quizRetry(page)).toHaveAttribute('aria-disabled', 'true')
  await quizRetry(page).click({ force: true }) // aria-disabled라 Playwright는 기본으로 누르지 않는다. 눌러도 요청이 나가지 않는지 본다
  await page.waitForTimeout(200)
  expect(calls.count).toBe(1)
  await goInAppQuiz(page, '/')
  await goInAppQuiz(page, '/quiz') // 나갔다 돌아와도 서버 기한 전에는 요청하지 않는다
  await expect(page.getByRole('alert')).toContainText('요청이 많아요')
  await page.waitForTimeout(200)
  expect(calls.count).toBe(1)
  await page.clock.fastForward(61_000)
  await expect(quizRetry(page)).not.toHaveAttribute('aria-disabled', 'true')
  await quizRetry(page).click()
  await expect(page.getByRole('heading', { name: '오늘 풀 퀴즈가 없어요' })).toBeVisible()
  expect(calls.count).toBe(2)
})

// 앱 안에서 경로를 옮긴다(새로 고치지 않아 모듈의 요청 상태가 이어진다)
async function goInAppQuiz(page: Page, path: string) {
  await page.evaluate((to) => {
    history.pushState({}, '', to)
    dispatchEvent(new PopStateEvent('popstate'))
  }, path)
}

// 자체 점검에서 찾은 빈틈: 서버가 약속하지 않은 status나 모양이 이상한 응답을 줘도 화면이 깨지지 않고 오류 안내와 다시 시도가 보인다.
for (const [name, body] of [
  ['모르는 status', { status: 'something_new' }],
  ['status가 없는 응답', {}],
  ['ready인데 items가 배열이 아님', { status: 'ready', quiz_date: '2026-10-23', items: null }],
] as const) {
  test(`E11 ${name}는 화면을 깨지 않고 불러오지 못했다는 안내와 다시 시도를 보인다`, async ({ page }) => {
    const errors: string[] = []
    page.on('pageerror', (error) => errors.push(error.message))
    const calls = await setupQuiz(page, { respond: (n) => n === 1 ? ok(body) : ok({ status: 'none' }) })
    await page.goto('/quiz')
    await expect(page.getByRole('alert')).toContainText('퀴즈를 불러오지 못했어요')
    await expect(page.getByRole('heading', { level: 1, name: '퀴즈' })).toBeAttached()
    await quizRetry(page).click()
    await expect(page.getByRole('heading', { name: '오늘 풀 퀴즈가 없어요' })).toBeVisible()
    expect(calls.count).toBe(2)
    expect(errors).toEqual([])
  })
}

test('ready의 문항이 비어 있으면 퀴즈 없음 안내를 보인다', async ({ page }) => {
  await setupQuiz(page, { respond: () => ok({ status: 'ready', quiz_date: '2026-10-23', items: [] }) })
  await page.goto('/quiz')
  await expect(page.getByRole('heading', { name: '오늘 풀 퀴즈가 없어요' })).toBeVisible()
})

// 독립 리뷰에서 나온 빈틈: 본문이 null인 응답, 문항 배열 속 이상한 값, 포커스, 세션 만료 뒤 로그인 길, 계정 전환.
test('E11 본문이 JSON null이어도 로딩에 멈추지 않고 불러오지 못했다는 안내와 다시 시도를 보인다', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  const calls = await setupQuiz(page, { respond: (n) => n === 1 ? { status: 200, body: 'null', contentType: 'application/json' } : ok({ status: 'none' }) })
  await page.goto('/quiz')
  await expect(page.getByRole('alert')).toContainText('퀴즈를 불러오지 못했어요')
  await quizRetry(page).click()
  await expect(page.getByRole('heading', { name: '오늘 풀 퀴즈가 없어요' })).toBeVisible()
  expect(calls.count).toBe(2)
  expect(errors).toEqual([])
})

test('ready의 문항 배열에 null·낯선 값이 섞여도 읽을 수 있는 문항만 보이고, 하나도 읽을 수 없으면 오류 안내다', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  await setupQuiz(page, {
    respond: (n) => n === 1
      ? ok({ status: 'ready', quiz_date: '2026-10-23', items: [null, 7, { id: 'x' }, { ...quizItems[1], followups: null }, quizItems[0]] })
      : ok({ status: 'ready', quiz_date: '2026-10-23', items: [null, {}] }),
  })
  await page.goto('/quiz')
  await expect(page.getByRole('heading', { name: '합성 질문 1입니다.' })).toBeVisible()
  await expect(page.getByText('1문제 중 1번째')).toBeVisible()
  expect(errors).toEqual([])
  await page.reload() // 두 번째 응답(읽을 수 있는 문항 없음)을 받는다
  await expect(page.getByRole('alert')).toContainText('퀴즈를 불러오지 못했어요')
  expect(errors).toEqual([])
})

test('다시 확인을 누르면 포커스가 사라지지 않고 결과 영역에 남는다', async ({ page }) => {
  const held = gate()
  await setupQuiz(page, { respond: async (n) => { if (n === 1) return ok({ status: 'ai_limit_reached' }); await held.promise; return ok({ status: 'not_open' }) } })
  await page.goto('/quiz')
  await quizRecheck(page).click()
  await expect(page.getByRole('heading', { name: '오늘의 퀴즈를 불러오는 중이에요' })).toBeVisible()
  await expect(page.locator('main > div[tabindex="-1"]')).toBeFocused()
  held.release()
  await expect(page.getByRole('heading', { name: '지금 볼 수 있는 문제가 없어요' })).toBeVisible()
  await expect(page.locator('main > div[tabindex="-1"]')).toBeFocused()
})

test('로그인 사용자의 401 login_required 뒤 안내를 닫아도 화면에 로그인으로 가는 길이 있다', async ({ page }) => {
  await setupQuiz(page, { respond: () => ({ status: 401, json: aiError('login_required') }) })
  await page.goto('/quiz')
  await expect(page.getByRole('dialog', { name: '로그인이 필요해요' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('main').getByRole('link', { name: '로그인' })).toHaveAttribute('href', '/login')
})

test('429 대기는 같은 계정에만 적용되고 다른 계정으로 바뀌면 이어받지 않는다', async ({ page }) => {
  const calls = await setupQuiz(page, {
    respond: (n) => n === 1 ? { status: 429, json: { error: { ...aiError('rate_limited').error, retry_after_seconds: 60 } } } : ok({ status: 'none' }),
  })
  await page.goto('/')
  const outcomes = await page.evaluate(async () => {
    const { requestQuizToday } = await import('/src/quiz/quizToday.ts')
    const result = async (account: string) => requestQuizToday(account).then(() => 'ok', () => 'error')
    return [await result('member:가'), await result('member:가'), await result('member:나')]
  })
  expect(outcomes).toEqual(['error', 'error', 'ok']) // 같은 계정은 서버 기한까지 막히고(요청 안 나감), 다른 계정은 바로 요청한다
  expect(calls.count).toBe(2)
})

test('generating 대기 중(타이머 예약 상태)에 화면을 떠나면 이후 요청이 나가지 않는다', async ({ page }) => {
  await page.clock.install()
  const calls = await setupQuiz(page, { respond: () => ok({ status: 'generating', retry_after_seconds: 10 }) })
  await page.goto('/quiz')
  await expect(page.getByRole('heading', { name: '퀴즈를 만드는 중이에요' })).toBeVisible()
  await page.clock.fastForward(3_000)
  await goInAppQuiz(page, '/')
  await expect(page.getByRole('heading', { level: 1, name: '과목' })).toBeVisible()
  await page.clock.fastForward(60_000)
  await page.waitForTimeout(300)
  expect(calls.count).toBe(1)
})

// PR #79 AI 리뷰 P1: 표시 이름·역할이 같은 다른 계정이 이전 계정의 진행 중 E11 요청과 429 대기를 이어받으면 안 된다.
// 계정 구분은 표시 이름이 아니라 로그인·로그아웃 때마다 올라가는 세션 번호로 한다. 브라우저에서 실제 로그아웃·로그인 흐름으로 시험한다.
async function setupAccountSwitch(page: Page, respond: (n: number) => QuizReply | Promise<QuizReply>) {
  const state = { loggedIn: true, calls: 0 }
  await page.route('**/api/me', (route) => route.fulfill({ json: state.loggedIn ? { authenticated: true, role: 'member', display_name: '같은이름' } : { authenticated: false } }))
  await page.route('**/api/notes', (route) => route.fulfill({ json: { subjects: [], notes: [] } }))
  await page.route('**/api/auth/logout', (route) => {
    state.loggedIn = false
    return route.fulfill({ status: 204 })
  })
  await page.route('**/api/auth/login', (route) => {
    state.loggedIn = true
    return route.fulfill({ json: { user: { role: 'member', display_name: '같은이름' } } })
  })
  await page.route('**/api/quiz/today', async (route) => {
    state.calls += 1
    const reply = await respond(state.calls)
    if (reply === 'abort') return route.abort()
    return route.fulfill(reply)
  })
  return state
}

// 로그아웃한 뒤 같은 표시 이름의 다른 계정(B)으로 로그인해 퀴즈 화면으로 온다.
async function switchToSameNameAccount(page: Page) {
  await page.getByRole('button', { name: /^내 계정/ }).click()
  await page.getByRole('menuitem', { name: '로그아웃' }).click()
  await expect(page).toHaveURL(/\/$/)
  await goInAppQuiz(page, '/login')
  await page.getByLabel('이메일').fill('b@example.test')
  await page.getByLabel('비밀번호').fill('example-password')
  await page.getByRole('button', { name: '로그인' }).click()
  await expect(page).toHaveURL(/\/$/)
  await goInAppQuiz(page, '/quiz')
}

const quizReady = (title: string): QuizReply => ok({ status: 'ready', quiz_date: '2026-10-23', items: [{ ...quizItems[0], question: title }] })

test('A의 E11 요청이 진행 중일 때 로그아웃하고 같은 표시 이름의 B로 로그인해도 B는 A의 요청·문항을 받지 않는다', async ({ page }) => {
  const held = gate()
  const state = await setupAccountSwitch(page, async (n) => {
    if (n === 1) {
      await held.promise
      return quizReady('A의 문항')
    }
    return quizReady('B의 문항')
  })
  await page.goto('/quiz')
  await expect.poll(() => state.calls).toBe(1)
  await switchToSameNameAccount(page)
  await expect(page.getByRole('heading', { name: 'B의 문항' })).toBeVisible()
  expect(state.calls).toBe(2) // B는 A의 진행 중 요청을 이어받지 않고 자기 요청을 보낸다
  held.release() // 늦게 도착한 A의 응답
  await page.waitForTimeout(300)
  await expect(page.getByText('A의 문항')).toHaveCount(0)
  await expect(page.getByRole('heading', { name: 'B의 문항' })).toBeVisible()
})

test('A가 429 대기 중일 때 같은 표시 이름의 B로 로그인하면 B는 그 대기를 이어받지 않는다', async ({ page }) => {
  const state = await setupAccountSwitch(page, (n) => n === 1
    ? { status: 429, json: { error: { ...aiError('rate_limited').error, retry_after_seconds: 600 } } }
    : ok({ status: 'none' }))
  await page.goto('/quiz')
  await expect(page.getByText('600초 뒤에 다시 시도할 수 있어요')).toBeVisible()
  await switchToSameNameAccount(page)
  await expect(page.getByRole('heading', { name: '오늘 풀 퀴즈가 없어요' })).toBeVisible()
  expect(state.calls).toBe(2)
  await expect(page.getByText('초 뒤에 다시 시도할 수 있어요')).toHaveCount(0)
})

// ---- MEG-107 오류 신고(E10). 실제 AI 설명 시트와 퀴즈 카드에서 브라우저 fetch 경로와 합성 HTTP 응답으로 시험한다. ----
// 실제 백엔드의 E10 저장, 서버의 중복 방지, 운영자 신고 목록은 확인하지 못한다.

type ReportCall = { target: { type: string; id: number }; body: string }
type ReportReply = { status: number; json: unknown } | 'abort'

async function setupReport(page: Page, respond: (call: ReportCall, n: number) => ReportReply | Promise<ReportReply>, ai: { explain?: unknown } = {}) {
  const calls: ReportCall[] = []
  await setupAi(page, { member: true, respond: () => ({ status: 200, json: ai.explain ?? aiSuccess }) })
  await page.route('**/api/reports', async (route) => {
    calls.push(route.request().postDataJSON())
    const reply = await respond(calls[calls.length - 1], calls.length)
    if (reply === 'abort') return route.abort()
    return route.fulfill(reply)
  })
  return calls
}

const reportSheet = (page: Page) => page.getByRole('dialog', { name: '오류 신고' })
const reportOpen = (page: Page) => page.getByRole('dialog', { name: 'UnknownWord' }).getByRole('button', { name: '오류 신고' })
const reportSubmit = (page: Page) => reportSheet(page).getByRole('button', { name: '신고 보내기' })
const reportInput = (page: Page) => reportSheet(page).getByLabel('신고 내용')
const created = (): ReportReply => ({ status: 201, json: { id: 5, status: 'open' } })

async function openReportFromAi(page: Page, text = '합성 신고 내용') {
  await page.goto('/notes/31')
  await askAi(page)
  await expect(page.getByText('합성 AI 설명입니다.')).toBeVisible()
  await reportOpen(page).click()
  await expect(reportSheet(page)).toBeVisible()
  if (text) await reportInput(page).fill(text)
}

test('AC-1 AI 설명 시트에서 신고를 보내면 target과 본문이 전달되고 201 뒤 입력 화면이 닫히며 접수 안내가 보인다', async ({ page }) => {
  const calls = await setupReport(page, () => created())
  await openReportFromAi(page)
  await reportSubmit(page).click()
  await expect(reportSheet(page)).toBeHidden()
  await expect(page.getByRole('status').filter({ hasText: '신고가 접수됐어요' })).toBeVisible()
  expect(calls).toEqual([{ target: { type: 'ai_explanation', id: 31 }, body: '합성 신고 내용' }])
  await expect(page.getByRole('status').filter({ hasText: '이미 접수된 신고예요' })).toHaveCount(0)
})

test('AC-1 퀴즈 카드에서 신고를 보내면 quiz_item 문항 id와 본문이 전달된다', async ({ page }) => {
  const calls: ReportCall[] = []
  await setupQuiz(page, { respond: () => ok({ status: 'ready', quiz_date: '2026-10-23', items: quizItems }) })
  await page.route('**/api/reports', (route) => {
    calls.push(route.request().postDataJSON())
    return route.fulfill({ status: 201, json: { id: 6, status: 'open' } })
  })
  await page.goto('/quiz')
  await page.getByRole('button', { name: '다음 문제' }).click()
  const second = page.getByRole('article', { name: '합성 질문 2입니다.' })
  await second.getByRole('button', { name: '문제 오류 신고' }).click()
  await reportInput(page).fill('질문이 이상해요')
  await reportSubmit(page).click()
  await expect(reportSheet(page)).toBeHidden()
  await expect(second.getByRole('status').filter({ hasText: '신고가 접수됐어요' })).toBeVisible()
  await page.getByRole('button', { name: '이전 문제' }).click()
  await expect(page.getByText('신고가 접수됐어요')).toBeHidden() // 다른 문제에는 안내가 없다
  expect(calls).toEqual([{ target: { type: 'quiz_item', id: 42 }, body: '질문이 이상해요' }])
})

test('reportable이 false인 1회용 AI 설명에는 신고 버튼이 없다', async ({ page }) => {
  await setupReport(page, () => created(), { explain: { source: 'ai', term: null, explanation: { id: null, body: '합성 1회용 AI 설명입니다.' }, reportable: false } })
  await page.goto('/notes/31')
  await askAi(page)
  await expect(page.getByText('합성 1회용 AI 설명입니다.')).toBeVisible()
  await expect(page.getByRole('button', { name: '오류 신고' })).toHaveCount(0)
})

test('reportable이 true여도 explanation.id가 없으면 신고 버튼이 없다', async ({ page }) => {
  await setupReport(page, () => created(), { explain: { ...aiSuccess, explanation: { ...aiSuccess.explanation, id: null } } })
  await page.goto('/notes/31')
  await askAi(page)
  await expect(page.getByText('합성 AI 설명입니다.')).toBeVisible()
  await expect(page.getByRole('button', { name: '오류 신고' })).toHaveCount(0)
})

test('AC-3 기존 신고가 200으로 돌아오면 오류가 아니라 성공이고 "이미 접수된 신고예요"가 보인다', async ({ page }) => {
  await setupReport(page, () => ({ status: 200, json: { id: 5, status: 'open' } }))
  await openReportFromAi(page)
  await reportSubmit(page).click()
  await expect(reportSheet(page)).toBeHidden()
  await expect(page.getByRole('status').filter({ hasText: '신고가 접수됐어요' })).toBeVisible()
  await expect(page.getByRole('status').filter({ hasText: '이미 접수된 신고예요' })).toBeVisible()
  await expect(page.getByRole('alert')).toHaveCount(0)
})

test('AC-2 404는 공통 안내를 보이고 입력한 내용을 유지한다(사유를 추측하지 않는다)', async ({ page }) => {
  await setupReport(page, () => ({ status: 404, json: aiError('not_found') }))
  await openReportFromAi(page)
  await reportSubmit(page).click()
  await expect(reportSheet(page).getByRole('alert')).toContainText('신고할 대상을 찾을 수 없어요')
  await expect(reportSheet(page)).toBeVisible()
  await expect(reportInput(page)).toHaveValue('합성 신고 내용')
})

test('AC-2 422는 fields[].reason에 따라 내용 칸 아래에 안내하고 입력을 유지한다', async ({ page }) => {
  await setupReport(page, () => ({ status: 422, json: { error: { ...aiError('validation_failed').error, fields: [{ name: 'body', reason: 'too_long', message: 'Value is too long' }] } } }))
  await openReportFromAi(page)
  await reportSubmit(page).click()
  await expect(reportSheet(page).getByRole('alert')).toContainText('1,000자 이하')
  await expect(reportInput(page)).toHaveAttribute('aria-invalid', 'true')
  await expect(reportInput(page)).toHaveValue('합성 신고 내용')
  await expect(reportSheet(page)).toBeVisible()
})

test('AC-2 401 login_required는 로그인 안내를 열고, 안내를 닫아도 작성한 신고 내용이 남는다', async ({ page }) => {
  await setupReport(page, () => ({ status: 401, json: aiError('login_required') }))
  await openReportFromAi(page, '로그인이 풀리기 전에 쓴 내용')
  await reportSubmit(page).click()
  await expect(aiLoginSheet(page)).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(aiLoginSheet(page)).toBeHidden()
  await expect(reportSheet(page)).toBeVisible()
  await expect(reportInput(page)).toHaveValue('로그인이 풀리기 전에 쓴 내용')
})

test('AC-2 429는 입력을 유지하고 retry_after_seconds가 지난 뒤에만 다시 보낼 수 있다', async ({ page }) => {
  await page.clock.install()
  const calls = await setupReport(page, (_call, n) => n === 1
    ? { status: 429, json: { error: { ...aiError('rate_limited').error, retry_after_seconds: 30 } } }
    : created())
  await openReportFromAi(page)
  await reportSubmit(page).click()
  await expect(reportSheet(page).getByRole('alert')).toContainText('30초 뒤에 다시 보낼 수 있어요')
  await expect(reportInput(page)).toHaveValue('합성 신고 내용')
  await reportSubmit(page).click({ force: true })
  await page.waitForTimeout(200)
  expect(calls).toHaveLength(1) // 기한 전에는 다시 보내지 않는다
  await page.clock.fastForward(31_000)
  await expect(reportSubmit(page)).not.toHaveAttribute('aria-disabled', 'true')
  await reportSubmit(page).click()
  await expect(reportSheet(page)).toBeHidden()
  expect(calls).toHaveLength(2)
})

test('AC-2 네트워크 오류 뒤에는 입력을 유지하고 바로 다시 보낼 수 있다', async ({ page }) => {
  const calls = await setupReport(page, (_call, n) => n === 1 ? 'abort' : created())
  await openReportFromAi(page)
  await reportSubmit(page).click()
  await expect(reportSheet(page).getByRole('alert')).toContainText('신고를 보내지 못했어요')
  await expect(reportInput(page)).toHaveValue('합성 신고 내용')
  await reportSubmit(page).click()
  await expect(reportSheet(page)).toBeHidden()
  expect(calls).toHaveLength(2)
})

test('입력 경계: 빈 본문도 보내고, 현재 글자 수와 상한을 보이며, 상한을 넘는 입력은 1,000자로 줄인다', async ({ page }) => {
  const calls = await setupReport(page, () => created())
  await openReportFromAi(page, '')
  await expect(reportSheet(page).getByText('0 / 1,000자')).toBeVisible()
  await reportInput(page).fill('😀'.repeat(1200)) // 😀는 UTF-16으로 두 칸이지만 코드포인트로는 하나다. 글자 수는 코드포인트로 센다
  await expect(reportSheet(page).getByText('1,000 / 1,000자')).toBeVisible()
  expect([...(await reportInput(page).inputValue())]).toHaveLength(1000)
  await reportInput(page).fill('')
  await reportSubmit(page).click()
  await expect(reportSheet(page)).toBeHidden()
  expect(calls).toEqual([{ target: { type: 'ai_explanation', id: 31 }, body: '' }])
})

test('보내는 동안에는 보내기 버튼이 막혀 같은 신고가 두 번 나가지 않는다', async ({ page }) => {
  const held = gate()
  const calls = await setupReport(page, async () => {
    await held.promise
    return created()
  })
  await openReportFromAi(page)
  await reportSubmit(page).click()
  await expect(reportSubmit(page)).toHaveAttribute('aria-disabled', 'true')
  await reportSubmit(page).click({ force: true })
  await page.waitForTimeout(200)
  expect(calls).toHaveLength(1)
  held.release()
  await expect(reportSheet(page)).toBeHidden()
})

// 독립 리뷰 보완: 보내는 중 시트를 닫은 뒤 늦게 429가 와도 다시 열면 이유가 보이고, 보내는 동안에는 입력칸이 잠긴다.
test('보내는 중 시트를 닫은 뒤 늦게 429가 와도 다시 열면 대기 안내가 보이고 보내기가 막혀 있다', async ({ page }) => {
  const held = gate()
  const calls = await setupReport(page, async () => {
    await held.promise
    return { status: 429, json: { error: { ...aiError('rate_limited').error, retry_after_seconds: 600 } } }
  })
  await openReportFromAi(page)
  await reportSubmit(page).click()
  await page.keyboard.press('Escape')
  await expect(reportSheet(page)).toBeHidden()
  held.release()
  await page.waitForTimeout(300)
  await reportOpen(page).click()
  await expect(reportSheet(page).getByRole('alert')).toContainText('600초 뒤에 다시 보낼 수 있어요')
  await expect(reportSubmit(page)).toHaveAttribute('aria-disabled', 'true')
  await expect(reportInput(page)).toHaveValue('합성 신고 내용')
  expect(calls).toHaveLength(1)
})

test('보내는 동안에는 입력칸이 읽기 전용이라 그 사이에 고친 내용이 성공 뒤 조용히 사라지지 않는다', async ({ page }) => {
  const held = gate()
  await setupReport(page, async () => {
    await held.promise
    return created()
  })
  await openReportFromAi(page)
  await reportSubmit(page).click()
  await expect(reportInput(page)).toHaveAttribute('aria-disabled', 'true')
  await expect(reportInput(page)).toHaveAttribute('readonly', '')
  held.release()
  await expect(reportSheet(page)).toBeHidden()
})

test('신고 시트에서 Esc나 닫기를 눌러도 바깥 AI 설명 시트는 열려 있다(겹친 시트는 안쪽만 닫힌다)', async ({ page }) => {
  await setupReport(page, () => created())
  await openReportFromAi(page, '')
  await page.keyboard.press('Escape')
  await expect(reportSheet(page)).toBeHidden()
  await expect(page.getByRole('dialog', { name: 'UnknownWord' })).toBeVisible()
  await reportOpen(page).click()
  await reportSheet(page).getByRole('button', { name: '닫기' }).click()
  await expect(reportSheet(page)).toBeHidden()
  await expect(page.getByRole('dialog', { name: 'UnknownWord' })).toBeVisible()
  await expect(page.getByText('합성 AI 설명입니다.')).toBeVisible()
})

// 준성님 답변(2026-11-02) 반영: 422의 target 오류와 알 수 없는 필드·reason도 안내와 입력 유지, 1,000자는 코드포인트 기준(조합 이모지 포함).
const validation = (fields: { name: string; reason: string }[]): ReportReply => ({
  status: 422,
  json: { error: { ...aiError('validation_failed').error, fields: fields.map((field) => ({ ...field, message: 'synthetic english message' })) } },
})

for (const [name, reply] of [
  ['target required', validation([{ name: 'target', reason: 'required' }])],
  ['target.type invalid_value', validation([{ name: 'target.type', reason: 'invalid_value' }])],
] as const) {
  test(`AC-2 422 ${name}는 대상 안내를 보이고 입력을 유지한다`, async ({ page }) => {
    await setupReport(page, () => reply)
    await openReportFromAi(page)
    await reportSubmit(page).click()
    await expect(reportSheet(page).getByRole('alert')).toContainText('신고할 대상을 찾을 수 없어요')
    await expect(reportInput(page)).toHaveValue('합성 신고 내용')
  })
}

test('AC-2 알 수 없는 422 필드·reason도 안내를 보이고 입력을 유지한다(message로 분기하지 않는다)', async ({ page }) => {
  await setupReport(page, () => validation([{ name: 'something_new', reason: 'unknown_reason' }]))
  await openReportFromAi(page)
  await reportSubmit(page).click()
  await expect(reportSheet(page).getByRole('alert')).toContainText('신고를 보내지 못했어요')
  await expect(reportInput(page)).toHaveValue('합성 신고 내용')
  await expect(reportSheet(page)).toBeVisible()
})

test('입력 경계: 1,000자는 코드포인트 기준이다(조합 이모지는 화면에 하나여도 여러 글자로 센다)', async ({ page }) => {
  const calls = await setupReport(page, () => created())
  await openReportFromAi(page, '')
  const family = '👨‍👩‍👧' // 코드포인트 5개(사람 3 + 이음 문자 2)
  expect([...family]).toHaveLength(5)
  await reportInput(page).fill(family.repeat(200)) // 정확히 1,000 코드포인트: 줄이지 않고 그대로 보낸다
  await expect(reportSheet(page).getByText('1,000 / 1,000자')).toBeVisible()
  await reportSubmit(page).click()
  await expect(reportSheet(page)).toBeHidden()
  expect(calls[0].body).toBe(family.repeat(200))
  await reportOpen(page).click()
  await reportInput(page).fill(family.repeat(201)) // 1,005 코드포인트: 서버가 거부하기 전에 화면이 1,000으로 줄인다
  await expect(reportSheet(page).getByText('1,000 / 1,000자')).toBeVisible()
  expect([...(await reportInput(page).inputValue())]).toHaveLength(1000)
})

// PR #88 Codex 리뷰 P2: 겹쳐 열린 BottomSheet가 각자 저장한 overflow를 복원하다가 로그인 페이지로 이동한 뒤에도 스크롤 잠금이 남았다.
// 마지막 모달이 닫힐 때 원래 값으로 돌아가야 한다.
const bodyOverflow = (page: Page) => page.evaluate(() => document.body.style.overflow)

test('신고 중 401로 로그인 안내를 열고 로그인 링크로 이동하면 페이지 스크롤 잠금이 풀린다', async ({ page }) => {
  await setupReport(page, () => ({ status: 401, json: aiError('login_required') }))
  await openReportFromAi(page)
  await reportSubmit(page).click()
  await expect(aiLoginSheet(page)).toBeVisible()
  expect(await bodyOverflow(page)).toBe('hidden')
  await aiLoginSheet(page).getByRole('link', { name: '로그인' }).click()
  await expect.poll(() => bodyOverflow(page)).toBe('')
})

test('겹친 시트는 안쪽만 닫아도 바깥 시트가 열려 있는 동안 스크롤 잠금을 유지하고, 모두 닫히면 푼다', async ({ page }) => {
  await setupReport(page, () => created())
  await openReportFromAi(page, '')
  expect(await bodyOverflow(page)).toBe('hidden')
  await page.keyboard.press('Escape') // 신고 시트만 닫는다
  await expect(reportSheet(page)).toBeHidden()
  expect(await bodyOverflow(page)).toBe('hidden') // AI 설명 시트가 아직 열려 있다
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog', { name: 'UnknownWord' })).toBeHidden()
  expect(await bodyOverflow(page)).toBe('')
})

// ---- MEG-137 AI 설명(E09) 요청·재시도 키·대기를 로그인 세션별로 분리. 실제 로그아웃·로그인 흐름과 합성 HTTP 응답으로 시험한다. ----
// 같은 노트·개정·선택을 다른 계정(표시 이름이 같아도 된다)이 요청해도 이전 세션의 진행 중 요청·응답·오류·대기·재시도 키를 이어받으면 안 된다.
// 실제 백엔드의 E09·세션 만료·권한/열람 기록은 확인하지 못한다.

async function setupAiSwitch(page: Page, respond: (call: AiCall, n: number) => AiReply | Promise<AiReply>) {
  const state = { loggedIn: true, calls: [] as AiCall[] }
  await page.route('**/api/me', (route) => route.fulfill({ json: state.loggedIn ? { authenticated: true, role: 'member', display_name: '같은이름' } : { authenticated: false } }))
  await page.route('**/api/notes', (route) => route.fulfill({ json: { subjects: [], notes: [] } }))
  await page.route('**/api/notes/31', (route) => route.fulfill({ json: aiNote('hello UnknownWord 끝', 5) }))
  await page.route('**/api/auth/logout', (route) => {
    state.loggedIn = false
    return route.fulfill({ status: 204 })
  })
  await page.route('**/api/auth/login', (route) => {
    state.loggedIn = true
    return route.fulfill({ json: { user: { role: 'member', display_name: '같은이름' } } })
  })
  await page.route('**/api/ai/explanations', async (route) => {
    const request = route.request()
    const call: AiCall = { key: request.headers()['idempotency-key'], body: request.postDataJSON() }
    state.calls.push(call)
    const reply = await respond(call, state.calls.length)
    if (reply === 'abort') return route.abort()
    return route.fulfill(reply)
  })
  return state
}

// 열려 있는 시트를 닫고 로그아웃한 뒤 같은 표시 이름의 다른 계정(B)으로 로그인해, 같은 노트로 돌아온다.
async function switchToAccountB(page: Page) {
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: /^내 계정/ }).click()
  await page.getByRole('menuitem', { name: '로그아웃' }).click()
  await expect(page).toHaveURL(/\/$/)
  await goInAppQuiz(page, '/login')
  await page.getByLabel('이메일').fill('b@example.test')
  await page.getByLabel('비밀번호').fill('example-password')
  await page.getByRole('button', { name: '로그인' }).click()
  await expect(page).toHaveURL(/\/$/)
  await goInAppQuiz(page, '/notes/31')
  await page.locator('[data-note-body]').waitFor()
}

const aiText = (text: string) => ({ status: 200, json: { ...aiSuccess, explanation: { ...aiSuccess.explanation, body: text } } })

test('AC-1 A의 E09가 진행 중일 때 닫고 로그아웃 → B 로그인 → 같은 선택을 요청하면 B가 별도 요청을 보내 B 응답만 보이고, 늦은 A 성공은 영향이 없다', async ({ page }) => {
  const held = gate()
  const state = await setupAiSwitch(page, async (_call, n) => {
    if (n === 1) {
      await held.promise
      return aiText('A의 설명')
    }
    return aiText('B의 설명')
  })
  await page.goto('/notes/31')
  await askAi(page)
  await expect.poll(() => state.calls.length).toBe(1)
  await switchToAccountB(page)
  await askAi(page)
  const sheet = page.getByRole('dialog', { name: 'UnknownWord' })
  await expect(sheet.getByText('B의 설명')).toBeVisible()
  expect(state.calls).toHaveLength(2) // B는 A의 진행 중 요청을 이어받지 않고 자기 요청을 보낸다
  held.release() // 늦게 도착한 A의 성공
  await page.waitForTimeout(300)
  await expect(page.getByText('A의 설명')).toHaveCount(0)
  await expect(sheet.getByText('B의 설명')).toBeVisible()
})

test('AC-1 늦게 도착한 A의 오류도 B 화면과 상태에 영향을 주지 않는다', async ({ page }) => {
  const held = gate()
  const state = await setupAiSwitch(page, async (_call, n) => {
    if (n === 1) {
      await held.promise
      return { status: 500, json: aiError('internal_error') }
    }
    return aiText('B의 설명')
  })
  await page.goto('/notes/31')
  await askAi(page)
  await expect.poll(() => state.calls.length).toBe(1)
  await switchToAccountB(page)
  await askAi(page)
  const sheet = page.getByRole('dialog', { name: 'UnknownWord' })
  await expect(sheet.getByText('B의 설명')).toBeVisible()
  held.release()
  await page.waitForTimeout(300)
  await expect(page.getByRole('alert')).toHaveCount(0)
  await expect(sheet.getByText('B의 설명')).toBeVisible()
})

for (const [name, reply, wait] of [
  ['429 rate_limited', { status: 429, json: { error: { ...aiError('rate_limited').error, retry_after_seconds: 600 } } }, '600초 뒤에 다시 시도할 수 있어요'],
  ['409 in_progress', { status: 409, json: { error: { ...aiError('conflict', 'in_progress').error, retry_after_seconds: 600 } } }, '600초 뒤에 다시 시도할 수 있어요'],
] as const) {
  test(`AC-2 A의 ${name} 대기가 B에게 이어지지 않는다`, async ({ page }) => {
    const state = await setupAiSwitch(page, (_call, n) => n === 1 ? reply : aiText('B의 설명'))
    await page.goto('/notes/31')
    await askAi(page)
    await expect(page.getByRole('dialog', { name: 'UnknownWord' }).getByText(wait)).toBeVisible()
    await switchToAccountB(page)
    await askAi(page)
    const sheet = page.getByRole('dialog', { name: 'UnknownWord' })
    await expect(sheet.getByText('B의 설명')).toBeVisible()
    expect(state.calls).toHaveLength(2)
    await expect(sheet.getByText('초 뒤에 다시 시도할 수 있어요')).toHaveCount(0)
  })
}

test('AC-2 B의 대기가 있는 중 늦게 온 A의 응답이 B의 대기를 바꾸지 않는다', async ({ page }) => {
  await page.clock.install()
  const held = gate()
  const state = await setupAiSwitch(page, async (_call, n) => {
    if (n === 1) {
      await held.promise
      return { status: 429, json: { error: { ...aiError('rate_limited').error, retry_after_seconds: 5 } } }
    }
    return { status: 429, json: { error: { ...aiError('rate_limited').error, retry_after_seconds: 600 } } }
  })
  await page.goto('/notes/31')
  await askAi(page)
  await expect.poll(() => state.calls.length).toBe(1)
  await switchToAccountB(page)
  await askAi(page)
  const sheet = page.getByRole('dialog', { name: 'UnknownWord' })
  await expect(sheet.getByText('600초 뒤에 다시 시도할 수 있어요')).toBeVisible()
  held.release() // A의 늦은 429(5초 대기)
  await page.waitForTimeout(300)
  await page.clock.fastForward(10_000) // A의 5초가 지나도 B는 600초 대기를 유지한다
  await expect(retryButton(page)).toHaveAttribute('aria-disabled', 'true')
  await retryButton(page).click({ force: true })
  await page.waitForTimeout(200)
  expect(state.calls).toHaveLength(2)
})

test('AC-3 A의 응답 미확정(network_error) 뒤 B의 첫 요청은 새 Idempotency-Key를 쓴다', async ({ page }) => {
  const state = await setupAiSwitch(page, (_call, n) => n === 1 ? 'abort' : aiText('B의 설명'))
  await page.goto('/notes/31')
  await askAi(page)
  await expect(page.getByRole('dialog', { name: 'UnknownWord' }).getByText('AI 설명을 불러오지 못했어요')).toBeVisible()
  await switchToAccountB(page)
  await askAi(page)
  await expect(page.getByRole('dialog', { name: 'UnknownWord' }).getByText('B의 설명')).toBeVisible()
  expect(state.calls).toHaveLength(2)
  expect(state.calls[0].key).toBeTruthy()
  expect(state.calls[1].key).toBeTruthy()
  expect(state.calls[1].key).not.toBe(state.calls[0].key)
})

// 독립 리뷰 보완: 로그인·로그아웃이 실패하면 세션이 바뀐 것이 아니므로 같은 계정의 재시도 키·대기가 끊기지 않는다. 대기 조회는 요청을 시작한 세션 번호로 한다.
test('로그아웃이 실패하면 같은 계정의 응답 미확정 재시도 키가 이어진다', async ({ page }) => {
  const state = await setupAiSwitch(page, (_call, n) => n === 1 ? 'abort' : aiText('A의 설명'))
  await page.route('**/api/auth/logout', (route) => route.fulfill({ status: 500, json: aiError('internal_error') })) // 나중에 등록한 경로가 우선한다
  await page.goto('/notes/31')
  await askAi(page)
  await expect(page.getByRole('dialog', { name: 'UnknownWord' }).getByText('AI 설명을 불러오지 못했어요')).toBeVisible()
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: /^내 계정/ }).click()
  await page.getByRole('menuitem', { name: '로그아웃' }).click()
  await expect(page.getByRole('alert')).toBeVisible() // 로그아웃 실패 안내. 로그인 상태는 그대로다
  await page.keyboard.press('Escape')
  await askAi(page)
  await expect(page.getByRole('dialog', { name: 'UnknownWord' }).getByText('A의 설명')).toBeVisible()
  expect(state.calls).toHaveLength(2)
  expect(state.calls[1].key).toBe(state.calls[0].key) // 같은 세션이라 응답을 받지 못한 요청의 키를 다시 쓴다
})

test('로그인에 실패해도 세션 번호는 올라가지 않고 성공하면 올라간다', async ({ page }) => {
  await page.route('**/api/me', (route) => route.fulfill({ json: { authenticated: false } }))
  let fail = true
  await page.route('**/api/auth/login', (route) => fail
    ? route.fulfill({ status: 401, json: aiError('invalid_credentials') })
    : route.fulfill({ json: { user: { role: 'member', display_name: '같은이름' } } }))
  await page.goto('/')
  const result = await page.evaluate(async (shouldFail) => {
    const { login } = await import('/src/auth/login.ts')
    const { currentSession } = await import('/src/auth/sessionGeneration.ts')
    const before = currentSession()
    await login('a@example.test', 'wrong').catch(() => {})
    const afterFailure = currentSession()
    return { before, afterFailure, shouldFail }
  }, fail)
  expect(result.afterFailure).toBe(result.before)
  fail = false
  const afterSuccess = await page.evaluate(async () => {
    const { login } = await import('/src/auth/login.ts')
    const { currentSession } = await import('/src/auth/sessionGeneration.ts')
    const before = currentSession()
    await login('a@example.test', 'right')
    return currentSession() > before
  })
  expect(afterSuccess).toBe(true)
})

test('서버 대기 시각은 요청을 시작한 세션 번호로 조회한다(다른 세션 번호로는 보이지 않는다)', async ({ page }) => {
  await page.route('**/api/ai/explanations', (route) => route.fulfill({ status: 429, json: { error: { ...aiError('rate_limited').error, retry_after_seconds: 60 } } }))
  await page.goto('/')
  const result = await page.evaluate(async () => {
    const { requestExplanation, retryAvailableAt } = await import('/src/ai/explain.ts')
    const target = { noteId: 31, revision: 5, start: 0, end: 4 }
    await requestExplanation(target, 9001).catch(() => {})
    return { same: retryAvailableAt(target, 9001) !== null, other: retryAvailableAt(target, 9002) }
  })
  expect(result.same).toBe(true)
  expect(result.other).toBeNull()
})

// ---- MEG-140 노트 본문의 mermaid 코드 블록을 다이어그램 그림으로 보여준다. 실제 노트 화면과 합성 HTTP 응답으로 시험한다. ----
// 언어 표시가 있는 울타리(```mermaid)만 그린다. 실제 Notion 노트에 표시가 남는 것은 MEG-149(가져오기)가 끝나야 한다. 이 시험은 합성 노트다.

const FLOW = '```mermaid\ngraph TD\n  A[시작] --> B[끝]\n```'
const diagram = (page: Page) => page.getByRole('img', { name: 'mermaid 다이어그램' })

async function openMermaidNote(page: Page, body: string) {
  await setupAi(page, { member: false, body })
  await page.goto('/notes/31')
  await page.locator('[data-note-body]').waitFor()
}

test('AC-1 mermaid 블록이 든 노트를 열면 그 자리에 다이어그램 그림이 보이고 원문 코드는 보이지 않는다', async ({ page }) => {
  await openMermaidNote(page, `앞 문단\n\n${FLOW}\n\n뒤 문단`)
  await expect(diagram(page)).toBeVisible()
  expect(await diagram(page).evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0)).toBe(true)
  const body = page.locator('[data-note-body]')
  await expect(body.getByText('graph TD')).toBeHidden() // 원문은 눈에 보이지 않는 접근성 설명에만 있다
  await expect(body.locator('pre')).toHaveCount(0)
  await expect(body.getByText('앞 문단')).toBeVisible()
  await expect(body.getByText('뒤 문단')).toBeVisible()
})

test('AC-1 한 노트의 mermaid 블록 여러 개가 모두 그려진다', async ({ page }) => {
  await openMermaidNote(page, `${FLOW}\n\n사이 문단\n\n\`\`\`mermaid\nsequenceDiagram\n  가->>나: 안녕\n\`\`\``)
  await expect(diagram(page)).toHaveCount(2)
  await expect(diagram(page).first()).toBeVisible()
  await expect(diagram(page).nth(1)).toBeVisible()
})

test('AC-2 문법이 틀린 mermaid 블록은 노트를 깨지 않고, 기본(다이어그램만)에서는 오류 안내를 보이고 원문은 숨긴다', async ({ page }) => {
  await openMermaidNote(page, '앞 문단\n\n```mermaid\ngraph TD\n  A[ --> \n```\n\n뒤 문단')
  const body = page.locator('[data-note-body]')
  await expect(body.getByText('Mermaid 문법 오류로 다이어그램을 표시할 수 없어요.')).toBeVisible() // MEG-167
  await expect(body.locator('pre')).toHaveCount(0)
  await expect(diagram(page)).toHaveCount(0)
  await expect(body.getByText('뒤 문단')).toBeVisible()
  // mermaid가 오류를 그리며 문서에 남기는 요소가 없다
  await expect(page.getByText('Syntax error in text')).toHaveCount(0)
})

test('AC-3 mermaid 라벨에 넣은 HTML·스크립트는 실행되지 않는다', async ({ page }) => {
  const injected = '```mermaid\ngraph TD\n  A["<img src=x onerror=window.__pwned=1>"] --> B["<script>window.__pwned=2</script>"]\n  click A call window.__pwned()\n```'
  await openMermaidNote(page, injected)
  const body = page.locator('[data-note-body]')
  // 그림으로 그려지거나 오류 안내로 바뀌거나 어느 쪽이든, 이 둘 중 하나는 보여야 한다
  await expect(diagram(page).or(body.getByText('Mermaid 문법 오류로 다이어그램을 표시할 수 없어요.'))).toBeVisible()
  await page.waitForTimeout(500)
  expect(await page.evaluate(() => (window as unknown as { __pwned?: unknown }).__pwned)).toBeUndefined()
  expect(await page.evaluate(() => document.querySelectorAll('img[src="x"]').length)).toBe(0)
})

test('AC-4 mermaid가 아닌 코드 블록과 사전 용어 형광펜, 본문은 그대로 보인다', async ({ page }) => {
  await openMermaidNote(page, `\`\`\`js\nconst a = 1\n\`\`\`\n\n${FLOW}\n\n\`\`\`\n언어 없는 코드\n\`\`\``)
  const body = page.locator('[data-note-body]')
  await expect(diagram(page)).toBeVisible()
  await expect(body.locator('pre')).toHaveCount(2) // js와 언어 없는 코드 블록은 그대로다
  await expect(body.locator('pre').first()).toContainText('const a = 1')
  await expect(body.locator('pre').nth(1)).toContainText('언어 없는 코드')
})

test('mermaid가 없는 노트를 열 때는 mermaid 코드를 내려받지 않는다(지연 로드)', async ({ page }) => {
  const requested: string[] = []
  // 우리 소스 파일(MermaidBlock.tsx 등)이 아니라 라이브러리 요청만 본다
  page.on('request', (request) => { if (/\/node_modules\/\.vite\/deps\/(mermaid|chunk-)/i.test(request.url()) && /mermaid/i.test(request.url())) requested.push(request.url()) })
  await openMermaidNote(page, '그냥 문단\n\n```js\nconst a = 1\n```')
  await expect(page.locator('[data-note-body] pre')).toContainText('const a = 1')
  await page.waitForTimeout(500)
  expect(requested).toEqual([])
})

const diagramSource = async (page: Page) => decodeURIComponent((await diagram(page).getAttribute('src')) ?? '').toLowerCase()

test('다이어그램 색은 디자인 토큰을 따르고 그림자를 쓰지 않는다', async ({ page }) => {
  await openMermaidNote(page, FLOW)
  await expect(diagram(page)).toBeVisible()
  const svg = await diagramSource(page)
  expect(svg).toContain('#16202f') // --ink
  expect(svg).toContain('#76818f') // --line-strong
  expect(svg).not.toContain('lineargradient')
  expect(svg).not.toContain('<foreignobject') // 글자는 SVG 글자로 그린다(그림 안에서 HTML 글꼴에 기대지 않는다)
})

test('좁은 화면에서 넓은 다이어그램은 글자를 읽을 수 있는 크기를 지키고 가로로 스크롤한다', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const steps = Array.from({ length: 7 }, (_, index) => `S${index}[${index + 1}번째 단계]`).join(' --> ')
  await openMermaidNote(page, `\`\`\`mermaid\ngraph LR\n  ${steps}\n\`\`\``)
  await expect(diagram(page)).toBeVisible()
  const size = await diagram(page).evaluate((img: HTMLImageElement) => {
    const box = img.parentElement!
    return { shown: img.getBoundingClientRect().width, natural: img.naturalWidth, scrolls: box.scrollWidth > box.clientWidth }
  })
  expect(size.natural).toBeGreaterThan(390) // 이 그림은 화면보다 넓다
  expect(Math.round(size.shown)).toBe(size.natural) // 줄이지 않고 원래 크기로 보인다
  expect(size.scrolls).toBe(true) // 대신 가로로 스크롤한다
})

test('좁은 화면에서도 작은 다이어그램은 늘어나지 않고 원래 크기다', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await openMermaidNote(page, FLOW)
  await expect(diagram(page)).toBeVisible()
  const size = await diagram(page).evaluate((img: HTMLImageElement) => ({ shown: img.getBoundingClientRect().width, natural: img.naturalWidth }))
  expect(Math.round(size.shown)).toBe(size.natural)
})

test('디자인 규칙: 어떤 종류의 다이어그램에도 그림자·neo 모양이 적용되지 않는다', async ({ page }) => {
  await openMermaidNote(page, `${FLOW}\n\n\`\`\`mermaid\nsequenceDiagram\n  가->>나: 안녕\n\`\`\`\n\n\`\`\`mermaid\nclassDiagram\n  A <|-- B\n\`\`\``)
  await expect(diagram(page)).toHaveCount(3)
  await expect(diagram(page).nth(2)).toBeVisible()
  // 문서 속 <style>에는 쓰이지 않는 neo 전용 규칙이 글자로 남아 있으므로, 글자 검색이 아니라 실제 요소의 속성을 본다
  const found = await page.evaluate(() => [...document.querySelectorAll('[data-note-body] img')].map((img) => {
    const text = decodeURIComponent((img as HTMLImageElement).src.replace(/^data:image\/svg\+xml;charset=utf-8,/, ''))
    const doc = new DOMParser().parseFromString(text, 'image/svg+xml')
    return { neo: doc.querySelectorAll('[data-look="neo"]').length, filtered: doc.querySelectorAll('[filter]').length }
  }))
  expect(found).toEqual([{ neo: 0, filtered: 0 }, { neo: 0, filtered: 0 }, { neo: 0, filtered: 0 }])
})

test('data-theme="dark" 안에서는 어두운 토큰 색으로 그린다', async ({ page }) => {
  // 이 앱에서 어두운 토큰은 data-theme 속성이 있을 때만 적용된다(자동 다크 모드 없음).
  await page.addInitScript(() => {
    const timer = setInterval(() => {
      if (document.documentElement) {
        document.documentElement.setAttribute('data-theme', 'dark')
        clearInterval(timer)
      }
    }, 0)
  })
  await openMermaidNote(page, FLOW)
  await expect(diagram(page)).toBeVisible()
  const svg = await diagramSource(page)
  expect(svg).toContain('#eef1f5') // 어두운 --ink
  expect(svg).not.toContain('#16202f')
})

// 독립 검토 반영: 약한 시험 보강(지연 로드의 양성 대조, 그려진 그림의 내용 검사), 작성자의 설정 지시문 차단, 더 많은 다이어그램 종류.
const decodedSvgs = (page: Page) => page.evaluate(() => [...document.querySelectorAll('[data-note-body] img')].map((img) => {
  const text = decodeURIComponent((img as HTMLImageElement).src.replace(/^data:image\/svg\+xml;charset=utf-8,/, ''))
  const doc = new DOMParser().parseFromString(text, 'image/svg+xml')
  const handlers = [...doc.querySelectorAll('*')].flatMap((element) => [...element.attributes].filter((attribute) => /^on/i.test(attribute.name)).map((attribute) => attribute.name))
  const scriptLinks = [...doc.querySelectorAll('*')].flatMap((element) => [...element.attributes].filter((attribute) => /href$/i.test(attribute.name) && /^\s*javascript:/i.test(attribute.value)).map((attribute) => attribute.value))
  return { scripts: doc.querySelectorAll('script').length, images: doc.querySelectorAll('img').length, handlers, scriptLinks, neo: doc.querySelectorAll('[data-look="neo"]').length, filtered: doc.querySelectorAll('[filter]').length }
}))

test('AC-3 그려진 그림 안에 스크립트·이미지 태그·이벤트 처리기·javascript: 링크가 없다(라벨은 글자로만 남는다)', async ({ page }) => {
  await openMermaidNote(page, '```mermaid\ngraph TD\n  A["<img src=x onerror=window.__pwned=1>"] --> B["<b>굵게</b> <script>window.__pwned=2</script>"]\n```')
  await expect(diagram(page)).toBeVisible() // 이 입력은 그림으로 그려져야 한다(코드로 돌아가면 이 시험이 알려 준다)
  expect(await decodedSvgs(page)).toEqual([{ scripts: 0, images: 0, handlers: [], scriptLinks: [], neo: 0, filtered: 0 }])
})

test('지연 로드 시험이 실제로 요청을 잡는다(mermaid가 있는 노트에서는 라이브러리 요청이 생긴다)', async ({ page }) => {
  const requested: string[] = []
  page.on('request', (request) => { if (/\/node_modules\/\.vite\/deps\/(mermaid|chunk-)/i.test(request.url()) && /mermaid/i.test(request.url())) requested.push(request.url()) })
  await openMermaidNote(page, FLOW)
  await expect(diagram(page)).toBeVisible()
  expect(requested.length).toBeGreaterThan(0)
})

test('노트 작성자는 설정 지시문과 머리말로 모양·테마를 바꿀 수 없다(디자인 토큰 고정)', async ({ page }) => {
  const directive = '```mermaid\n%%{init: {"look": "neo", "theme": "dark", "themeVariables": {"primaryColor": "#ff0000"}}}%%\ngraph TD\n  A[시작] --> B[끝]\n```'
  const frontmatter = '```mermaid\n---\nconfig:\n  look: neo\n  theme: forest\n---\ngraph TD\n  A[시작] --> B[끝]\n```'
  await openMermaidNote(page, `${directive}\n\n${frontmatter}`)
  await expect(diagram(page)).toHaveCount(2)
  await expect(diagram(page).nth(1)).toBeVisible()
  expect(await decodedSvgs(page)).toEqual([
    { scripts: 0, images: 0, handlers: [], scriptLinks: [], neo: 0, filtered: 0 },
    { scripts: 0, images: 0, handlers: [], scriptLinks: [], neo: 0, filtered: 0 },
  ])
  for (const index of [0, 1]) {
    const svg = decodeURIComponent((await diagram(page).nth(index).getAttribute('src')) ?? '').toLowerCase()
    expect(svg).toContain('#16202f') // 디자인 토큰의 --ink
    expect(svg).not.toContain('#ff0000')
  }
})

test('디자인 규칙: 상태·관계·여정·파이 같은 다른 종류에서도 그림자·neo 모양이 없다', async ({ page }) => {
  await openMermaidNote(page, [
    '```mermaid\nstateDiagram-v2\n  [*] --> 대기\n  대기 --> 완료\n```',
    '```mermaid\nerDiagram\n  USER ||--o{ NOTE : writes\n```',
    '```mermaid\njourney\n  title 하루\n  section 아침\n    일어나기: 3: 나\n```',
    '```mermaid\npie title 비율\n  "가" : 60\n  "나" : 40\n```',
  ].join('\n\n'))
  await expect(diagram(page)).toHaveCount(4)
  await expect(diagram(page).nth(3)).toBeVisible()
  const found = await decodedSvgs(page)
  expect(found.map((item) => ({ neo: item.neo, filtered: item.filtered }))).toEqual(Array.from({ length: 4 }, () => ({ neo: 0, filtered: 0 })))
})

// PR #98 Codex 리뷰 P2 반영: 일반 스타일 문법(classDef·class·style·linkStyle·:::)으로 디자인 토큰 색을 우회하지 못하게 하고,
// 그려진 그림의 접근 가능한 이름에 원문 내용을 남긴다.
test('디자인 토큰: classDef·class·style·linkStyle·:::로 지정한 색은 그림에 적용되지 않고 그림은 그대로 그려진다', async ({ page }) => {
  const styled = [
    '```mermaid\ngraph TD\n  A[시작] --> B[끝]\n  classDef custom fill:#ff0000,color:#00ff00,stroke:#0000ff;\n  class A custom;\n```',
    '```mermaid\ngraph TD\n  A[시작]:::custom --> B[끝]\n  classDef custom fill:#ff0001,color:#00ff01,stroke:#0000fe;\n```',
    '```mermaid\ngraph TD\n  A[시작] --> B[끝]\n  style A fill:#ff0002,stroke:#00ff02,color:#0000fd\n  linkStyle 0 stroke:#ff0003,stroke-width:4px\n```',
    '```mermaid\nstateDiagram-v2\n  [*] --> 대기\n  대기 --> 완료\n  classDef warn fill:#ff0004,color:#00ff04\n  class 대기 warn\n```',
  ].join('\n\n')
  await openMermaidNote(page, styled)
  await expect(diagram(page)).toHaveCount(4) // 스타일 줄만 지우고 그림은 그린다(코드로 돌아가지 않는다)
  await expect(diagram(page).nth(3)).toBeVisible()
  for (let index = 0; index < 4; index += 1) {
    const svg = decodeURIComponent((await diagram(page).nth(index).getAttribute('src')) ?? '').toLowerCase()
    for (const color of ['#ff0000', '#00ff00', '#0000ff', '#ff0001', '#00ff01', '#0000fe', '#ff0002', '#00ff02', '#0000fd', '#ff0003', '#ff0004', '#00ff04']) expect(svg, `${index}번째 그림에 ${color}`).not.toContain(color)
  }
})

test('스타일 줄을 지워도 클래스 다이어그램의 class 선언은 그대로 그려진다(과하게 지우지 않는다)', async ({ page }) => {
  await openMermaidNote(page, '```mermaid\nclassDiagram\n  class Animal {\n    +String name\n  }\n  class Dog\n  Animal <|-- Dog\n```')
  await expect(diagram(page)).toBeVisible()
  const svg = decodeURIComponent((await diagram(page).getAttribute('src')) ?? '')
  expect(svg).toContain('Animal')
  expect(svg).toContain('Dog')
})

test('디자인 토큰: 시퀀스 다이어그램의 rect·box 색 지정도 적용되지 않고 그림은 그대로 그려진다', async ({ page }) => {
  await openMermaidNote(page, '```mermaid\nsequenceDiagram\n  box rgb(255, 0, 7) 서버쪽\n    participant 서버\n  end\n  participant 사용자\n  rect rgb(0, 255, 8)\n    사용자->>서버: 요청\n  end\n  rect rgba(1, 2, 255, 0.5)\n    서버-->>사용자: 응답\n  end\n```')
  await expect(diagram(page)).toBeVisible()
  const svg = decodeURIComponent((await diagram(page).getAttribute('src')) ?? '').toLowerCase()
  for (const color of ['rgb(255, 0, 7)', 'rgb(0, 255, 8)', 'rgba(1, 2, 255', 'rgb(255,0,7)', 'rgb(0,255,8)']) expect(svg).not.toContain(color)
  expect(svg).toContain('서버쪽') // 이름은 남고 색만 사라진다
})

// PR #98 Codex 재리뷰 반영: 세미콜론으로 이어 쓴 스타일, 긴 원문의 접근 가능한 설명(잘리지 않음), Mermaid 접근성 문법(accTitle·accDescr).
test('디자인 토큰: 세미콜론으로 이어 쓴 style·classDef·class도 지워지고 그림은 그대로 그려진다', async ({ page }) => {
  await openMermaidNote(page, [
    '```mermaid\ngraph TD; A[Start] --> B[End]; style A fill:#ff0000;\n```',
    '```mermaid\ngraph TD; A[시작] --> B[끝]; classDef warn fill:#ff0010,color:#00ff10; class A warn; linkStyle 0 stroke:#0000ee;\n```',
    '```mermaid\ngraph TD\n  A[시작]:::warn --> B[끝]; classDef warn fill:#ff0011\n```',
  ].join('\n\n'))
  await expect(diagram(page)).toHaveCount(3)
  await expect(diagram(page).nth(2)).toBeVisible()
  for (let index = 0; index < 3; index += 1) {
    const svg = decodeURIComponent((await diagram(page).nth(index).getAttribute('src')) ?? '').toLowerCase()
    for (const color of ['#ff0000', '#ff0010', '#00ff10', '#0000ee', '#ff0011']) expect(svg, `${index}번째 그림에 ${color}`).not.toContain(color)
  }
})

test('세미콜론 처리는 따옴표·괄호 안의 라벨을 훼손하지 않는다', async ({ page }) => {
  // 따옴표 없는 라벨의 ;는 Mermaid에서도 문장 끝이라 따옴표로 감싼 라벨만 시험한다
  await openMermaidNote(page, '```mermaid\ngraph TD\n  A["앞; 뒤"] --> B["문장; style X fill 같은 글"]; C["괄호; 안"] --> A\n```')
  await expect(diagram(page)).toBeVisible()
  // mermaid가 라벨을 단어별 tspan으로 나눠 그리므로 SVG 원문이 아니라 그림에 보이는 글자(textContent)로 확인한다
  const shown = await diagram(page).evaluate((img: HTMLImageElement) => {
    const text = decodeURIComponent(img.src.replace(/^data:image\/svg\+xml;charset=utf-8,/, ''))
    // <style>의 글자는 빼고 <text>의 글자만 모으며, 줄바꿈에 따른 공백 차이를 없애려고 공백을 모두 지운다
    return [...new DOMParser().parseFromString(text, 'image/svg+xml').querySelectorAll('text')].map((element) => element.textContent ?? '').join('').replace(/\s+/g, '')
  })
  expect(shown).toContain('앞;뒤')
  expect(shown).toContain('문장;styleXfill같은글')
  expect(shown).toContain('괄호;안')
})

test('접근성: 그림의 접근 가능한 이름은 짧고, 전체 원문은 접근 가능한 설명으로 전달된다', async ({ page }) => {
  await openMermaidNote(page, FLOW)
  await expect(diagram(page)).toBeVisible()
  await expect(diagram(page)).toHaveAccessibleName('mermaid 다이어그램')
  await expect(diagram(page)).toHaveAccessibleDescription(/원문: graph TD; A\[시작\] --> B\[끝\]/)
  // 원문은 눈에 보이지 않는다(코드로 보이지 않는다)
  await expect(page.locator('[data-note-body]').getByText('graph TD')).toBeHidden()
})

test('접근성: 긴 원문도 잘리지 않아 마지막 노드와 관계까지 접근 가능한 설명에 남는다', async ({ page }) => {
  const lines = Array.from({ length: 81 }, (_, index) => `N${index}[노드${index}] --> N${index + 1}[노드${index + 1}]`).join('\n  ')
  await openMermaidNote(page, `\`\`\`mermaid\ngraph TD\n  ${lines}\n\`\`\``)
  await expect(diagram(page)).toBeVisible()
  const description = await diagram(page).evaluate((img: HTMLImageElement) => document.getElementById(img.getAttribute('aria-describedby') ?? '')?.textContent ?? '')
  expect(description.length).toBeGreaterThan(1000) // 예전의 1,000자 제한을 넘는다
  expect(description).toContain('N0[노드0] --> N1[노드1]')
  expect(description).toContain('N80[노드80] --> N81[노드81]') // 마지막 관계
  expect(description.endsWith('…')).toBe(false)
  await expect(diagram(page)).toHaveAccessibleDescription(/N80\[노드80\] --> N81\[노드81\]/)
})

test('접근성: Mermaid의 accTitle·accDescr를 접근 가능한 이름·설명에 반영한다', async ({ page }) => {
  await openMermaidNote(page, '```mermaid\ngraph TD\n  accTitle: 요청 흐름\n  accDescr: 브라우저가 서버에 요청하고 응답을 받는다\n  A[브라우저] --> B[서버]\n```')
  await expect(diagram(page)).toBeVisible()
  await expect(diagram(page)).toHaveAccessibleName('mermaid 다이어그램: 요청 흐름')
  await expect(diagram(page)).toHaveAccessibleDescription(/브라우저가 서버에 요청하고 응답을 받는다.*원문: /)
})

// PR #98 Codex 3차 리뷰 반영: 따옴표 안의 글(여러 줄 포함)은 스타일 처리에서 건드리지 않고, 이름으로 지정한 색도 지운다.
const shownText = (page: Page, index = 0) => diagram(page).nth(index).evaluate((img: HTMLImageElement) => {
  const text = decodeURIComponent(img.src.replace(/^data:image\/svg\+xml;charset=utf-8,/, ''))
  return [...new DOMParser().parseFromString(text, 'image/svg+xml').querySelectorAll('text')].map((element) => element.textContent ?? '').join('').replace(/\s+/g, '')
})

test('따옴표 안의 :::는 라벨 글자로 남고 그림이 그대로 그려진다', async ({ page }) => {
  await openMermaidNote(page, '```mermaid\ngraph TD\n A["Address :::example"] --> B[End]\n```')
  await expect(diagram(page)).toBeVisible() // 닫는 따옴표가 지워져 문법 오류로 코드가 되면 이 시험이 알려 준다
  expect(await shownText(page)).toContain('Address:::example')
})

test('여러 줄 따옴표 라벨 속 style·classDef·class로 시작하는 줄도 라벨 내용으로 남는다', async ({ page }) => {
  await openMermaidNote(page, '```mermaid\ngraph TD\n A["first line\nstyle guide\nclassDef notes\nclass these items\nlast line"] --> B[End]\n```')
  await expect(diagram(page)).toBeVisible()
  const shown = await shownText(page)
  for (const piece of ['firstline', 'styleguide', 'classDefnotes', 'classtheseitems', 'lastline']) expect(shown).toContain(piece)
})

test('디자인 토큰: 시퀀스 box에 이름으로 지정한 색은 지우고 그룹 이름은 남긴다', async ({ page }) => {
  await openMermaidNote(page, '```mermaid\nsequenceDiagram\nbox Aqua Server\n participant A\nend\nA->>A: hello\n```')
  await expect(diagram(page)).toBeVisible()
  const svg = decodeURIComponent((await diagram(page).getAttribute('src')) ?? '').toLowerCase()
  expect(svg).not.toContain('aqua')
  expect(await shownText(page)).toContain('Server')
})

test('box의 첫 글자가 색 이름이 아니면 그룹 이름을 그대로 둔다', async ({ page }) => {
  await openMermaidNote(page, '```mermaid\nsequenceDiagram\nbox Backend Team\n participant A\nend\nA->>A: hello\n```')
  await expect(diagram(page)).toBeVisible()
  expect(await shownText(page)).toContain('BackendTeam')
})

// ---- MEG-144 PC 사이드 패널(1024px 이상). 용어가 둘인 긴 노트와 합성 HTTP 응답으로 실제 fetch 경로를 시험한다. ----
// 실제 백엔드의 E06·E08·E09와 실제 Windows 브라우저(Edge·Chrome) 대조(AC-6)는 확인하지 못한다.
const PC_VIEWPORT = { width: 1280, height: 800 }
const FILLER = Array.from({ length: 40 }, (_, index) => `긴 본문의 ${index + 1}번째 문단입니다. 스크롤해도 헤더와 패널의 위치가 유지되는지 보려고 길게 이어 씁니다.`).join('\n\n')
const TWO_TERMS_BODY = `앞 ExampleTerm 중간 SecondTerm 뒤\n\n${FILLER}`
const twoTermsNote = {
  id: 11, revision: 1, title: '두 용어 노트', studied_on: null, subjects: [], sources: [], images: {},
  body_markdown: TWO_TERMS_BODY,
  glossary_terms: [{ term_id: 7, key: 'exampleterm', label: 'ExampleTerm' }, { term_id: 8, key: 'secondterm', label: 'SecondTerm' }],
  glossary_spans: [
    { term_id: 7, start: TWO_TERMS_BODY.indexOf('ExampleTerm'), end: TWO_TERMS_BODY.indexOf('ExampleTerm') + 'ExampleTerm'.length },
    { term_id: 8, start: TWO_TERMS_BODY.indexOf('SecondTerm'), end: TWO_TERMS_BODY.indexOf('SecondTerm') + 'SecondTerm'.length },
  ],
}

async function setupPcTerms(page: Page, options: { favoriteStatus?: number } = {}) {
  const calls = { glossary7: 0, glossary8: 0, favorites: 0, views: 0 }
  await page.route('**/api/me', (route) => route.fulfill({ json: { authenticated: true, role: 'member', display_name: '합성 사용자' } }))
  await page.route('**/api/notes/11', (route) => route.fulfill({ json: twoTermsNote }))
  await page.route('**/api/notes', (route) => route.fulfill({ json: { subjects: [], notes: [] } }))
  await page.route('**/api/glossary/7', (route) => {
    calls.glossary7 += 1
    return route.fulfill({ json: { ...glossary(), is_favorite: false } })
  })
  await page.route('**/api/glossary/8', (route) => {
    calls.glossary8 += 1
    return route.fulfill({ json: { term: { id: 8, key: 'secondterm', label: 'SecondTerm' }, body_markdown: '둘째 용어의 합성 설명입니다.', images: [], is_favorite: false } })
  })
  await page.route('**/api/term-views', (route) => {
    calls.views += 1
    return route.fulfill({ json: { recorded: true } })
  })
  await page.route('**/api/favorites/7', (route) => {
    calls.favorites += 1
    if (options.favoriteStatus && options.favoriteStatus !== 200) return route.fulfill(serverError(options.favoriteStatus))
    return route.fulfill({ json: { term_id: 7, is_favorite: true } })
  })
  return calls
}

const firstTerm = (page: Page) => page.getByRole('link', { name: 'ExampleTerm' })
const secondTerm = (page: Page) => page.getByRole('link', { name: 'SecondTerm' })
const firstPanel = (page: Page) => page.getByRole('dialog', { name: 'ExampleTerm' })
const secondPanel = (page: Page) => page.getByRole('dialog', { name: 'SecondTerm' })

test.describe('PC 폭 패널(실제 fetch 경로)', () => {
  test.use({ viewport: PC_VIEWPORT })

  test('AC-3 열린 패널에서 다른 용어를 누르면 내용만 바뀌고 포커스는 누른 링크에 남으며, 닫으면 마지막 링크로 돌아간다', async ({ page }) => {
    const calls = await setupPcTerms(page)
    await page.goto('/notes/11')
    await firstTerm(page).click()
    await expect(firstPanel(page)).toBeVisible()
    await expect(firstPanel(page).getByRole('heading', { name: 'ExampleTerm' })).toBeFocused() // 처음 열 때만 제목으로
    await secondTerm(page).click()
    await expect(secondPanel(page)).toBeVisible()
    await expect(page.getByRole('dialog')).toHaveCount(1) // 패널은 하나이고 내용만 바뀐다
    await expect(secondPanel(page).getByText('둘째 용어의 합성 설명입니다.')).toBeVisible()
    await expect(secondTerm(page)).toBeFocused() // 제목으로 다시 옮기지 않는다
    await expect(secondTerm(page)).toHaveAttribute('aria-expanded', 'true')
    await expect(firstTerm(page)).toHaveAttribute('aria-expanded', 'false')
    expect(calls.glossary8).toBeGreaterThan(0) // 둘째 용어의 설명을 받았다(개발 모드의 StrictMode가 효과를 두 번 실행하므로 횟수는 단정하지 않는다)
    await page.keyboard.press('Escape')
    await expect(secondPanel(page)).toBeHidden()
    await expect(secondTerm(page)).toBeFocused() // 마지막으로 누른 링크
    await expect(secondTerm(page)).toHaveAttribute('aria-expanded', 'false')
  })

  test('AC-4 패널 안 즐겨찾기 성공은 눌림과 안내로 보인다', async ({ page }) => {
    await setupPcTerms(page)
    await page.goto('/notes/11')
    await firstTerm(page).click()
    await firstPanel(page).getByRole('button', { name: '즐겨찾기', exact: true }).click()
    await expect(firstPanel(page).getByRole('button', { name: '즐겨찾기함' })).toBeVisible()
    await expect(firstPanel(page).getByRole('status').filter({ hasText: '즐겨찾기에 저장했어요' })).toHaveCount(1)
  })

  test('AC-4 즐겨찾기 저장이 실패하면 패널 안에 오류 안내가 보이고 눌림 상태는 그대로다', async ({ page }) => {
    await setupPcTerms(page, { favoriteStatus: 500 })
    await page.goto('/notes/11')
    await firstTerm(page).click()
    await firstPanel(page).getByRole('button', { name: '즐겨찾기', exact: true }).click()
    await expect(firstPanel(page).getByRole('alert')).toContainText('즐겨찾기를 저장하지 못했어요')
    await expect(firstPanel(page).getByRole('button', { name: '즐겨찾기', exact: true })).toBeVisible()
    await expect(firstPanel(page)).toBeVisible()
  })

  test('AC-7 스크롤해도 헤더는 위에 남고 패널은 헤더 아래에 붙으며, 패널이 열린 채 본문이 스크롤된다', async ({ page }) => {
    await setupPcTerms(page)
    await page.goto('/notes/11')
    await firstTerm(page).click()
    await expect(firstPanel(page)).toBeVisible()
    await page.evaluate(() => window.scrollTo(0, 900))
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(300) // 본문 스크롤이 잠겨 있지 않다
    const header = await page.getByRole('banner').boundingBox()
    const sheet = await firstPanel(page).boundingBox()
    expect(Math.round(header?.y ?? -1)).toBe(0) // 헤더는 화면 위에 그대로
    expect(Math.round(sheet?.y ?? -1)).toBe(Math.round((header?.y ?? 0) + (header?.height ?? 0))) // 패널은 헤더 바로 아래에 붙어 빈 띠가 없다
    expect(Math.round((sheet?.y ?? 0) + (sheet?.height ?? 0))).toBe(PC_VIEWPORT.height)
    await expect(page.getByRole('banner').getByRole('link', { name: '목록' })).toBeVisible()
  })

  test('기록: 패널이 열린 채 창 폭을 1024px 아래로 줄이면 같은 용어가 바텀시트로 바뀌어 열려 있고, 다시 넓히면 패널로 돌아온다', async ({ page }) => {
    await setupPcTerms(page)
    await page.goto('/notes/11')
    await firstTerm(page).click()
    await expect(firstPanel(page)).toBeVisible()
    expect(await firstPanel(page).evaluate((element) => element.matches(':modal'))).toBe(false)
    const isModal = () => firstPanel(page).evaluate((element) => element.matches(':modal'))
    await page.setViewportSize({ width: 800, height: 800 })
    await expect(firstPanel(page)).toBeVisible() // 열림 상태는 유지된다(내용은 새로 그려진다)
    await expect.poll(isModal).toBe(true) // 창 크기 변화를 React가 반영할 때까지 기다린다
    await page.setViewportSize(PC_VIEWPORT)
    await expect(firstPanel(page)).toBeVisible()
    await expect.poll(isModal).toBe(false)
  })

  test('기록: 1024px에서도 본문이 패널에 가려지지 않는다(공간이 모자라 본문 열이 줄어든다)', async ({ page }) => {
    await setupPcTerms(page)
    await page.setViewportSize({ width: 1024, height: 800 })
    await page.goto('/notes/11')
    await firstTerm(page).click()
    await expect(firstPanel(page)).toBeVisible()
    const sheet = await firstPanel(page).boundingBox()
    // 사이드바가 0.2초 동안 접히며 본문이 옮겨 간다(MEG-398)
    await expect.poll(async () => { const rect = await page.locator('article').boundingBox(); return (rect?.x ?? 0) + (rect?.width ?? 0) }).toBeLessThanOrEqual(sheet?.x ?? 0)
    const article = await page.locator('article').boundingBox()
    expect(Math.round(article?.width ?? 0)).toBeLessThan(640)
    expect(Math.round(article?.width ?? 0)).toBeGreaterThan(300)
  })
})

// 독립 검토 반영: 창 폭이 1024px 경계를 넘어도 열린 패널의 내용을 다시 부르지 않는다(AI 설명은 호출 한도·비용이 걸려 있다).
test.describe('PC 폭 패널: 창 폭 전환 중 요청', () => {
  test.use({ viewport: PC_VIEWPORT })

  test('열린 용어 패널은 창 폭이 경계를 넘어도 E06·E07을 다시 부르지 않고 내용이 그대로다', async ({ page }) => {
    const calls = await setupPcTerms(page)
    await page.goto('/notes/11')
    await firstTerm(page).click()
    await expect(firstPanel(page).getByText('합성 설명 문장입니다.')).toBeVisible()
    await expect.poll(() => calls.views).toBeGreaterThan(0)
    const before = { glossary: calls.glossary7, views: calls.views }
    const isModal = () => firstPanel(page).evaluate((element) => element.matches(':modal'))
    await page.setViewportSize({ width: 800, height: 800 })
    await expect.poll(isModal).toBe(true)
    await expect(firstPanel(page).getByText('합성 설명 문장입니다.')).toBeVisible()
    await page.setViewportSize(PC_VIEWPORT)
    await expect.poll(isModal).toBe(false)
    await expect(firstPanel(page).getByText('합성 설명 문장입니다.')).toBeVisible()
    await page.waitForTimeout(300)
    expect({ glossary: calls.glossary7, views: calls.views }).toEqual(before) // 요청이 늘지 않았다
  })

  test('열린 AI 설명 패널은 창 폭이 경계를 넘어도 E09를 다시 부르지 않는다', async ({ page }) => {
    const { calls } = await setupAi(page, { member: true })
    await page.goto('/notes/31')
    await askAi(page)
    const sheet = page.getByRole('dialog', { name: 'UnknownWord' })
    await expect(sheet.getByText('합성 AI 설명입니다.')).toBeVisible()
    const before = calls.length
    expect(before).toBeGreaterThan(0)
    const isModal = () => sheet.evaluate((element) => element.matches(':modal'))
    await page.setViewportSize({ width: 800, height: 800 })
    await expect.poll(isModal).toBe(true)
    await expect(sheet.getByText('합성 AI 설명입니다.')).toBeVisible()
    await page.setViewportSize(PC_VIEWPORT)
    await expect.poll(isModal).toBe(false)
    await expect(sheet.getByText('합성 AI 설명입니다.')).toBeVisible()
    await page.waitForTimeout(300)
    expect(calls).toHaveLength(before) // E09 요청이 늘지 않았다
  })
})

// ---- MEG-166 계정 전환 뒤 이전 즐겨찾기(E08) 응답이 현재 화면에 반영되지 않게 한다. 실제 로그아웃·로그인 흐름과 합성 HTTP 응답으로 시험한다. ----
// MEG-76 로컬 검증 S7: 회원 A의 E08 응답을 보류한 채 로그아웃하거나 B로 전환하면, 늦게 도착한 A의 응답이 현재 시트의 버튼을 덮어썼다.
// 합성 응답 시험이며 실제 백엔드 결과는 로컬 검증에서 따로 확인한다.

type FavoriteUser = 'a' | 'b'

async function setupFavoriteSwitch(page: Page, respondFirst: (held: Promise<void>) => Promise<{ status: number; json: object }>) {
  const held = gate()
  const state = {
    loggedIn: true,
    user: 'a' as FavoriteUser,
    saved: { a: false, b: false } as Record<FavoriteUser, boolean>,
    bodies: [] as { favorited: boolean }[],
    release: held.release,
  }
  await page.route('**/api/me', (route) => route.fulfill({ json: state.loggedIn ? { authenticated: true, role: 'member', display_name: '같은이름' } : { authenticated: false } }))
  await page.route('**/api/notes', (route) => route.fulfill({ json: { subjects: [], notes: [] } }))
  await page.route('**/api/notes/11', (route) => route.fulfill({ json: termNote }))
  await page.route('**/api/term-views', (route) => route.fulfill({ json: { recorded: state.loggedIn } }))
  await page.route('**/api/glossary/7', (route) => route.fulfill({ json: state.loggedIn ? { ...glossary(), is_favorite: state.saved[state.user] } : glossary() }))
  await page.route('**/api/auth/logout', (route) => {
    state.loggedIn = false
    return route.fulfill({ status: 204 })
  })
  await page.route('**/api/auth/login', (route) => {
    const email = (route.request().postDataJSON() as { email: string }).email
    state.user = email.startsWith('a') ? 'a' : 'b'
    state.loggedIn = true
    return route.fulfill({ json: { user: { role: 'member', display_name: '같은이름' } } })
  })
  await page.route('**/api/favorites/7', async (route) => {
    const body = route.request().postDataJSON() as { favorited: boolean }
    state.bodies.push(body)
    if (state.bodies.length === 1) return route.fulfill(await respondFirst(held.promise)) // 첫 요청(A)만 보류한다
    state.saved[state.user] = body.favorited
    return route.fulfill({ json: { term_id: 7, is_favorite: body.favorited } })
  })
  return state
}

// A가 즐겨찾기를 눌러 E08이 진행 중일 때 시트를 닫고 로그아웃한다. email이 있으면 그 계정으로 다시 로그인해 같은 노트로 돌아온다.
async function leaveAccountA(page: Page, email?: string) {
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: /^내 계정/ }).click()
  await page.getByRole('menuitem', { name: '로그아웃' }).click()
  await expect(page).toHaveURL(/\/$/)
  if (email) {
    await goInAppQuiz(page, '/login')
    await page.getByLabel('이메일').fill(email)
    await page.getByLabel('비밀번호').fill('example-password')
    await page.getByRole('button', { name: '로그인' }).click()
    await expect(page).toHaveURL(/\/$/)
  }
  await goInAppQuiz(page, '/notes/11')
  await page.locator('[data-note-body]').waitFor()
}

async function startPendingFavoriteAsA(page: Page, state: Awaited<ReturnType<typeof setupFavoriteSwitch>>) {
  await page.goto('/notes/11')
  await termLink(page).click()
  await expect(termSheet(page).getByText('합성 설명 문장입니다.')).toBeVisible()
  await favoriteOff(page).click()
  await expect.poll(() => state.bodies.length).toBe(1) // A의 E08이 서버에 도착했고 응답만 보류 중이다
}

const aSucceeds = (held: Promise<void>) => held.then(() => ({ status: 200, json: { term_id: 7, is_favorite: true } }))
const aFailsLoginRequired = (held: Promise<void>) => held.then(() => ({ status: 401, json: loginRequiredFailure().body }))

test('MEG-166 AC-1 A의 E08 성공 응답을 보류하고 로그아웃해 방문자로 같은 용어를 열어도, 늦은 응답이 버튼을 켜거나 안내를 띄우지 않는다', async ({ page }) => {
  const state = await setupFavoriteSwitch(page, aSucceeds)
  await startPendingFavoriteAsA(page, state)
  await leaveAccountA(page)
  await termLink(page).click()
  await expect(termSheet(page).getByText('합성 설명 문장입니다.')).toBeVisible()
  await expect(favoriteOff(page)).toHaveAttribute('aria-pressed', 'false')
  state.release() // 늦게 도착한 A의 성공
  await page.waitForTimeout(400)
  await expect(favoriteOff(page)).toHaveAttribute('aria-pressed', 'false')
  await expect(favoriteOn(page)).toHaveCount(0)
  await expect(page.getByText('즐겨찾기에 저장했어요')).toHaveCount(0)
  await expect(loginPromptSheet(page)).toHaveCount(0)
})

test('MEG-166 AC-2 A의 응답을 보류하고 B로 전환하면 B의 상태가 유지되고, B의 다음 클릭은 B의 현재 상태에 맞는 요청을 보낸다', async ({ page }) => {
  const state = await setupFavoriteSwitch(page, aSucceeds)
  await startPendingFavoriteAsA(page, state)
  await leaveAccountA(page, 'b@example.test')
  await termLink(page).click()
  await expect(termSheet(page).getByText('합성 설명 문장입니다.')).toBeVisible()
  await expect(favoriteOff(page)).toHaveAttribute('aria-pressed', 'false')
  expect(await favoriteOff(page).getAttribute('aria-disabled')).not.toBe('true') // A의 진행 중 요청 때문에 막히지 않는다
  state.release()
  await page.waitForTimeout(400)
  await expect(favoriteOff(page)).toHaveAttribute('aria-pressed', 'false') // B의 E06 상태 그대로
  await expect(favoriteOn(page)).toHaveCount(0)
  await favoriteOff(page).click() // B의 현재 상태(꺼짐)에 맞는 요청: 켜기
  await expect(favoriteOn(page)).toBeVisible()
  expect(state.bodies).toEqual([{ favorited: true }, { favorited: true }])
  expect(state.saved.b).toBe(true)
})

test('MEG-166 AC-3 세션 전환 전 시작한 실패 응답(401 login_required)은 현재 화면에 로그인 안내·오류를 띄우거나 요청 상태를 막지 않는다', async ({ page }) => {
  const state = await setupFavoriteSwitch(page, aFailsLoginRequired)
  await startPendingFavoriteAsA(page, state)
  await leaveAccountA(page)
  await termLink(page).click()
  await expect(termSheet(page).getByText('합성 설명 문장입니다.')).toBeVisible()
  expect(await favoriteOff(page).getAttribute('aria-disabled')).not.toBe('true') // 응답이 도착하기 전에도 A의 진행 중 요청으로 막히지 않는다
  state.release() // 늦게 도착한 A의 401
  await page.waitForTimeout(400)
  await expect(loginPromptSheet(page)).toHaveCount(0)
  await expect(termSheet(page)).toBeVisible() // 용어 시트가 닫히지 않는다
  await expect(termSheet(page).getByRole('alert')).toHaveCount(0)
  expect(await favoriteOff(page).getAttribute('aria-disabled')).not.toBe('true')
})

test('MEG-166 같은 계정이라도 로그아웃 후 다시 로그인하면 이전 요청을 이어받지 않고 E06의 값으로 맞춘다', async ({ page }) => {
  const state = await setupFavoriteSwitch(page, aSucceeds)
  await startPendingFavoriteAsA(page, state)
  await leaveAccountA(page, 'a@example.test')
  await termLink(page).click()
  await expect(termSheet(page).getByText('합성 설명 문장입니다.')).toBeVisible()
  await expect(favoriteOff(page)).toHaveAttribute('aria-pressed', 'false') // E06은 저장 전 상태(꺼짐)다
  expect(await favoriteOff(page).getAttribute('aria-disabled')).not.toBe('true')
  state.release()
  await page.waitForTimeout(400)
  await expect(favoriteOff(page)).toHaveAttribute('aria-pressed', 'false') // 이전 세션의 응답으로 바뀌지 않는다
})

// ---- MEG-167 노트의 Mermaid 블록에 코드·다이어그램 보기 모드를 추가한다. 실제 노트 화면과 합성 HTTP 응답으로 시험한다(STG 검증은 별도). ----
// 기준: 라디오 그룹(다이어그램만·코드만·둘 다), 기본 다이어그램만, 블록별·저장 없음, 오류 상태에서도 선택 유지.
const BROKEN = '```mermaid\ngraph TD\n  A[ --> \n```'
const SYNTAX_ERROR = 'Mermaid 문법 오류로 다이어그램을 표시할 수 없어요.'
const modeRadio = (scope: Page | Locator, name: string) => scope.getByRole('radio', { name })
const noteBody = (page: Page) => page.locator('[data-note-body]')

test('MEG-167 기본은 다이어그램만이고 라디오 그룹이 세 보기 방식을 보여 준다', async ({ page }) => {
  await openMermaidNote(page, `앞 문단\n\n${FLOW}`)
  const group = page.getByRole('radiogroup', { name: 'Mermaid 보기 방식' })
  await expect(group.getByRole('radio')).toHaveCount(3)
  await expect(modeRadio(group, '다이어그램만')).toHaveAttribute('aria-checked', 'true')
  await expect(modeRadio(group, '코드만')).toHaveAttribute('aria-checked', 'false')
  await expect(modeRadio(group, '둘 다')).toHaveAttribute('aria-checked', 'false')
  await expect(diagram(page)).toBeVisible()
  await expect(noteBody(page).locator('pre')).toHaveCount(0)
})

test('MEG-167 정상 블록: 세 방식에서 그림과 원문이 방식대로 보이고, 둘 다는 원문이 위·그림이 아래다(MEG-323)', async ({ page }) => {
  await openMermaidNote(page, FLOW)
  const body = noteBody(page)
  await modeRadio(page, '코드만').click()
  await expect(modeRadio(page, '코드만')).toHaveAttribute('aria-checked', 'true')
  await expect(body.locator('pre')).toContainText('graph TD')
  await expect(diagram(page)).toHaveCount(0)
  await modeRadio(page, '둘 다').click()
  await expect(diagram(page)).toBeVisible()
  await expect(body.locator('pre')).toContainText('A[시작] --> B[끝]')
  const image = await diagram(page).boundingBox()
  const code = await body.locator('pre').boundingBox()
  expect(code!.y).toBeLessThan(image!.y)
  await modeRadio(page, '다이어그램만').click()
  await expect(diagram(page)).toBeVisible()
  await expect(body.locator('pre')).toHaveCount(0)
})

test('MEG-167 문법 오류 블록: 다이어그램만 → 코드만 → 둘 다 → 다이어그램만 순서로 안내와 원문이 방식대로 보이고 숨는다', async ({ page }) => {
  await openMermaidNote(page, `앞 문단\n\n${BROKEN}\n\n뒤 문단`)
  const body = noteBody(page)
  const notice = body.getByText(SYNTAX_ERROR)
  const code = body.locator('pre')
  // 다이어그램만(기본): 안내 O, 원문 숨김. 선택 그룹은 오류 상태에서도 남아 있다.
  await expect(notice).toBeVisible()
  await expect(code).toHaveCount(0)
  await expect(modeRadio(page, '코드만')).toBeVisible()
  // 코드만: 원문 O, 안내 없음
  await modeRadio(page, '코드만').click()
  await expect(code).toContainText('graph TD')
  await expect(notice).toHaveCount(0)
  // 둘 다: 안내 O, 원문 O (원문이 위, MEG-323)
  await modeRadio(page, '둘 다').click()
  await expect(notice).toBeVisible()
  await expect(code).toContainText('graph TD')
  const noticeBox = await notice.boundingBox()
  const codeBox = await code.boundingBox()
  expect(codeBox!.y).toBeLessThan(noticeBox!.y)
  // 다시 다이어그램만: 안내 O, 원문 숨김
  await modeRadio(page, '다이어그램만').click()
  await expect(notice).toBeVisible()
  await expect(code).toHaveCount(0)
  await expect(body.getByText('뒤 문단')).toBeVisible()
})

test('MEG-167 오류 안내는 상태 영역으로 알리고, 원문 코드의 용어 위치 조각(data-src)은 그대로다', async ({ page }) => {
  await openMermaidNote(page, BROKEN)
  await expect(noteBody(page).getByRole('status').filter({ hasText: SYNTAX_ERROR })).toBeVisible()
  await modeRadio(page, '코드만').click()
  // 코드 블록은 기존 조각(원문 위치 속성)을 그대로 재사용한다
  expect(await noteBody(page).locator('pre [data-src]').count()).toBeGreaterThan(0)
})

for (const [name, body] of [['정상', FLOW], ['문법 오류', BROKEN]] as const) {
  test(`MEG-167 키보드 (${name} 블록): Tab은 선택된 항목 하나만 들어가고 방향키로 고르며 포커스가 그룹에 남는다`, async ({ page }) => {
    await openMermaidNote(page, body)
    const diagramOnly = modeRadio(page, '다이어그램만')
    const codeOnly = modeRadio(page, '코드만')
    const both = modeRadio(page, '둘 다')
    // roving tabindex: 선택된 항목만 Tab 순서에 있다
    await expect(diagramOnly).toHaveAttribute('tabindex', '0')
    await expect(codeOnly).toHaveAttribute('tabindex', '-1')
    await expect(both).toHaveAttribute('tabindex', '-1')
    await diagramOnly.focus()
    await page.keyboard.press('ArrowRight')
    await expect(codeOnly).toBeFocused()
    await expect(codeOnly).toHaveAttribute('aria-checked', 'true')
    await expect(codeOnly).toHaveAttribute('tabindex', '0')
    await page.keyboard.press('ArrowDown')
    await expect(both).toBeFocused()
    await expect(both).toHaveAttribute('aria-checked', 'true')
    await page.keyboard.press('ArrowRight') // 끝에서 처음으로 돌아간다
    await expect(diagramOnly).toBeFocused()
    await page.keyboard.press('ArrowLeft') // 처음에서 끝으로
    await expect(both).toBeFocused()
    await page.keyboard.press('Home')
    await expect(diagramOnly).toBeFocused()
    await page.keyboard.press('End')
    await expect(both).toBeFocused()
    await page.keyboard.press('ArrowUp')
    await expect(codeOnly).toBeFocused()
    // 전환 뒤에도 포커스가 그룹에 남고, Tab은 그룹의 다른 항목으로 들어가지 않는다
    await page.keyboard.press('Tab')
    await expect(diagramOnly).not.toBeFocused()
    await expect(both).not.toBeFocused()
  })
}

// ---- MEG-323 노션식 머리줄: 상자 하나에 언어 이름과 작은 보기 방식 탭, 누르는 영역은 44px를 지킨다. ----
const mermaidBlock = (page: Page) => noteBody(page).locator('[data-mermaid-block]')
const MERMAID_JS = /\/node_modules\/\.vite\/deps\/mermaid\.js/

// 탭의 보이는 상자 위·아래 7.5px 지점(누름 영역 경계는 8px)을 실제로 눌러 그 탭이 골라지는지 본다.
async function expectTapArea(page: Page, scope: Page | Locator, name: string) {
  for (const side of ['above', 'below'] as const) {
    await modeRadio(scope, name === '코드만' ? '둘 다' : '코드만').click() // 누를 탭이 골라지지 않은 상태에서 시작한다
    const box = (await modeRadio(scope, name).boundingBox())!
    await page.mouse.click(box.x + box.width / 2, side === 'above' ? box.y - 7.5 : box.y + box.height + 7.5)
    await expect(modeRadio(scope, name)).toHaveAttribute('aria-checked', 'true')
  }
}

// 탭 글자가 몇 줄로 그려졌는지 센다(누름 영역용 ::before는 글자가 아니라 세지 않는다).
const textLines = (el: Element) => { const range = document.createRange(); range.selectNodeContents(el); return new Set(Array.from(range.getClientRects(), (rect) => Math.round(rect.top))).size }

// 상자 안(위·아래 경계 사이)에 있는지 본다.
async function expectInside(outer: Locator, inner: Locator) {
  const o = (await outer.boundingBox())!
  const i = (await inner.boundingBox())!
  expect(i.y).toBeGreaterThan(o.y)
  expect(i.y + i.height).toBeLessThanOrEqual(o.y + o.height)
}

for (const width of [320, 375, 1280]) {
  test(`MEG-323 머리줄과 탭 크기 (${width}px): 탭은 28px로 보이고 누르는 영역은 44px이며, 원문과 그림은 같은 상자 안에 있다`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 })
    await openMermaidNote(page, FLOW)
    const block = mermaidBlock(page)
    const group = block.getByRole('radiogroup', { name: 'Mermaid 보기 방식' })
    await expect(block.getByText('Mermaid', { exact: true })).toBeVisible()
    for (const name of ['다이어그램만', '코드만', '둘 다']) {
      const tab = modeRadio(group, name)
      expect((await tab.boundingBox())!.height).toBeCloseTo(28, 0)
      // 좁은 폭에서도 탭 글자가 줄바꿈되어 탭 밖으로 넘치지 않는다
      expect(await tab.evaluate(textLines)).toBe(1)
      await expectTapArea(page, group, name)
    }
    await modeRadio(group, '둘 다').click()
    await expect(diagram(page)).toBeVisible()
    await expectInside(block, block.locator('pre'))
    await expectInside(block, diagram(page))
    // 원문 코드는 상자 안에서 따로 테두리를 두지 않는다
    await expect(block.locator('pre')).toHaveCSS('border-top-width', '0px')
  })
}

test('MEG-323 좁은 본문(90px)에서도 탭 글자가 줄바꿈되지 않는다', async ({ page }) => {
  // 용어 시트·편집기 미리보기처럼 좁은 곳에 노트 본문이 놓인 경우. 본문의 overflow-wrap: anywhere가 탭 글자를 쪼개지 않아야 한다.
  await openMermaidNote(page, FLOW)
  await noteBody(page).evaluate((el) => { (el as HTMLElement).style.width = '90px' })
  for (const name of ['다이어그램만', '코드만', '둘 다']) {
    const tab = modeRadio(mermaidBlock(page), name)
    expect(await tab.evaluate(textLines)).toBe(1)
  }
})

test('MEG-323 문법 오류 안내는 같은 상자 안 내용 칸에 보인다', async ({ page }) => {
  await openMermaidNote(page, BROKEN)
  const block = mermaidBlock(page)
  const notice = block.getByRole('status').filter({ hasText: SYNTAX_ERROR })
  await expect(notice).toBeVisible()
  await expectInside(block, notice)
})

test('MEG-323 불러오기 실패 안내와 다시 시도 버튼은 같은 상자 안 내용 칸에 보인다', async ({ page }) => {
  await page.route(MERMAID_JS, (route) => route.abort())
  await openMermaidNote(page, FLOW)
  const block = mermaidBlock(page)
  const notice = block.getByRole('status').filter({ hasText: '다이어그램을 불러오지 못했어요.' })
  await expect(notice).toBeVisible()
  await expectInside(block, notice)
  await expectInside(block, block.getByRole('button', { name: '다시 시도' }))
})

test('MEG-323 그리는 중 안내도 같은 상자 안에 보인다', async ({ page }) => {
  let release: () => void = () => {}
  const held = new Promise<void>((resolve) => { release = resolve })
  await page.route(MERMAID_JS, async (route) => { await held; await route.continue() })
  await openMermaidNote(page, FLOW)
  const block = mermaidBlock(page)
  const notice = block.getByRole('status').filter({ hasText: '다이어그램을 그리는 중이에요' })
  await expect(notice).toBeVisible()
  await expectInside(block, notice)
  release()
  await expect(diagram(page)).toBeVisible()
})

test('MEG-167 한 블록의 선택은 다른 블록에 영향을 주지 않는다', async ({ page }) => {
  await openMermaidNote(page, `${FLOW}\n\n사이 문단\n\n\`\`\`mermaid\nsequenceDiagram\n  가->>나: 안녕\n\`\`\``)
  const groups = page.getByRole('radiogroup', { name: 'Mermaid 보기 방식' })
  await expect(groups).toHaveCount(2)
  await modeRadio(groups.first(), '둘 다').click()
  await expect(modeRadio(groups.first(), '둘 다')).toHaveAttribute('aria-checked', 'true')
  await expect(modeRadio(groups.nth(1), '다이어그램만')).toHaveAttribute('aria-checked', 'true')
  await expect(noteBody(page).locator('pre')).toHaveCount(1)
  await expect(diagram(page)).toHaveCount(2)
})

test('MEG-167 노트를 옮기면 다른 노트의 같은 위치 블록에 이전 선택이 남지 않고, 새로고침하면 기본값이다', async ({ page }) => {
  await page.route('**/api/me', (route) => route.fulfill({ json: { authenticated: false } }))
  await page.route('**/api/notes', (route) => route.fulfill({ json: { subjects: [], notes: [] } }))
  await page.route(/\/api\/notes\/3[12]$/, (route) => {
    const id = Number(route.request().url().split('/').pop())
    return route.fulfill({ json: { ...aiNote(FLOW, 5), id } })
  })
  await page.goto('/notes/31')
  await noteBody(page).waitFor()
  await modeRadio(page, '코드만').click()
  await expect(noteBody(page).locator('pre')).toBeVisible()
  await goInAppQuiz(page, '/notes/32') // 같은 위치에 같은 모양의 블록이 있는 다른 노트
  await expect(modeRadio(page, '다이어그램만')).toHaveAttribute('aria-checked', 'true')
  await expect(diagram(page)).toBeVisible()
  await expect(noteBody(page).locator('pre')).toHaveCount(0)
  await goInAppQuiz(page, '/notes/31') // 돌아와도 이전 선택을 기억하지 않는다
  await expect(modeRadio(page, '다이어그램만')).toHaveAttribute('aria-checked', 'true')
  await modeRadio(page, '둘 다').click()
  await page.reload()
  await noteBody(page).waitFor()
  await expect(modeRadio(page, '다이어그램만')).toHaveAttribute('aria-checked', 'true')
})

test('MEG-167 코드만에서는 그림을 그리지 않고, 다이어그램만으로 바꿀 때 이미 그린 그림은 다시 불러오지 않는다', async ({ page }) => {
  const requested: string[] = []
  page.on('request', (request) => { if (/\/node_modules\/\.vite\/deps\/(mermaid|chunk-)/i.test(request.url()) && /mermaid/i.test(request.url())) requested.push(request.url()) })
  await openMermaidNote(page, FLOW)
  await expect(diagram(page)).toBeVisible()
  const afterFirstDraw = requested.length
  await modeRadio(page, '코드만').click()
  await expect(diagram(page)).toHaveCount(0)
  await modeRadio(page, '다이어그램만').click()
  await expect(diagram(page)).toBeVisible()
  expect(requested.length).toBe(afterFirstDraw)
})

test('MEG-167 선택 상태는 색으로 구분되고 터치 목표가 44px 이상이며 키보드 포커스 링이 보인다', async ({ page }) => {
  await openMermaidNote(page, FLOW)
  const selected = modeRadio(page, '다이어그램만')
  const other = modeRadio(page, '코드만')
  expect(await selected.evaluate((el) => getComputedStyle(el).backgroundColor)).not.toBe(await other.evaluate((el) => getComputedStyle(el).backgroundColor))
  // MEG-323: 탭은 28px로 보이고, 누르는 영역은 보이지 않게 위아래로 넓혀 44px다(위아래 7.5px 지점을 실제로 누른다).
  await expectTapArea(page, page, '다이어그램만')
  await selected.focus()
  await page.keyboard.press('ArrowRight')
  expect(await other.evaluate((el) => getComputedStyle(el).outlineStyle)).not.toBe('none')
})

// ---- MEG-167 리뷰 반영(Dustin 2026-11-04): 불러오기 실패와 문법 오류 구분·재시도, 진행 중 렌더링 재사용, 실제 Tab 진입 ----
const LOAD_FAILED = '다이어그램을 불러오지 못했어요. 잠시 뒤 다시 시도해 주세요.'
const MERMAID_MODULE = /\/node_modules\/\.vite\/deps\/mermaid\.js/

test('MEG-167 모듈을 불러오지 못한 정상 블록은 문법 오류가 아니라 불러오기 실패로 안내하고, 복구 뒤 다시 시도 버튼으로 그린다', async ({ page }) => {
  await page.route(MERMAID_MODULE, (route) => route.abort())
  await openMermaidNote(page, FLOW)
  const body = noteBody(page)
  await expect(body.getByText(LOAD_FAILED)).toBeVisible()
  await expect(body.getByText(SYNTAX_ERROR)).toHaveCount(0) // 정상 코드를 문법 오류라고 하지 않는다
  await expect(diagram(page)).toHaveCount(0)
  await expect(modeRadio(page, '코드만')).toBeVisible() // 선택 그룹은 실패 상태에서도 남는다
  await page.unroute(MERMAID_MODULE)
  await body.getByRole('button', { name: '다시 시도' }).click()
  await expect(diagram(page)).toBeVisible()
  await expect(body.getByText(LOAD_FAILED)).toHaveCount(0)
})

test('MEG-167 불러오기에 실패한 뒤 다른 방식으로 바꿨다가 다이어그램만으로 돌아오면 다시 그린다', async ({ page }) => {
  await page.route(MERMAID_MODULE, (route) => route.abort())
  await openMermaidNote(page, FLOW)
  await expect(noteBody(page).getByText(LOAD_FAILED)).toBeVisible()
  await page.unroute(MERMAID_MODULE)
  await modeRadio(page, '코드만').click()
  await expect(noteBody(page).locator('pre')).toContainText('graph TD')
  await modeRadio(page, '다이어그램만').click()
  await expect(diagram(page)).toBeVisible()
})

test('MEG-167 문법 오류는 모듈이 막혀 있지 않을 때만 문법 오류 안내이고, 다시 방식을 골라도 같은 결과다(불필요한 재시도 없음)', async ({ page }) => {
  await openMermaidNote(page, BROKEN)
  await expect(noteBody(page).getByText(SYNTAX_ERROR)).toBeVisible()
  await expect(noteBody(page).getByRole('button', { name: '다시 시도' })).toHaveCount(0)
  await modeRadio(page, '코드만').click()
  await modeRadio(page, '다이어그램만').click()
  await expect(noteBody(page).getByText(SYNTAX_ERROR)).toBeVisible()
  await expect(noteBody(page).getByRole('button', { name: '다시 시도' })).toHaveCount(0)
})

test('MEG-167 그리는 중에 다이어그램만 → 코드만 → 둘 다로 바꿔도 같은 원문은 한 번만 그린다', async ({ page }) => {
  // 모듈 불러오기를 늦춰 그리는 중인 상태를 만든다
  await page.route(MERMAID_MODULE, async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 1500))
    await route.continue()
  })
  await openMermaidNote(page, FLOW)
  await expect(noteBody(page).getByText('다이어그램을 그리는 중이에요')).toBeVisible()
  await modeRadio(page, '코드만').click()
  await modeRadio(page, '둘 다').click()
  await expect(diagram(page)).toBeVisible({ timeout: 15000 })
  // mermaid가 그림마다 붙이는 번호(mermaid-diagram-N)로 렌더 횟수를 센다. 한 번만 그렸다면 이 그림이 첫 번째다.
  const src = await diagram(page).getAttribute('src')
  expect(decodeURIComponent(src!)).toContain('mermaid-diagram-1')
  expect(decodeURIComponent(src!)).not.toContain('mermaid-diagram-2')
  await expect(noteBody(page).locator('pre')).toContainText('graph TD')
})

const TAB_BODY = (block: string) => `[앞 링크](https://example.test/before)\n\n${block}\n\n[뒤 링크](https://example.test/after)`

for (const [name, block] of [['정상', FLOW], ['문법 오류', BROKEN]] as const) {
  test(`MEG-167 실제 Tab (${name} 블록): 그룹 앞 요소에서 Tab으로 선택된 항목에 들어가고, 나갔다 Shift+Tab으로 돌아오면 바꾼 선택 항목으로 복귀한다`, async ({ page }) => {
    await openMermaidNote(page, TAB_BODY(block))
    const body = noteBody(page)
    // 문법 오류 블록은 안내가 보인 뒤에 검사한다
    if (block === BROKEN) await expect(body.getByText(SYNTAX_ERROR)).toBeVisible()
    else await expect(diagram(page)).toBeVisible()
    const before = body.getByRole('link', { name: '앞 링크' })
    const after = body.getByRole('link', { name: '뒤 링크' })
    await before.focus()
    await page.keyboard.press('Tab')
    await expect(modeRadio(page, '다이어그램만')).toBeFocused() // 선택된 항목으로 들어간다
    await page.keyboard.press('ArrowRight') // 코드만 선택
    await expect(modeRadio(page, '코드만')).toBeFocused()
    await page.keyboard.press('Tab') // 그룹을 나간다. 코드가 보이면 그 안의 포커스 가능한 요소는 없으므로 뒤 링크로 간다.
    await expect(after).toBeFocused()
    await page.keyboard.press('Shift+Tab')
    await expect(modeRadio(page, '코드만')).toBeFocused() // 바꾼 선택 항목으로 돌아온다
    await page.keyboard.press('Shift+Tab')
    await expect(before).toBeFocused()
  })
}
