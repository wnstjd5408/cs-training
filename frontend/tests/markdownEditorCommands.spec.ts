import { expect, test } from '@playwright/test'
import { getNote } from '../src/operator/notes/notesApi.ts'
import type { OperatorFetch } from '../src/operator/notes/notesApi.ts'
import { COMMANDS, SLASH_COMMANDS, applySlash, continueList, filterCommands, indentLines, runCommand, slashQuery, taskShortcut, toEdit, toggleTask, unformatLine } from '../src/operator/editor/textCommands.ts'
import type { TextState } from '../src/operator/editor/textCommands.ts'

// MEG-225 운영자 편집기의 화면 계약. 브라우저 없이 Node에서 순수 함수만 시험한다.
test('계약: getNote는 E15의 images를 그대로 넘긴다(미리보기 이미지, spec FR-5)', async () => {
  const images = { blk1: { url: 'https://example.test/a.png', alt: '그림', expires_at: '2026-11-27T00:00:00Z' } }
  const fetcher = (async () => ({ id: 21, revision: 3, title: '합성', studied_on: '2026-11-01', subjects: [], body_markdown: '![그림](note-image:blk1)', images })) as OperatorFetch
  const note = await getNote(fetcher, 21)
  expect(note.images).toEqual(images)
})

test('계약: images가 없는 응답이면 빈 맵이다', async () => {
  const fetcher = (async () => ({ id: 22, revision: 1, title: '합성', studied_on: null, subjects: [], body_markdown: '본문' })) as OperatorFetch
  const note = await getNote(fetcher, 22)
  expect(note.images).toEqual({})
})


// 원문 안의 [ 와 ] 사이를 선택으로, | 하나를 커서로 본다. 시험 문자열을 읽기 쉽게 하려는 표기다.
function at(marked: string): TextState {
  const caret = marked.indexOf('|')
  if (caret !== -1 && !marked.includes('[')) return { value: marked.replace('|', ''), start: caret, end: caret }
  const start = marked.indexOf('[')
  const end = marked.indexOf(']') - 1
  return { value: marked.replace('[', '').replace(']', ''), start, end }
}
const sel = (s: TextState) => s.value.slice(s.start, s.end)

test('MEG-316 서식 버튼은 13개(할 일 추가), `/` 메뉴는 15개이고 이름이 캔버스 승인본과 같다', () => {
  expect(COMMANDS.map((c) => c.label)).toEqual(['제목 1', '제목 2', '제목 3', '굵게', '기울임', '인라인 코드', '코드 블록', '목록', '번호 목록', '할 일', '인용', '링크', '표'])
  expect(SLASH_COMMANDS.map((c) => c.label)).toEqual(['제목 1', '제목 2', '제목 3', '할 일 목록', '글머리 목록', '번호 목록', '인용', '코드 블록', '표', '구분선', '굵게', '기울임', '인라인 코드', '취소선', '링크'])
})

test('AC-1.1·AC-1.2 굵게는 감싸고, 다시 누르면 푼다', () => {
  const once = runCommand('bold', at('x [abc] y'))
  expect(once.value).toBe('x **abc** y')
  expect(sel(once)).toBe('abc')
  const twice = runCommand('bold', once)
  expect(twice.value).toBe('x abc y')
  expect(sel(twice)).toBe('abc')
})

test('AC-1.3 선택이 없으면 기호 한 쌍을 넣고 커서를 가운데에 둔다', () => {
  const next = runCommand('bold', at('|'))
  expect(next.value).toBe('****')
  expect([next.start, next.end]).toEqual([2, 2])
})

test('AC-1.12 기울임·인라인 코드도 감싸고 푼다. 기울임은 굵게 기호를 지우지 않는다', () => {
  expect(runCommand('italic', at('[abc]')).value).toBe('*abc*')
  expect(runCommand('italic', runCommand('italic', at('[abc]'))).value).toBe('abc')
  expect(runCommand('code', at('[abc]')).value).toBe('`abc`')
  expect(runCommand('code', runCommand('code', at('[abc]'))).value).toBe('abc')
  expect(runCommand('italic', at('**[abc]**')).value).toBe('***abc***')
})

test('AC-1.4 제목은 줄 앞 기호를 넣거나 바꾼다', () => {
  expect(runCommand('h2', at('내용|')).value).toBe('## 내용')
  expect(runCommand('h2', at('# 내용|')).value).toBe('## 내용')
  expect(runCommand('h1', at('a\n### 내|용\nb')).value).toBe('a\n# 내용\nb')
})

test('AC-1.5·AC-1.6·AC-1.7 줄 명령은 선택한 모든 줄에 적용하고, 모두 있으면 뺀다', () => {
  expect(runCommand('bullet', at('[a\nb\nc]')).value).toBe('- a\n- b\n- c')
  expect(runCommand('bullet', at('[- a\n- b\n- c]')).value).toBe('a\nb\nc')
  expect(runCommand('ordered', at('[a\nb\nc]')).value).toBe('1. a\n2. b\n3. c')
  expect(runCommand('quote', at('[a\nb]')).value).toBe('> a\n> b')
  expect(runCommand('quote', at('[> a\n> b]')).value).toBe('a\nb')
  expect(runCommand('bullet', at('[  a]')).value).toBe('  - a')
})

test('AC-1.8 코드 블록은 선택을 감싸고 커서를 여는 줄 백틱 뒤에 둔다', () => {
  const next = runCommand('codeBlock', at('[x = 1]'))
  expect(next.value).toBe('```\nx = 1\n```')
  expect([next.start, next.end]).toEqual([3, 3])
  expect(runCommand('codeBlock', at('앞 문단\n[x]\n뒤 문단')).value).toBe('앞 문단\n\n```\nx\n```\n\n뒤 문단')
})

test('AC-1.9·AC-1.10 링크', () => {
  const withText = runCommand('link', at('[문서]'))
  expect(withText.value).toBe('[문서](주소)')
  expect(sel(withText)).toBe('주소')
  const empty = runCommand('link', at('|'))
  expect(empty.value).toBe('[링크 글자](주소)')
  expect(sel(empty)).toBe('링크 글자')
})

test('AC-1.11 표는 현재 줄 다음에 빈 줄을 두고 넣는다', () => {
  const next = runCommand('table', at('문단 가|운데'))
  expect(next.value).toBe('문단 가운데\n\n| 열 1 | 열 2 |\n| --- | --- |\n|  |  |')
  expect(runCommand('table', at('|')).value).toBe('| 열 1 | 열 2 |\n| --- | --- |\n|  |  |')
  expect(runCommand('table', at('a\n|\nb')).value).toBe('a\n\n| 열 1 | 열 2 |\n| --- | --- |\n|  |  |\n\nb')
})

test('AC-3.1~AC-3.4 목록 이어쓰기', () => {
  const bullet = continueList(at('- 사과|'))!
  expect(bullet.value).toBe('- 사과\n- ')
  expect(bullet.start).toBe(bullet.value.length)
  expect(continueList(at('3. 사과|'))!.value).toBe('3. 사과\n4. ')
  expect(continueList(at('  - 사과|'))!.value).toBe('  - 사과\n  - ')
  expect(continueList(at('* 사과|'))!.value).toBe('* 사과\n* ')
  const end = continueList(at('- 사과\n- |'))!
  expect(end.value).toBe('- 사과\n')
  expect(end.start).toBe('- 사과\n'.length)
  expect(continueList(at('사과|'))).toBeNull()
  expect(continueList(at('- 사|과'))).toBeNull()
})

test('AC-3.6 코드 블록 안에서는 목록을 이어쓰지 않는다', () => {
  expect(continueList(at('```\n- x|\n```'))).toBeNull()
  expect(continueList(at('```\ncode\n```\n- x|'))!.value).toBe('```\ncode\n```\n- x\n- ')
})

test('적대적 검토 반영: 굵게 안 기울임 토글, 기호까지 선택한 경우', () => {
  const italic = runCommand('italic', at('**[abc]**'))
  expect(italic.value).toBe('***abc***')
  expect(runCommand('italic', italic).value).toBe('**abc**')
  expect(runCommand('bold', at('***[abc]***')).value).toBe('*abc*')
  expect(runCommand('bold', at('[**abc**]')).value).toBe('abc')
  expect(runCommand('italic', at('[*abc*]')).value).toBe('abc')
  expect(runCommand('italic', at('[**abc**]')).value).toBe('***abc***')
})

test('적대적 검토 반영: 울타리 종류·길이, 목록 안 울타리, 구분선', () => {
  expect(continueList(at('```\n~~~\n```\n- a|'))!.value).toBe('```\n~~~\n```\n- a\n- ')
  expect(continueList(at('- 항목\n    ```\n    - x|\n    ```'))).toBeNull()
  expect(continueList(at('````\n```\n- x|'))).toBeNull()
  expect(continueList(at('* * *|'))).toBeNull()
  expect(continueList(at('- - -|'))).toBeNull()
})

test('적대적 검토 반영: 코드 블록은 걸친 줄 전체를 감싸고 끝 줄바꿈을 넣지 않는다', () => {
  expect(runCommand('codeBlock', at('a [x] b')).value).toBe('```\na x b\n```')
  expect(runCommand('codeBlock', at('[x\n]y')).value).toBe('```\nx\n```\n\ny')
})

test('AC-4.2·AC-4.3 `/` 검색은 줄 처음에서만, 친 글자로 좁힌다', () => {
  expect(slashQuery(at('/|'))).toEqual({ from: 0, query: '' })
  expect(slashQuery(at('a\n  /표|'))).toEqual({ from: 4, query: '표' })
  expect(slashQuery(at('글자 /|'))).toBeNull()
  expect(slashQuery(at('```\n/|'))).toBeNull()
  expect(filterCommands('').length).toBe(15)
  expect(filterCommands('표').map((c) => c.id)).toEqual(['table'])
  expect(filterCommands('목록').map((c) => c.id)).toEqual(['todo', 'bullet', 'ordered'])
  expect(filterCommands('h2').map((c) => c.id)).toEqual(['h2'])
  expect(filterCommands('제목1').map((c) => c.id)).toEqual(['h1'])
  expect(filterCommands('없는이름')).toEqual([])
})

test('AC-4.5·AC-4.6 `/` 메뉴로 고르면 검색 글자를 지우고 명령을 적용한다', () => {
  const table = applySlash('table', at('abc\n/표|'), 4)
  expect(table.value).toBe('abc\n\n| 열 1 | 열 2 |\n| --- | --- |\n|  |  |')
  const heading = applySlash('h2', at('/제목 2|'), 0)
  expect(heading.value).toBe('## ')
  expect([heading.start, heading.end]).toEqual([3, 3])
})

test('toEdit는 바뀐 가운데 부분만 넣는 편집 하나로 만든다', () => {
  const before = 'x abc y'
  const edit = toEdit(before, { value: 'x **abc** y', start: 4, end: 7 })
  expect(edit).toEqual({ from: 2, to: 5, insert: '**abc**', selectStart: 4, selectEnd: 7 })
  const emoji = toEdit('😀a', { value: '😀ba', start: 3, end: 3 })
  expect(emoji.from).toBe(2)
})
test('리뷰 반영: 선택 앞뒤 공백은 기호 밖에 두고, 공백이 붙은 선택도 풀 수 있다', () => {
  // Windows에서 단어를 더블클릭하면 뒤 공백까지 고른다.
  expect(runCommand('bold', at('a [word ]here')).value).toBe('a **word** here')
  expect(runCommand('italic', at('a[ word ]b')).value).toBe('a *word* b')
  expect(runCommand('bold', at('a [**word** ]here')).value).toBe('a word here')
  expect(runCommand('code', at('[  ]')).value).toBe('`  `')
})

test('리뷰 반영: 코드 블록이 든 선택은 더 긴 울타리로 감싼다', () => {
  const next = runCommand('codeBlock', at('[설명\n```js\nx\n```\n끝]'))
  expect(next.value).toBe('````\n설명\n```js\nx\n```\n끝\n````')
  expect(next.start).toBe(4)
})

test('리뷰 반영: 줄 명령은 빈 줄을 건너뛰고, 목록 종류는 기호를 바꾼다', () => {
  expect(runCommand('bullet', at('[a\n\nb]')).value).toBe('- a\n\n- b')
  expect(runCommand('ordered', at('[a\n\nb]')).value).toBe('1. a\n\n2. b')
  expect(runCommand('bullet', at('[1. a\n2. b]')).value).toBe('- a\n- b')
  expect(runCommand('ordered', at('[- a\n- b]')).value).toBe('1. a\n2. b')
  expect(runCommand('bullet', at('[- a\n\n- b]')).value).toBe('a\n\nb')
})

test('리뷰 반영: 들여쓴 줄을 제목으로 바꾸면 앞 공백을 지운다', () => {
  expect(applySlash('h2', at('  /|'), 2).value).toBe('## ')
  expect(runCommand('h1', at('   제목|')).value).toBe('# 제목')
})

// MEG-316 라이브 미리보기 편집기에서 더한 명령. `[` 표기가 할 일 기호와 겹쳐 TextState를 직접 만든다.
const caret = (value: string, pos = value.length): TextState => ({ value, start: pos, end: pos })

test('MEG-316 할 일·취소선·구분선 명령', () => {
  expect(runCommand('todo', caret('우유')).value).toBe('- [ ] 우유')
  expect(runCommand('todo', caret('- 우유')).value).toBe('- [ ] 우유')
  expect(runCommand('todo', caret('- [ ] 우유')).value).toBe('우유')
  expect(runCommand('bullet', caret('- [ ] 우유')).value).toBe('- 우유')
  expect(runCommand('strike', { value: 'old', start: 0, end: 3 }).value).toBe('~~old~~')
  expect(runCommand('hr', caret('')).value).toBe('---\n')
})

test('MEG-316 D-074 변경: 할 일은 할 일로 잇고, 빈 할 일은 목록을 끝낸다', () => {
  expect(continueList(caret('- [ ] 우유'))!.value).toBe('- [ ] 우유\n- [ ] ')
  expect(continueList(caret('- [x] 우유'))!.value).toBe('- [x] 우유\n- [ ] ')
  expect(continueList(caret('- [ ] 우유\n- [ ] '))!.value).toBe('- [ ] 우유\n')
  expect(continueList(caret('  - '))!.value).toBe('')
})

test('MEG-316 줄 처음 Backspace는 기호를 지우고, 들여쓴 목록은 한 단계 내어쓴다', () => {
  expect(unformatLine(caret('# 제목', 2))!.value).toBe('제목')
  expect(unformatLine(caret('> 인용', 2))!.value).toBe('인용')
  expect(unformatLine(caret('- [ ] 할 일', 6))!.value).toBe('할 일')
  expect(unformatLine(caret('1. 번호', 3))!.value).toBe('번호')
  expect(unformatLine(caret('  - 하위', 4))).toEqual({ value: '- 하위', start: 2, end: 2 })
  expect(unformatLine(caret('  - [ ] 하위', 8))!.value).toBe('- [ ] 하위')
  expect(unformatLine(caret('# 제목', 3))).toBeNull()
  expect(unformatLine(caret('```\n# x', 6))).toBeNull()
})

test('MEG-316 할 일 체크, `[]` 바로 치기, 들여쓰기', () => {
  expect(toggleTask(caret('- [ ] 우유', 3))!.value).toBe('- [x] 우유')
  expect(toggleTask(caret('- [X] 우유', 3))!.value).toBe('- [ ] 우유')
  expect(toggleTask(caret('우유'))).toBeNull()
  const task = taskShortcut(caret('[]'))!
  expect(task.value).toBe('- [ ] ')
  expect(task.start).toBe(6)
  expect(taskShortcut(caret('글자 []'))).toBeNull()
  expect(indentLines(caret('- 하위', 2), 1)).toEqual({ value: '  - 하위', start: 4, end: 4 })
  expect(indentLines(caret('  - 하위', 4), -1)).toEqual({ value: '- 하위', start: 2, end: 2 })
  expect(indentLines({ value: 'a\n b', start: 0, end: 4 }, -1).value).toBe('a\nb')
})
