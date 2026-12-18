import { expect, test } from '@playwright/test'
import { fromMarkdown } from 'mdast-util-from-markdown'
import type { Nodes } from 'mdast'
import { getNote } from '../src/operator/notes/notesApi.ts'
import type { OperatorFetch } from '../src/operator/notes/notesApi.ts'
import { COMMANDS, SLASH_COMMANDS, applySlash, codeBlockCommand, continueList, fenceAround, filterCommands, indentLines, numberShortcut, runCommand, setFenceLanguage, setLineType, slashQuery, taskShortcut, toEdit, toggleTask, unformatLine } from '../src/operator/editor/textCommands.ts'
import type { TextState } from '../src/operator/editor/textCommands.ts'
import { scanLists } from '../src/operator/editor/listStructure.ts'
import type { ListItem } from '../src/operator/editor/listStructure.ts'
import { markerStyle, markerText } from '../src/operator/editor/listMarker.ts'
import { nestedNumberLabel } from '../src/operator/editor/nestedNumbers.ts'
import { EditorState } from '@codemirror/state'
import { ensureSyntaxTree } from '@codemirror/language'
import { markdown, markdownLanguage } from '@codemirror/lang-markdown'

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

test('MEG-322 서식 버튼은 10개(제목 1·2·3 뺌), `/` 메뉴는 15개이고 이름이 캔버스 승인본과 같다', () => {
  expect(COMMANDS.map((c) => c.label)).toEqual(['굵게', '기울임', '인라인 코드', '코드 블록', '목록', '번호 목록', '할 일', '인용', '링크', '표'])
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

// ---- MEG-315 코드 블록 언어(기술 검토 8절) ----

test('MEG-315 AC-4 언어를 고르면 새 코드 블록의 여는 울타리에 붙고 커서는 코드를 쓸 빈 줄에 간다', () => {
  const next = runCommand('codeBlock', at('앞 문단|'), { language: 'python' })
  expect(next.value).toBe('앞 문단\n\n```python\n\n```')
  expect(next.start).toBe(next.value.indexOf('```python\n') + '```python\n'.length)
  expect(next.end).toBe(next.start)
  // 언어 없음은 지금처럼 ``` 만 넣고, 커서는 빈 줄에 간다
  const none = runCommand('codeBlock', at('|'), { language: '' })
  expect(none.value).toBe('```\n\n```')
  expect(none.start).toBe(4)
  // 고른 줄을 감쌀 때도 언어가 붙는다
  expect(runCommand('codeBlock', at('[x = 1]'), { language: 'python' }).value).toBe('```python\nx = 1\n```')
  // 언어 인자가 없으면 지금과 같다(여는 울타리 뒤 커서)
  const plain = runCommand('codeBlock', at('|'))
  expect(plain.value).toBe('```\n\n```')
  expect(plain.start).toBe(3)
})

test('MEG-315 fenceAround는 커서가 든 울타리 블록과 언어 자리를 찾는다(여는 줄·닫는 줄 포함)', () => {
  const value = '앞\n\n```js title=x\nconst a = 1\n```\n\n뒤'
  const fence = fenceAround(value, value.indexOf('const'))
  expect(fence).not.toBeNull()
  expect(fence!.language).toBe('js')
  expect(value.slice(fence!.langFrom, fence!.langTo)).toBe('js')
  expect(value.slice(fence!.from, fence!.to)).toBe('```js title=x\nconst a = 1\n```')
  expect(fenceAround(value, value.indexOf('```js'))).toEqual(fence)
  expect(fenceAround(value, value.lastIndexOf('```') + 3)).toEqual(fence)
  expect(fenceAround(value, 0)).toBeNull()
  expect(fenceAround(value, value.length)).toBeNull()
  // 언어가 없으면 빈 자리, 물결 울타리와 더 긴 울타리, 닫히지 않은 블록
  const bare = '```\nx\n```'
  const bareFence = fenceAround(bare, 4)!
  expect(bareFence.language).toBe('')
  expect(bareFence.langFrom).toBe(3)
  expect(bareFence.langTo).toBe(3)
  const nested = '````md\n```\ninner\n```\n````'
  expect(fenceAround(nested, nested.indexOf('inner'))!.language).toBe('md')
  const tilde = '~~~ sql\nselect 1\n~~~'
  expect(fenceAround(tilde, 9)!.language).toBe('sql')
  const open = '```py\nx'
  expect(fenceAround(open, open.length)).toMatchObject({ language: 'py', to: open.length })
})

test('MEG-315 D6 커서가 코드 블록 안이면 언어 표시만 바꾸고 커서는 같은 글자에 머문다', () => {
  const state = at('```js\nconst |a = 1\n```')
  const next = codeBlockCommand(state, 'typescript')
  expect(next.value).toBe('```typescript\nconst a = 1\n```')
  expect(next.value.slice(next.start, next.start + 1)).toBe('a')
  // 언어 없는 블록에 언어를 붙이고, 언어 없음으로 지운다
  expect(codeBlockCommand(at('```\nx|\n```'), 'bash').value).toBe('```bash\nx\n```')
  expect(codeBlockCommand(at('```bash\nx|\n```'), '').value).toBe('```\nx\n```')
  // 언어 뒤의 설명(meta)은 그대로 둔다
  expect(codeBlockCommand(at('```js title=x\ny|\n```'), 'python').value).toBe('```python title=x\ny\n```')
  // setFenceLanguage 단독: 언어 자리 앞 커서는 그대로
  const before = at('|```js\nz\n```')
  expect(setFenceLanguage(before, fenceAround(before.value, 0)!, 'sql').start).toBe(0)
})

test('MEG-315 mermaid 블록 안에서는 언어를 바꾸지 않고 닫는 울타리 다음 줄에 새 블록을 넣는다', () => {
  const next = codeBlockCommand(at('```mermaid\ngraph |LR\n```\n\n끝'), 'python')
  expect(next.value).toBe('```mermaid\ngraph LR\n```\n\n```python\n\n```\n\n끝')
  expect(next.value.slice(next.start - '```python\n'.length, next.start)).toBe('```python\n')
})

test('MEG-315 리뷰 반영: 목록·인용 안 울타리를 찾고, 그 뒤 문단을 코드 블록으로 잘못 보지 않는다', () => {
  const list = '- ```py\n  x = 1\n  ```\n\nAfter para here\n'
  // 목록 블록 뒤 문단에 커서가 있으면 코드 블록이 아니다(새 블록을 넣는다)
  expect(fenceAround(list, list.indexOf('para'))).toBeNull()
  const after = codeBlockCommand(at('- ```py\n  x = 1\n  ```\n\nAfter para| here\n'), 'bash').value
  expect(after.startsWith('- ```py\n  x = 1\n  ```\n\nAfter para here\n\n```bash\n\n```')).toBe(true)
  // 목록 안 블록의 언어를 바꾼다
  const inList = fenceAround(list, list.indexOf('x = 1'))!
  expect(inList.language).toBe('py')
  expect(codeBlockCommand(at('- ```py\n  x =| 1\n  ```'), 'python').value).toBe('- ```python\n  x = 1\n  ```')
  // 인용 안 블록
  expect(codeBlockCommand(at('> ```js\n> a|\n> ```'), 'sql').value).toBe('> ```sql\n> a\n> ```')
  expect(fenceAround('> ```js\n> a\n> ```', 9)!.closed).toBe(true)
})

test('MEG-315 리뷰 반영: 언어 없음은 정보 문자열 전체를 지우고, 빈 정보 자리의 커서는 넣은 언어 뒤로 간다', () => {
  expect(codeBlockCommand(at('```js title=x\ny|\n```'), '').value).toBe('```\ny\n```')
  const next = codeBlockCommand(at('```|\nx\n```'), 'python')
  expect(next.value).toBe('```python\nx\n```')
  expect(next.start).toBe('```python'.length)
})

test('MEG-315 리뷰 반영: 닫히지 않은 mermaid 블록은 먼저 닫고 새 블록을 넣는다', () => {
  const next = codeBlockCommand(at('```mermaid\ngraph|'), '')
  expect(next.value).toBe('```mermaid\ngraph\n```\n\n```\n\n```')
  expect(fenceAround(next.value, next.value.indexOf('graph'))!.closed).toBe(true)
  expect(next.value.slice(next.start - 4, next.start)).toBe('```\n')
})

// ---- MEG-335 번호 목록의 번호와 하위 단계 ----
// 학습자 화면과 같은 해석기로 읽은 목록 모양: 「번호(또는 -) 글자」를 단계만큼 들여 적는다.
function learnerOutline(value: string): string[] {
  const out: string[] = []
  const visit = (node: Nodes, depth: number) => {
    if (node.type === 'list') {
      node.children.forEach((item, index) => {
        const first = item.children[0]
        const text = first?.type === 'paragraph' ? value.slice(first.position!.start.offset, first.position!.end.offset) : ''
        out.push(`${'  '.repeat(depth)}${node.ordered ? `${(node.start ?? 1) + index}.` : '-'} ${text}`)
        item.children.forEach((child) => visit(child, depth + 1))
      })
    } else if ('children' in node) node.children.forEach((child) => visit(child as Nodes, depth))
  }
  visit(fromMarkdown(value), 0)
  return out
}

test('MEG-335 AC-1 번호 목록 가운데에서 Enter를 누르면 뒤 번호가 이어지고, 빈 항목으로 끝내면 다시 당겨진다', () => {
  const next = continueList(at('1. a|\n2. b\n3. c'))!
  expect(next.value).toBe('1. a\n2. \n3. b\n4. c')
  expect(next.start).toBe('1. a\n2. '.length)
  const ended = continueList(next)!
  expect(ended.value).toBe('1. a\n\n2. b\n3. c')
  expect(ended.start).toBe('1. a\n'.length)
  // 시작 번호는 지키고, 하위 목록은 하위끼리만 센다
  expect(continueList(at('5. a|\n6. b'))!.value).toBe('5. a\n6. \n7. b')
  expect(continueList(at('1. a\n   1. x|\n   2. y\n2. b'))!.value).toBe('1. a\n   1. x\n   2. \n   3. y\n2. b')
})

test('MEG-335 AC-1 번호가 10이 되어 기호 폭이 늘면 하위 줄도 따라 들여 쓴다', () => {
  const doc = Array.from({ length: 9 }, (_, i) => `${i + 1}. 항목${i + 1}`).join('\n') + '\n   - 하위\n\n   이어진 글'
  const pos = doc.indexOf('항목8') + 3
  const next = continueList({ value: doc, start: pos, end: pos })!
  expect(next.value).toContain('8. 항목8\n9. \n10. 항목9\n    - 하위\n\n    이어진 글')
  expect(learnerOutline(next.value.replace('9. \n', '9. 새 항목\n')).slice(-3)).toEqual(['9. 새 항목', '10. 항목9', '  - 하위'])
})

test('MEG-335 AC-2 Tab은 앞 항목의 기호 폭만큼 들여 쓰고 1부터 세며, Shift+Tab은 원래대로 돌린다', () => {
  const nested = indentLines(at('1. a\n2. b|\n3. c'), 1)
  expect(nested.value).toBe('1. a\n   1. b\n2. c')
  expect(nested.start).toBe('1. a\n   1. b'.length)
  expect(learnerOutline(nested.value)).toEqual(['1. a', '  1. b', '2. c'])
  // 더 깊어질 수 없으면 그대로 둔다(두 번 누르면 윗줄 글자에 붙던 문제)
  expect(indentLines(nested, 1)).toEqual(nested)
  expect(indentLines(nested, -1)).toEqual(at('1. a\n2. b|\n3. c'))
  // 번호 아래 글머리, 글머리 아래 번호, 두 자리 번호
  expect(indentLines(at('1. a\n- b|'), 1).value).toBe('1. a\n   - b')
  expect(indentLines(at('- a\n1. b|'), 1).value).toBe('- a\n  1. b')
  expect(indentLines(at('10. a\n11. b|'), 1).value).toBe('10. a\n    1. b')
  // 이미 하위 목록이 있으면 그 뒤에 이어진다
  expect(indentLines(at('1. a\n   1. x\n2. b|\n3. c'), 1).value).toBe('1. a\n   1. x\n   2. b\n2. c')
  // Enter 바로 뒤 빈 항목에서도 된다
  expect(indentLines(continueList(at('1. a|'))!, 1)).toEqual(at('1. a\n   1. |'))
  // 맨 바깥 첫 항목은 코드로 읽히는 4칸까지 가지 않는다
  expect(indentLines(at('  1. a|'), 1).value).toBe('  1. a')
})

test('MEG-335 AC-2 하위 항목과 이어진 줄은 옮긴 항목을 따라가고, 여러 줄은 함께 옮긴다', () => {
  const doc = '1. a\n2. b|\n   - x\n\n   이어진 글\n3. c'
  const next = indentLines(at(doc), 1)
  expect(next.value).toBe('1. a\n   1. b\n      - x\n\n      이어진 글\n2. c')
  expect(indentLines(next, -1)).toEqual(at(doc))
  expect(indentLines(at('1. a\n[2. b\n3. c]\n4. d'), 1).value).toBe('1. a\n   1. b\n   2. c\n2. d')
  expect(indentLines(at('1. a\n   [1. b\n   2. c]\n2. d'), -1).value).toBe('1. a\n2. b\n3. c\n4. d')
  // 가운데 항목만 내어 쓰면 뒤 형제는 그 항목의 하위가 된다
  expect(indentLines(at('- p\n  1. b|\n  2. c'), -1).value).toBe('- p\n1. b\n   1. c')
})

test('MEG-335 AC-3 목록 종류를 바꿔도 하위 단계가 남고 번호는 단계마다 센다', () => {
  const bullets = '- a\n  - x\n  - y\n- b'
  const ordered = '1. a\n   1. x\n   2. y\n2. b'
  const all = (value: string): TextState => ({ value, start: 0, end: value.length })
  expect(setLineType(all(bullets), 'ordered')).toEqual(all(ordered))
  expect(setLineType(all(ordered), 'bullet')).toEqual(all(bullets))
  expect(setLineType(all(ordered), 'ordered')).toEqual(all(ordered))
  expect(runCommand('ordered', all(bullets)).value).toBe(ordered)
  // 상위 한 줄만 바꿔도 고르지 않은 하위 줄이 따라온다
  expect(setLineType(at('- a|\n  - x'), 'ordered').value).toBe('1. a\n   - x')
  expect(setLineType(at('1. a|\n   - x'), 'todo').value).toBe('- [ ] a\n  - x')
  // 앞 목록에 이어 붙으면 번호도 이어진다
  expect(setLineType(at('1. a\nb|'), 'ordered').value).toBe('1. a\n2. b')
  expect(applySlash('ordered', at('1. a\n/번호|'), 5)).toEqual(at('1. a\n2. |'))
  // 가운데 항목을 본문으로 되돌리면 남은 목록을 다시 센다
  expect(unformatLine(at('1. a\n2. |b\n3. c'))).toEqual(at('1. a\n|b\n2. c'))
})

test('MEG-335 AC-4 손대지 않은 목록과 코드 블록은 글자 그대로 둔다', () => {
  const around = '7. 옛 목록\n7. 번호가 어긋남\n\n문단\n\n```\n1. 코드\n1. 코드\n```\n\n'
  const tail = '\n\n문단\n\n3. 다른\n9. 목록'
  expect(continueList(at(`${around}1. a|\n2. b${tail}`))!.value).toBe(`${around}1. a\n2. \n3. b${tail}`)
  expect(indentLines(at(`${around}1. a\n2. b|${tail}`), 1).value).toBe(`${around}1. a\n   1. b${tail}`)
  // 글자만 다른 항목 안 코드 블록의 번호는 세지 않고 자리만 옮긴다
  expect(indentLines(at('1. a\n2. b|\n   ```\n   5. 코드\n     9. 코드\n   ```\n3. c'), 1).value)
    .toBe('1. a\n   1. b\n      ```\n      5. 코드\n        9. 코드\n      ```\n2. c')
})

test('MEG-335 리뷰 반영: 항목 안 코드의 탭은 컨테이너 들여쓰기만 바뀌고 그대로 남는다', () => {
  const doc = '1. a\n2. b|\n   ```\n   x:\n   \ty\n   ```'
  const next = indentLines(at(doc), 1)
  expect(next.value).toBe('1. a\n   1. b\n      ```\n      x:\n      \ty\n      ```')
  expect(indentLines(next, -1)).toEqual(at(doc))
  // 목록 밖 코드 줄의 Tab·Shift+Tab은 전처럼 공백 2칸만 넣고 뺀다
  expect(indentLines(at('```\n\tgcc|\n```'), 1).value).toBe('```\n  \tgcc\n```')
  expect(indentLines(at('```\n\tgcc|\n```'), -1).value).toBe('```\n\tgcc\n```')
})

test('MEG-335 리뷰 반영: 문단에 바로 이어진 목록은 1로 시작하고, 숫자로 시작하는 본문은 건드리지 않는다', () => {
  expect(indentLines(at('- a\n2. b|'), 1).value).toBe('- a\n  1. b')
  expect(indentLines(at('- a\n[2. b\n3. c]'), 1).value).toBe('- a\n  1. b\n  2. c')
  expect(unformatLine(at('1. |a\n2. b\n3. c'))!.value).toBe('a\n1. b\n2. c')
  // 2024.는 목록이 아니라 본문이다
  expect(indentLines(at('1. a\n   본문\n   2024. 출시\n2. b|'), 1).value).toBe('1. a\n   본문\n   2024. 출시\n   1. b')
  expect(continueList(at('1. a\n   본문\n   2024. 출시|'))!.value).toContain('   2024. 출시\n')
  // 문단 글자로 읽히는 번호 줄에서는 전처럼 다음 번호를 넣는다
  expect(continueList(at('안내\n2. b\n3. c|\n4. d'))!.value).toBe('안내\n2. b\n3. c\n4. \n4. d')
})

test('MEG-335 리뷰 반영: 기호 뒤를 넓게 띄운 항목도 종류 바꾸기와 내어쓰기에서 하위 단계를 지킨다', () => {
  expect(setLineType(at('1.  a|\n    - x\n2.  b'), 'bullet').value).toBe('- a\n  - x\n1.  b')
  expect(setLineType(at('-   a|\n    - x'), 'ordered').value).toBe('1. a\n   - x')
  expect(setLineType(at('1) a|'), 'ordered').value).toBe('1. a')
  expect(learnerOutline(indentLines(at('1.    a\n      - b|\n      - c'), -1).value)).toEqual(['1. a', '- b', '  - c'])
  expect(learnerOutline(indentLines(at('1. a\n      - b|\n      - c'), -1).value)).toEqual(['1. a', '- b', '  - c'])
})

test('MEG-335 리뷰 반영: 여러 줄 선택의 끝과 맨 바깥 항목을 함께 고른 내어쓰기', () => {
  // 줄바꿈까지 고르면 다음 줄은 고르지 않은 채로 남는다
  const next = indentLines(at('1. a\n[2. b\n]   - x\n3. c'), 1)
  expect(next.value).toBe('1. a\n   1. b\n      - x\n2. c')
  expect(sel(next)).toBe('1. b\n')
  // 맨 바깥 항목은 그대로, 하위 항목은 내어 쓴다
  expect(indentLines(at('[- a\n  - b\n  - c]'), -1).value).toBe('- a\n- b\n- c')
  // 움직이지 않는 항목 안의 코드와 본문은 빠져나오지 않는다
  const still = '1. a\n   ```\n   c\n   ```\n\n   본문\n2. b'
  expect(indentLines({ value: still, start: 0, end: still.length }, -1).value).toBe(still)
})

test('MEG-335 리뷰 반영: 이어진 글이 있거나 첫 항목을 지워도 번호가 1로 돌아가지 않는다', () => {
  expect(continueList(at('1. a|\n이어진 글\n2. b\n3. c'))!.value).toBe('1. a\n2. \n이어진 글\n3. b\n4. c')
  expect(continueList(at('5. |\n6. b\n7. c'))!.value).toBe('\n5. b\n6. c')
  // HTML 주석 안의 번호는 세지 않는다
  expect(continueList(at('<!--\n1. a\n1. b\n-->\n1. c|'))!.value).toBe('<!--\n1. a\n1. b\n-->\n1. c\n2. ')
  expect(continueList(at('<!-- 메모 -->\n\n1. c|\n2. d'))!.value).toBe('<!-- 메모 -->\n\n1. c\n2. \n3. d')
})

test('MEG-335 무작위 목록: 편집기에서 보이는 단계·번호가 학습자 화면과 같다', () => {
  // 고정한 씨앗으로 만든 목록에 명령을 이어서 적용하고, 매번 편집기 글자에서 읽은 모양과 학습자 화면을 견준다.
  let seed = 335
  const random = (max: number) => {
    seed = (seed * 1103515245 + 12345) % 2147483648
    return Math.floor((seed / 2147483648) * max)
  }
  const editorOutline = (value: string) => {
    const depth = (item: ListItem): number => (item.parent ? depth(item.parent) + 1 : 0)
    return scanLists(value.split('\n')).items.flatMap((item, line) =>
      item ? [`${'  '.repeat(depth(item))}${item.number === null ? '-' : `${item.number}.`} ${value.split('\n')[line].trim().replace(/^\S+ +/, '')}`] : [])
  }
  // 글자와 코드는 들여쓰기·기호 말고는 바뀌지 않아야 한다. 새로 넣은 항목(새N)은 빼고 견준다.
  const textOf = (value: string) => value.split('\n').map((line) => line.trim().replace(/^([-*+]|\d+[.)])\s+/, '')).filter((line) => line && !/^새\d+$/.test(line))
  const codeOf = (value: string) => {
    const out: string[] = []
    const visit = (node: Nodes) => {
      if (node.type === 'code') out.push(node.value)
      if ('children' in node) node.children.forEach((child) => visit(child as Nodes))
    }
    visit(fromMarkdown(value))
    return out
  }
  const numbered = (round: number) => Array.from({ length: 2 + random(12) }, (_, i) => `${i + 1 + (round % 3) * 4}. 글${i}`)
  // 글머리·번호·넓은 기호·하위 항목·이어진 글·탭이 든 코드를 섞는다.
  const mixed = () => {
    const out: string[] = []
    let base = 0
    for (let i = 0; i < 3 + random(8); i += 1) {
      const mark = ['- ', '* ', '1. ', `${i + 1}. `, '10. ', '-  ', '1.   '][random(7)]
      out.push(`${' '.repeat(base)}${mark}글${i}`)
      const inner = ' '.repeat(base + mark.length)
      const extra = random(6)
      if (extra === 0) out.push('', `${inner}이어진 글${i}`)
      if (extra === 1) out.push(`${inner}\`\`\``, `${inner}\t1. 코드${i}`, `${inner}\`\`\``)
      base = extra === 2 || extra === 3 ? base + mark.length : random(3) === 0 ? 0 : base
    }
    return out
  }
  const compared = { numbered: 0, mixed: 0 }
  for (let round = 0; round < 900; round += 1) {
    const source = (round % 4 === 0 ? numbered(round) : mixed()).join('\n')
    // 만든 원본의 번호가 처음부터 어긋나 있으면(`1. 1. 7.`) 손대지 않은 목록이 남아 견줄 수 없으므로 건너뛴다.
    if (learnerOutline(source).join('\n') !== editorOutline(source).join('\n')) continue
    let state: TextState = { value: source, start: 0, end: 0 }
    let added = 0
    for (let step = 0; step < 12; step += 1) {
      const all = state.value.split('\n')
      const line = random(all.length)
      const last = Math.min(all.length - 1, line + (random(3) === 0 ? random(4) : 0))
      const items = scanLists(all).items.slice(line, last + 1)
      // 종류 바꾸기는 목록 줄에만 한다(화면에서도 코드 블록이 든 선택에는 서식 메뉴가 뜨지 않는다).
      const onlyItems = items.every((item) => item !== null)
      const offset = (n: number) => all.slice(0, n).reduce((sum, text) => sum + text.length + 1, 0)
      const end = offset(last) + all[last].length
      const picked: TextState = { value: state.value, start: line === last ? end : offset(line), end }
      const before = state.value
      const action = random(5)
      if (action >= 3 ? action === 4 && !onlyItems : items[0] === null) continue
      if (action === 0) {
        const caretPos = offset(line) + all[line].length
        const next = continueList({ value: state.value, start: caretPos, end: caretPos })
        if (!next) continue
        state = { ...next, value: `${next.value.slice(0, next.start)}새${added}${next.value.slice(next.start)}` }
        added += 1
      } else if (action <= 2) state = indentLines(picked, 1)
      else if (action === 3) state = indentLines(picked, -1)
      else state = setLineType(picked, random(2) === 0 ? 'ordered' : 'bullet')
      const where = `${round}-${step} 동작 ${action} 줄 ${line}-${last}\n${before}\n→\n${state.value}`
      // 목록이 아닌 줄(이어진 글·코드)만 따로 옮긴 경우는 목록을 벗어날 수 있어 단계 비교에서 뺀다.
      if (!onlyItems && action !== 0) {
        state = { value: before, start: 0, end: 0 }
        continue
      }
      expect(learnerOutline(state.value), where).toEqual(editorOutline(state.value))
      expect(textOf(state.value), where).toEqual(textOf(before))
      expect(codeOf(state.value), where).toEqual(codeOf(before))
      compared[round % 4 === 0 ? 'numbered' : 'mixed'] += 1
    }
  }
  // 비교하지 않고 지나가기만 하는 시험이 되지 않게 한다.
  expect(compared.numbered).toBeGreaterThan(2000)
  expect(compared.mixed).toBeGreaterThan(1000)
})

// ---- MEG-341 `1` + 띄어쓰기로 번호 목록 시작 ----

test('MEG-341 AC-1 줄 처음의 `1 `은 번호 목록이 되고, 이어진 목록이 있으면 번호를 잇는다', () => {
  for (const [before, after] of [
    ['1 |', '1. |'],
    ['본문\n1 |', '본문\n1. |'],
    ['본문\n\n1 |\n\n뒤 글', '본문\n\n1. |\n\n뒤 글'],
    ['1. 가\n2. 나\n1 |', '1. 가\n2. 나\n3. |'],
    ['1 |\n1. 가\n2. 나', '1. |\n2. 가\n3. 나'],
    ['- 가\n  1 |', '- 가\n  1. |'],
    ['```\n코드\n```\n1 |', '```\n코드\n```\n1. |'],
  ]) expect(numberShortcut(at(before)), before).toEqual(at(after))
})

test('MEG-341 리뷰 반영: 아래 줄이 1이 아닌 번호로 시작하면 그 번호를 바꾸지 않는다', () => {
  for (const below of ['2026. 12. 17 회의', '\n2024. 출시\n2025. 종료', '5. 가\n6. 나', '2. 나\n3. 다']) {
    expect(numberShortcut(at(`1 |\n${below}`)), below).toEqual(at(`1. |\n${below}`))
  }
})

test('MEG-341 AC-3 다른 숫자, 뒤에 글자가 있는 줄, 코드 안, 고른 글자는 바꾸지 않는다', () => {
  for (const marked of [
    '2 |', '0 |', '10 |', '11 |', '01 |', '2026 |', '1|', '1  |', '1. |', '1) |', '글 1 |', '- 1 |', '> 1 |',
    '1 |단계', '1 | ',
    '```\n1 |\n```', '```\n1 |', '~~~\n1 |', '- 가\n  ```\n  1 |\n  ```', '    1 |', '<!--\n1 |\n-->',
  ]) expect(numberShortcut(at(marked)), marked).toBeNull()
  expect(numberShortcut({ value: '1 ', start: 0, end: 2 })).toBeNull()
})

test('MEG-341 글 위의 첫 줄이 비어 있어도 `/` 메뉴의 줄 서식이 그 줄에 들어간다', () => {
  for (const [id, after] of [['ordered', '1. '], ['bullet', '- '], ['todo', '- [ ] '], ['h1', '# ']] as const) {
    expect(applySlash(id, { value: '/\n가', start: 1, end: 1 }, 0), id).toEqual({ value: `${after}\n가`, start: after.length, end: after.length })
  }
  // 첫 빈 줄에서 누른 할 일 체크와 Tab이 둘째 줄을 건드리지 않는다
  expect(toggleTask(at('|\n- [ ] 가'))).toBeNull()
  expect(indentLines(at('|\n- 가'), 1)).toEqual(at('  |\n- 가'))
})

// ---- MEG-343 하위 번호 모양 1. → a. → i. ----

test('MEG-343 단계마다 숫자·알파벳·로마자를 되풀이하고, 9단계보다 깊으면 9단계 모양을 쓴다', () => {
  expect([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 15].map(markerStyle)).toEqual(['decimal', 'alpha', 'roman', 'decimal', 'alpha', 'roman', 'decimal', 'alpha', 'roman', 'roman', 'roman'])
})

test('MEG-343 글자는 브라우저의 lower-alpha·lower-roman과 같다', () => {
  expect([1, 2, 3, 26, 27, 28, 52, 53, 702, 703].map((n) => markerText(n, 2))).toEqual(['a', 'b', 'c', 'z', 'aa', 'ab', 'az', 'ba', 'zz', 'aaa'])
  expect([1, 2, 3, 4, 9, 14, 40, 90, 400, 1994, 3999].map((n) => markerText(n, 3))).toEqual(['i', 'ii', 'iii', 'iv', 'ix', 'xiv', 'xl', 'xc', 'cd', 'mcmxciv', 'mmmcmxcix'])
  // 범위 밖은 숫자로 보인다(로마자 1~3999, 알파벳 1 이상). 숫자 단계는 언제나 숫자다.
  expect([markerText(0, 2), markerText(0, 3), markerText(4000, 3), markerText(12, 1), markerText(12, 4)]).toEqual(['0', '0', '4000', '12', '12'])
})

// 학습자 화면(mdast + NoteBody CSS)이 항목마다 보일 하위 번호 글자. 키는 항목 기호의 원문 위치다. 숫자 단계와 글머리는 null이다.
// CSS 규칙(NoteBody.module.css)을 그대로 옮겼다: `ol` 조상 수로 단계를 세고, 9단계까지 decimal → lower-alpha → lower-roman.
const CSS_LEVELS = ['decimal', 'alpha', 'roman', 'decimal', 'alpha', 'roman', 'decimal', 'alpha', 'roman'] as const
function learnerLabels(value: string): Map<number, string | null> {
  const out = new Map<number, string | null>()
  const visit = (node: Nodes, level: number) => {
    if (node.type === 'list') {
      const inner = node.ordered ? level + 1 : level
      node.children.forEach((item, index) => {
        const style = CSS_LEVELS[Math.min(inner, 9) - 1]
        out.set(item.position!.start.offset!, node.ordered && style !== 'decimal' ? `${markerText((node.start ?? 1) + index, inner)}.` : null)
        item.children.forEach((child) => visit(child as Nodes, inner))
      })
      return
    }
    if ('children' in node) node.children.forEach((child) => visit(child as Nodes, level))
  }
  visit(fromMarkdown(value), 0)
  return out
}
// 학습자 화면에 들여 쓴 코드 블록(울타리 없는 코드)이 있는지
function hasIndentedCode(value: string): boolean {
  let found = false
  const visit = (node: Nodes) => {
    if (node.type === 'code' && !/^[ \t>]*(```|~~~)/.test(value.slice(node.position!.start.offset!))) found = true
    if ('children' in node) node.children.forEach((child) => visit(child as Nodes))
  }
  visit(fromMarkdown(value))
  return found
}
// 편집기가 기호마다 보일 글자. 편집기와 같은 문법 나무(lang-markdown)에서 기호를 찾아 화면 플러그인과 같은 함수로 센다.
function editorLabels(value: string): Map<number, string | null> {
  const state = EditorState.create({ doc: value, extensions: [markdown({ base: markdownLanguage, addKeymap: false })] })
  const tree = ensureSyntaxTree(state, state.doc.length, 5000)!
  const out = new Map<number, string | null>()
  tree.iterate({ enter(node) { if (node.name === 'ListMark') out.set(node.from, nestedNumberLabel(state, node.node)) } })
  return out
}
// 편집기 문법 나무가 기호로 읽은 곳마다 견준다. 학습자 화면에 목록이 없는 곳은 null(원문 숫자 그대로)로 본다.
// 문법 나무가 기호로 읽지 않은 곳(인용 안 글머리 문단 뒤의 `10.`처럼 두 파서가 다르게 읽는 곳)은 편집기가 원문을 그대로
// 보이므로 견주지 않는다. 편집기가 학습자 화면과 다른 글자를 지어내지 않는지를 본다.
function labelDiff(value: string) {
  const editor = editorLabels(value)
  const learner = learnerLabels(value)
  return [...editor.keys()]
    .filter((at) => (editor.get(at) ?? null) !== (learner.get(at) ?? null))
    .map((at) => `${at}: 편집기 ${editor.get(at) ?? '숫자'} / 학습자 ${learner.get(at) ?? '숫자'}`)
}

test('MEG-343 편집기의 하위 번호 글자가 학습자 화면과 같다(문단에 붙은 번호, 3부터 시작, 글머리·인용 안 번호, 한 줄 두 기호)', () => {
  const doc = ['1. 가', '   1. 나', '   1. 다', '      1. 라', '         1. 바', '            1. 사', '2. 아', '', '   3. 자', '   4. 차', '5. 글', '   2. 붙음', '- 카', '  1. 타', '     1. 파', '1) 괄', '   1) 호'].join('\n')
  expect(labelDiff(doc)).toEqual([])
  expect([...editorLabels(doc).values()].filter(Boolean)).toEqual(['a.', 'b.', 'i.', 'a.', 'c.', 'd.', 'a.', 'a.'])
  for (const quoted of ['> 1. 가\n>    1. 나\n>       1. 다', '1. 가\n   > 1. 나\n   >    1. 다', '1. 1. 가', '1. 가\n\t1. 나']) {
    expect(labelDiff(quoted), quoted).toEqual([])
    expect([...editorLabels(quoted).values()].some(Boolean), quoted).toBe(true)
  }
})

test('MEG-343 무작위 목록: 편집기의 하위 번호 글자가 학습자 화면과 같다', () => {
  let seed = 343
  const random = (max: number) => {
    seed = (seed * 1103515245 + 12345) % 2147483648
    return Math.floor((seed / 2147483648) * max)
  }
  let labelled = 0
  let skipped = 0
  for (let round = 0; round < 400; round += 1) {
    // 들여쓰기는 0이거나 앞 항목의 글자 칸에 맞춘다. 빈 줄·이어진 글·코드 블록·탭·여러 번호와 기호를 섞는다.
    // 글자 없는 빈 항목(`1.`)은 편집 중인 항목으로 보고 일부러 목록으로 세므로(scanLists) 넣지 않는다.
    const contents = [0]
    const out: string[] = []
    for (let i = 0; i < 4 + random(14); i += 1) {
      const indent = contents[random(contents.length)]
      const pad = indent >= 4 && random(4) === 0 ? `\t${' '.repeat(indent - 4)}` : ' '.repeat(indent)
      const roll = random(12)
      if (roll === 0) out.push('')
      else if (roll === 1) out.push(`${pad}글${i}`)
      else if (roll === 2) out.push(`${pad}\`\`\``, `${pad}1. 코드${i}`, `${pad}\`\`\``)
      else {
        const mark = ['1. ', '1. ', '2. ', '3. ', '10. ', '- ', '* ', '1) ', '1.  '][random(9)]
        out.push(`${pad}${mark}항목${i}`)
        contents.push(indent + mark.length)
      }
    }
    // 네 번에 한 번은 통째로 인용 안에 넣는다.
    const value = (round % 4 === 3 ? out.map((line) => `> ${line}`) : out).join('\n')
    // 들여 쓴 코드 블록 뒤에 빈 줄을 두고 `10.`으로 시작한 목록을 학습자 화면(micromark)은 문단으로 읽는다.
    // 편집기는 이 차이를 따라가지 않으므로(원문 숫자가 보인다) 들여 쓴 코드 블록이 생긴 문서는 뺀다.
    if (hasIndentedCode(value)) {
      skipped += 1
      continue
    }
    expect(labelDiff(value), JSON.stringify(value)).toEqual([])
    labelled += [...editorLabels(value).values()].filter(Boolean).length
  }
  // 글자로 바뀐 기호가 실제로 많이 나왔는지 본다(시험이 빈 비교로 통과하지 않게).
  expect(labelled).toBeGreaterThan(300)
  expect(skipped).toBeLessThan(100)
})
