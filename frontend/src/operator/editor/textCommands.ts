// 운영자 마크다운 편집기의 서식 명령(MEG-225 spec FR-1·FR-3·FR-4). 화면과 분리한 순수 함수만 둔다.
// 명령은 원문과 선택을 받아 바뀐 원문과 선택을 돌려준다. 위치는 모두 JavaScript 문자열(UTF-16) 기준이다.

import { fromMarkdown } from 'mdast-util-from-markdown'
import type { Nodes } from 'mdast'
import { indentMoves, markerWidth, moveLines, renumber, scanLists, tightMarker } from './listStructure.ts'

export type TextState = { value: string; start: number; end: number }
// 원문의 [from, to)를 insert로 바꾸고, 바꾼 뒤 선택을 [selectStart, selectEnd)로 둔다(바꾼 뒤 원문 기준).
export type TextEdit = { from: number; to: number; insert: string; selectStart: number; selectEnd: number }

export type CommandId =
  | 'h1' | 'h2' | 'h3' | 'bold' | 'italic' | 'code' | 'strike' | 'codeBlock' | 'bullet' | 'ordered' | 'todo' | 'quote' | 'link' | 'table' | 'hr'

// 서식 버튼 줄의 순서와 이름. MEG-316 캔버스 Version 148 승인본(2026-12-01): v0.1의 12개에 「할 일」을 번호 목록 뒤에 더한다.
// 제목 1·2·3은 버튼에서 뺐다(MEG-322, 2026-12-02 승인). 제목은 줄 처음 # · ## · ###과 / 메뉴로 넣는다.
export const COMMANDS: ReadonlyArray<{ id: CommandId; label: string }> = [
  { id: 'bold', label: '굵게' },
  { id: 'italic', label: '기울임' },
  { id: 'code', label: '인라인 코드' },
  { id: 'codeBlock', label: '코드 블록' },
  { id: 'bullet', label: '목록' },
  { id: 'ordered', label: '번호 목록' },
  { id: 'todo', label: '할 일' },
  { id: 'quote', label: '인용' },
  { id: 'link', label: '링크' },
  { id: 'table', label: '표' },
]

// `/` 메뉴 항목. 오른쪽 hint는 바로 치는 기호나 단축키다(캔버스 F5-1b-live-slash, 15개).
// keys는 좁히기에 쓰는 다른 이름이다. 한글 이름과 영문 이름(h1, table 등)으로 좁힐 수 있다.
export type SlashCommand = { id: CommandId; label: string; hint: string; keys: string }
export const SLASH_COMMANDS: ReadonlyArray<SlashCommand> = [
  { id: 'h1', label: '제목 1', hint: '# 띄어쓰기', keys: 'h1 heading 제목 큰' },
  { id: 'h2', label: '제목 2', hint: '## 띄어쓰기', keys: 'h2 heading 제목 중간' },
  { id: 'h3', label: '제목 3', hint: '### 띄어쓰기', keys: 'h3 heading 제목 작은' },
  { id: 'todo', label: '할 일 목록', hint: '[] 띄어쓰기', keys: 'todo task check 할일 체크 목록' },
  { id: 'bullet', label: '글머리 목록', hint: '- 띄어쓰기', keys: 'bullet list ul 목록 글머리' },
  { id: 'ordered', label: '번호 목록', hint: '1. 띄어쓰기', keys: 'number ordered ol 목록 번호' },
  { id: 'quote', label: '인용', hint: '> 띄어쓰기', keys: 'quote 인용' },
  { id: 'codeBlock', label: '코드 블록', hint: '```', keys: 'code block 코드 블록' },
  { id: 'table', label: '표', hint: '| --- |', keys: 'table 표' },
  { id: 'hr', label: '구분선', hint: '---', keys: 'divider hr line 구분선' },
  { id: 'bold', label: '굵게', hint: 'Ctrl+B', keys: 'bold strong 굵게' },
  { id: 'italic', label: '기울임', hint: 'Ctrl+I', keys: 'italic em 기울임' },
  { id: 'code', label: '인라인 코드', hint: 'Ctrl+E', keys: 'inline code 코드' },
  { id: 'strike', label: '취소선', hint: 'Ctrl+Shift+S', keys: 'strike 취소선' },
  { id: 'link', label: '링크', hint: 'Ctrl+K', keys: 'link url 링크 주소' },
]

const WRAP_MARK: Partial<Record<CommandId, string>> = { bold: '**', italic: '*', code: '`', strike: '~~' }
const HEADING_LEVEL: Partial<Record<CommandId, number>> = { h1: 1, h2: 2, h3: 3 }
const HEADING = /^#{1,6} /
// 줄 앞 기호. 첫 묶음은 들여쓰기다(인용은 빈 묶음). 할 일은 글머리 목록보다 먼저 지운다(`- [ ] `가 `- `로도 맞기 때문).
const LINE_PATTERN = { todo: /^(\s*)[-*+] \[[ xX]\] /, bullet: /^(\s*)[-*+] /, ordered: /^(\s*)\d+[.)] /, quote: /^()> ?/ } as const
const LIST_ITEM = /^(\s*)([-*+]|(\d+)\.) (.*)$/
const TASK = /^\[[ xX]\](?: (.*))?$/
const FENCE = /^\s*(`{3,}|~{3,})/
// 구분선(* * *, - - -, ___)은 목록이 아니다.
const THEMATIC_BREAK = /^\s*([-*_])(\s*\1){2,}\s*$/
const TABLE = '| 열 1 | 열 2 |\n| --- | --- |\n|  |  |'
const LINK_TEXT = '링크 글자'
const LINK_URL = '주소'
const SLASH = /^(\s*)\/([^\n]{0,20})$/

function lineStartOf(value: string, index: number): number {
  // lastIndexOf는 음수 위치를 0으로 본다. 문서 맨 앞에서 첫 글자가 줄바꿈이면 그 줄바꿈을 앞줄의 끝으로 잘못 센다.
  return index === 0 ? 0 : value.lastIndexOf('\n', index - 1) + 1
}

function lineEndOf(value: string, index: number): number {
  const next = value.indexOf('\n', index)
  return next === -1 ? value.length : next
}

// 선택이 걸친 줄 전체. 선택 끝이 줄바꿈 바로 뒤면 그 다음 줄은 넣지 않는다.
function lineRange(state: TextState): { from: number; to: number } {
  const end = state.end > state.start && state.value.charAt(state.end - 1) === '\n' ? state.end - 1 : state.end
  return { from: lineStartOf(state.value, state.start), to: lineEndOf(state.value, end) }
}

// 이 줄이 울타리 코드 블록 안인지. 여는 울타리의 글자(` 또는 ~)와 길이를 기억하고,
// 같은 글자로 같거나 더 긴 울타리만 닫는 것으로 본다(CommonMark). 목록 안 울타리도 있어 들여쓰기는 제한하지 않는다.
function insideFence(value: string, lineStart: number): boolean {
  let open: { char: string; size: number } | null = null
  for (const line of value.slice(0, lineStart).split('\n')) {
    const match = FENCE.exec(line)
    if (!match) continue
    const run = match[1]
    if (!open) open = { char: run[0], size: run.length }
    else if (run[0] === open.char && run.length >= open.size && line.trim() === run) open = null
  }
  return open !== null
}

// 줄 번호(0부터)
function lineIndexOf(value: string, index: number): number {
  let count = 0
  for (let at = value.indexOf('\n'); at !== -1 && at < index; at = value.indexOf('\n', at + 1)) count += 1
  return count
}

function offsetOfLine(lines: readonly string[], index: number): number {
  let offset = 0
  for (let i = 0; i < index; i += 1) offset += lines[i].length + 1
  return offset
}

// 줄 앞 기호나 들여쓰기만 바뀐 편집에서 같은 글자 앞에 커서를 둔다. 줄 끝에서 센 거리는 바뀌지 않는다.
function keepOffset(before: string, after: readonly string[], index: number, isEnd = false): number {
  const line = lineIndexOf(before, index)
  // 줄바꿈까지 고른 선택의 끝(다음 줄 맨 앞)은 그 줄의 들여쓰기가 바뀌어도 맨 앞에 둔다.
  if (isEnd && index === lineStartOf(before, index)) return offsetOfLine(after, line)
  const fromEnd = lineEndOf(before, index) - index
  return offsetOfLine(after, line) + Math.max(0, after[line].length - fromEnd)
}

// 고른 줄마다 mark로 기호를 바꾸고, 바뀐 기호 폭만큼 하위 줄을 옮긴 뒤 번호를 다시 센다(MEG-335). 줄 수는 그대로다.
// mark의 number는 그 줄이 이미 번호 항목일 때의 번호다. 새 번호는 1로 넣고 renumber가 단계별로 정한다.
function markLines(state: TextState, from: number, to: number, mark: (line: string, number: number) => string): TextState {
  const before = state.value.split('\n')
  const scan = scanLists(before)
  const firstLine = lineIndexOf(state.value, from)
  const marked = before.slice(firstLine, lineIndexOf(state.value, to) + 1).map((line, index) => {
    const item = scan.items[firstLine + index]
    return mark(item ? tightMarker(line) : line, item?.number ?? 1)
  })
  const lines = [...before]
  const widths = new Map<number, number>()
  marked.forEach((line, index) => {
    const at = firstLine + index
    lines[at] = line
    const oldWidth = scan.items[at] && markerWidth(before[at])
    const newWidth = markerWidth(line)
    if (oldWidth && newWidth && oldWidth !== newWidth) widths.set(at, newWidth - oldWidth)
  })
  const next = renumber(moveLines(lines, scan, new Map(), widths), scan, (line) => line)
  const lastLine = firstLine + marked.length - 1
  const start = offsetOfLine(next, firstLine)
  const end = offsetOfLine(next, lastLine) + next[lastLine].length
  return { value: next.join('\n'), start: marked.length === 1 ? end : start, end }
}

function replace(state: TextState, from: number, to: number, insert: string, selectStart: number, selectEnd: number): TextState {
  return { value: state.value.slice(0, from) + insert + state.value.slice(to), start: selectStart, end: selectEnd }
}

// 선택 바로 앞뒤에 같은 글자가 몇 개 이어지는지(양쪽 중 작은 값).
function runAround(value: string, start: number, end: number, char: string): number {
  let before = 0
  while (value.charAt(start - 1 - before) === char) before += 1
  let after = 0
  while (value.charAt(end + after) === char) after += 1
  return Math.min(before, after)
}

// 이 기호가 걸려 있는지. stars는 앞뒤로 이어진 별표 수(양쪽 중 작은 값)다.
// 별표는 굵게(**)와 기울임(*)이 섞인다. 별표 수가 홀수면 기울임이, 2 이상이면 굵게가 걸려 있다.
function marked(mark: string, stars: number, hasMark: boolean): boolean {
  if (mark === '*') return stars % 2 === 1
  if (mark === '**') return stars >= 2
  return hasMark
}

function edgeStars(text: string): number {
  let lead = 0
  while (text.charAt(lead) === '*') lead += 1
  let trail = 0
  while (text.charAt(text.length - 1 - trail) === '*') trail += 1
  return Math.min(lead, trail, Math.floor(text.length / 2))
}

// 선택 앞뒤 공백은 기호 밖에 둔다. 더블클릭이 뒤 공백까지 고르면 `**글자 **`가 되어 굵게로 읽히지 않기 때문이다(CommonMark).
function wrap(state: TextState, mark: string): TextState {
  const selected = state.value.slice(state.start, state.end)
  const inner = selected.trim()
  if (inner === '' || inner === selected) return wrapExact(state, mark)
  const start = state.start + selected.indexOf(inner)
  return wrapExact({ ...state, start, end: start + inner.length }, mark)
}

function wrapExact(state: TextState, mark: string): TextState {
  const { value, start, end } = state
  const n = mark.length
  const selected = value.slice(start, end)
  // 기호까지 함께 선택했으면(예: `**abc**` 전체) 안쪽만 남긴다.
  const fullHasMark = selected.length >= 2 * n && selected.startsWith(mark) && selected.endsWith(mark)
  if (fullHasMark && marked(mark, edgeStars(selected), true)) {
    const inner = selected.slice(n, selected.length - n)
    return replace(state, start, end, inner, start, start + inner.length)
  }
  const around = start >= n && value.slice(start - n, start) === mark && value.slice(end, end + n) === mark
  if (around && marked(mark, runAround(value, start, end, '*'), true)) {
    return replace(state, start - n, end + n, selected, start - n, end - n)
  }
  return replace(state, start, end, mark + selected + mark, start + n, end + n)
}

function heading(state: TextState, level: number): TextState {
  const { from, to } = lineRange(state)
  const lines = state.value.slice(from, to).split('\n')
  // 제목에는 들여쓰기가 뜻이 없어 앞 공백도 지운다(`/` 메뉴를 들여쓴 줄에서 쓴 경우).
  const insert = lines.map((line) => `${'#'.repeat(level)} ${line.trimStart().replace(HEADING, '')}`).join('\n')
  const single = lines.length === 1
  return replace(state, from, to, insert, single ? from + insert.length : from, from + insert.length)
}

function strip(line: string, pattern: RegExp): string {
  return line.replace(pattern, (_match: string, indent: string) => indent)
}

function prefixLines(state: TextState, kind: keyof typeof LINE_PATTERN): TextState {
  const { from, to } = lineRange(state)
  const pattern = LINE_PATTERN[kind]
  const lines = state.value.slice(from, to).split('\n')
  // 여러 줄 중 빈 줄은 건드리지 않는다. 빈 줄 하나뿐이면(`/` 메뉴로 새 줄에 넣을 때) 그 줄에 기호를 넣는다.
  const filled = lines.filter((line) => line.trim() !== '')
  const skipBlank = filled.length > 0
  // 할 일 줄은 글머리 목록 기호(`- `)로도 맞지만 글머리 목록이 걸린 것으로 보지 않는다.
  const has = (line: string) => pattern.test(line) && (kind !== 'bullet' || !LINE_PATTERN.todo.test(line))
  const all = skipBlank && filled.every(has)
  if (all) return markLines(state, from, to, (line) => strip(line, pattern))
  return markLines(state, from, to, (line, number) => {
    if (skipBlank && line.trim() === '') return line
    // 목록·번호 목록·할 일 사이는 기호를 바꾼다(`- 1. a`가 되지 않게). 인용은 목록 위에 겹친다.
    const bare = kind === 'quote' ? strip(line, pattern) : strip(strip(strip(line, LINE_PATTERN.todo), LINE_PATTERN.bullet), LINE_PATTERN.ordered)
    const indent = /^\s*/.exec(bare)![0]
    const mark = kind === 'bullet' ? '- ' : kind === 'ordered' ? `${number}. ` : kind === 'todo' ? '- [ ] ' : '> '
    return indent + mark + bare.slice(indent.length)
  })
}

// 블록(코드 블록·표)을 앞뒤 문단과 빈 줄 하나로 떨어지게 넣는다. caret은 block 안에서 둘 커서 위치다.
export function insertBlock(state: TextState, from: number, to: number, block: string, caret: number, caretEnd = caret): TextState {
  const head = state.value.slice(0, from)
  const tail = state.value.slice(to)
  const lead = head === '' || head.endsWith('\n\n') ? '' : head.endsWith('\n') ? '\n' : '\n\n'
  const trail = tail === '' || tail.startsWith('\n\n') ? '' : tail.startsWith('\n') ? '\n' : '\n\n'
  const base = from + lead.length
  return replace(state, from, to, lead + block + trail, base + caret, base + caretEnd)
}

// language가 있으면(언어 목록에서 고른 경우, MEG-315) 여는 울타리에 붙이고, 새 블록이면 커서를 코드를 쓸 빈 줄에 둔다.
// 없으면 지금처럼 여는 울타리 바로 뒤에 커서를 둔다(언어를 직접 칠 수 있게).
function blockCommand(state: TextState, id: 'codeBlock' | 'table', language?: string): TextState {
  const { value, start, end } = state
  const info = language ?? ''
  if (id === 'codeBlock' && start !== end) {
    // 줄 일부만 골라도 걸친 줄 전체를 감싼다. 끝의 줄바꿈은 울타리 안에 넣지 않는다.
    // 선택 안에 코드 블록 울타리가 있으면 그보다 긴 울타리로 감싸야 안쪽 울타리가 바깥 블록을 닫지 않는다(CommonMark).
    const { from, to } = lineRange(state)
    const text = value.slice(from, to)
    const inner = Math.max(0, ...Array.from(text.matchAll(/^\s*(`{3,})/gm), (match) => match[1].length))
    const fence = '`'.repeat(Math.max(3, inner + 1))
    return insertBlock(state, from, to, fence + info + '\n' + text + '\n' + fence, fence.length + info.length)
  }
  const lineFrom = lineStartOf(value, start)
  const lineTo = lineEndOf(value, start)
  const emptyLine = value.slice(lineFrom, lineTo).trim() === ''
  // 빈 줄이면 그 줄 자리에, 글자가 있는 줄이면 그 줄 다음에 넣는다.
  const from = emptyLine ? lineFrom : lineTo
  const to = lineTo
  if (id === 'codeBlock') return insertBlock(state, from, to, '```' + info + '\n\n```', language === undefined ? 3 : 4 + info.length)
  return insertBlock(state, from, to, TABLE, 2, 5)
}

// 구분선. 블록처럼 앞뒤를 빈 줄로 떼고 다음 줄에 커서를 둔다.
function rule(state: TextState): TextState {
  const lineFrom = lineStartOf(state.value, state.start)
  const lineTo = lineEndOf(state.value, state.start)
  const emptyLine = state.value.slice(lineFrom, lineTo).trim() === ''
  const from = emptyLine ? lineFrom : lineTo
  const done = insertBlock(state, from, lineTo, '---\n', 4)
  return done
}

function link(state: TextState): TextState {
  const { value, start, end } = state
  if (start === end) {
    const insert = `[${LINK_TEXT}](${LINK_URL})`
    return replace(state, start, end, insert, start + 1, start + 1 + LINK_TEXT.length)
  }
  const text = value.slice(start, end)
  const urlStart = start + text.length + 3
  return replace(state, start, end, `[${text}](${LINK_URL})`, urlStart, urlStart + LINK_URL.length)
}

// options.language는 코드 블록 언어 목록에서 고른 언어다(MEG-315). 주면 codeBlockCommand를 따른다.
export function runCommand(id: CommandId, state: TextState, options: { language?: string } = {}): TextState {
  if (id === 'codeBlock' && options.language !== undefined) return codeBlockCommand(state, options.language)
  const mark = WRAP_MARK[id]
  if (mark) return wrap(state, mark)
  const level = HEADING_LEVEL[id]
  if (level) return heading(state, level)
  if (id === 'bullet' || id === 'ordered' || id === 'todo' || id === 'quote') return prefixLines(state, id)
  if (id === 'codeBlock' || id === 'table') return blockCommand(state, id)
  if (id === 'hr') return rule(state)
  return link(state)
}

// 목록 줄 끝에서 Enter를 누를 때의 결과. 목록이 아니거나 줄 끝이 아니거나 코드 블록 안이면 null(기본 줄바꿈)이다.
export function continueList(state: TextState): TextState | null {
  const { value, start, end } = state
  if (start !== end) return null
  const lineStart = lineStartOf(value, start)
  const lineEnd = lineEndOf(value, start)
  if (start !== lineEnd) return null
  const text = value.slice(lineStart, lineEnd)
  if (THEMATIC_BREAK.test(text)) return null
  const match = LIST_ITEM.exec(text)
  // 코드 블록 검사는 원문 앞부분을 모두 읽으니 목록 줄일 때만 한다.
  if (!match || insideFence(value, lineStart)) return null
  const [, indent, marker, number, content] = match
  // 할 일(`- [ ] 글자`)은 다음 항목도 할 일로 잇는다(MEG-316, D-074 변경). 빈 할 일은 목록을 끝낸다.
  const task = number === undefined ? TASK.exec(content) : null
  const itemText = task ? task[1] ?? '' : content
  // 빈 항목: 기호를 지우고 목록을 끝낸다(새 줄을 더하지 않는다).
  const before = value.split('\n')
  const scan = scanLists(before)
  const at = lineIndexOf(value, start)
  if (itemText.trim() === '') {
    const ended = renumber(before.with(at, ''), scan, (line) => line)
    const caret = offsetOfLine(ended, at)
    return { value: ended.join('\n'), start: caret, end: caret }
  }
  // 새 항목은 지금 항목과 같은 번호로 넣고, 뒤 항목까지 renumber가 이어서 센다(9 → 10처럼 폭이 바뀌면 하위 줄도 옮긴다).
  const rest = task ? ' [ ] ' : ' '
  if (!scan.items[at]) {
    // 목록으로 읽히지 않는 줄(문단에 이어진 `2. `, 깊게 들여 쓴 줄 등)이면 전처럼 다음 번호만 넣는다.
    const next = `\n${indent}${number === undefined ? marker : `${Number(number) + 1}.`}${rest}`
    return replace(state, start, end, next, start + next.length, start + next.length)
  }
  const added = before.toSpliced(at + 1, 0, `${indent}${marker}${rest}`)
  const lines = renumber(added, scan, (line) => (line <= at ? line : line === at + 1 ? null : line - 1))
  const caret = offsetOfLine(lines, at + 1) + lines[at + 1].length
  return { value: lines.join('\n'), start: caret, end: caret }
}

// 줄 처음 기호 바로 뒤에서 Backspace를 누르면 그 기호를 지워 본문으로 되돌린다(MEG-316, Notion 방식).
// 들여쓴 글머리·번호·할 일 목록은 기호를 지우지 않고 한 단계 내어쓴다.
const ANY_PREFIX = /^(\s*)(#{1,6} |> |[-*+] \[[ xX]\] |[-*+] |\d+[.)] )/
export function unformatLine(state: TextState): TextState | null {
  const { value, start, end } = state
  if (start !== end) return null
  const lineStart = lineStartOf(value, start)
  const match = ANY_PREFIX.exec(value.slice(lineStart, lineEndOf(value, lineStart)))
  if (!match || start !== lineStart + match[0].length || insideFence(value, lineStart)) return null
  if (match[1].length > 0 && /^[-*+\d]/.test(match[2])) return indentLines(state, -1)
  const before = value.split('\n')
  const at = lineIndexOf(value, start)
  const bare = before.with(at, match[1] + before[at].slice(match[0].length))
  const lines = renumber(bare, scanLists(before), (line) => line)
  const from = offsetOfLine(lines, at) + match[1].length
  return { value: lines.join('\n'), start: from, end: from }
}

// 할 일 체크와 해제(Ctrl/Cmd+Enter). 할 일 줄이 아니면 null이다.
export function toggleTask(state: TextState): TextState | null {
  const lineStart = lineStartOf(state.value, state.start)
  const match = /^(\s*[-*+] \[)([ xX])\]/.exec(state.value.slice(lineStart, lineEndOf(state.value, lineStart)))
  if (!match) return null
  const at = lineStart + match[1].length
  return replace(state, at, at + 1, match[2] === ' ' ? 'x' : ' ', state.start, state.end)
}

// 줄 처음에 `[]`를 치고 띄어쓰기를 누르면 할 일로 바꾼다(Notion 방식). 바꿀 줄이 아니면 null이다.
export function taskShortcut(state: TextState): TextState | null {
  const { value, start, end } = state
  if (start !== end) return null
  const lineStart = lineStartOf(value, start)
  const match = /^(\s*)\[\]$/.exec(value.slice(lineStart, start))
  if (!match || insideFence(value, lineStart)) return null
  const from = lineStart + match[1].length
  return replace(state, from, start, '- [ ] ', from + 6, from + 6)
}

// 줄 처음에 점 없이 `1`을 치고 띄어쓰기를 누르면 번호 목록으로 바꾼다(MEG-341). 띄어쓰기까지 들어간 원문을 받는다.
// 다른 숫자나 뒤에 글자가 있는 줄이면 null이다.
export function numberShortcut(state: TextState): TextState | null {
  const { value, start, end } = state
  if (start !== end || lineEndOf(value, start) !== start) return null
  const lineStart = lineStartOf(value, start)
  const match = /^([ \t]*)1 $/.exec(value.slice(lineStart, start))
  if (!match) return null
  const from = lineStart + match[1].length
  const next = replace(state, from, start, '1. ', from + 3, from + 3)
  // 코드 블록이나 HTML 주석 안이면 `1. `을 넣어도 목록이 아니므로 그대로 둔다.
  const item = scanLists(next.value.split('\n')).items[lineIndexOf(next.value, next.start)]
  if (!item) return null
  // 아래 줄이 1이 아닌 번호(`2026. 12. 17`, `5. `)로 시작하면 손대지 않은 글이므로 번호를 다시 세지 않는다.
  if (item.run[0] === item && item.run.length > 1 && item.run[1].number !== 1) return next
  // 그 밖에는 `/` 메뉴의 번호 목록처럼 앞뒤 목록과 번호를 잇는다.
  return applySlash('ordered', state, from)
}

// 들여쓰기(Tab)·내어쓰기(Shift+Tab). 목록 항목은 한 단계씩, 하위 줄과 함께 옮기고 번호를 다시 센다(MEG-335).
// 하위 항목이 되려면 앞 항목의 기호 폭만큼(`- ` 2칸, `1. ` 3칸) 들여 써야 한다. 목록이 아닌 줄은 2칸씩 옮긴다.
export function indentLines(state: TextState, direction: 1 | -1): TextState {
  const { from, to } = lineRange(state)
  const before = state.value.split('\n')
  const scan = scanLists(before)
  const first = lineIndexOf(state.value, from)
  const last = lineIndexOf(state.value, to)
  const { moves, plain } = indentMoves(before, scan, first, last, direction)
  const moved = moveLines(before, scan, moves, new Map()).map((line, index) =>
    !plain.has(index) ? line : direction > 0 ? `  ${line}` : line.replace(/^ {1,2}/, ''))
  const lines = renumber(moved, scan, (line) => line)
  const start = keepOffset(state.value, lines, state.start)
  return { value: lines.join('\n'), start, end: Math.max(start, keepOffset(state.value, lines, state.end, state.end > state.start)) }
}

// 줄 처음(앞 공백 허용)의 `/`부터 커서까지. 메뉴 대상이 아니면 null이다.
export function slashQuery(state: TextState): { from: number; query: string } | null {
  if (state.start !== state.end) return null
  const lineStart = lineStartOf(state.value, state.start)
  const match = SLASH.exec(state.value.slice(lineStart, state.start))
  if (!match || insideFence(state.value, lineStart)) return null
  return { from: lineStart + match[1].length, query: match[2] }
}

// `/` 뒤 글자로 메뉴를 좁힌다. 이름(띄어쓰기 무시) 일부 또는 다른 이름의 앞부분이 맞으면 남긴다.
export function filterCommands(query: string): SlashCommand[] {
  const q = query.trim().toLowerCase()
  if (!q) return [...SLASH_COMMANDS]
  return SLASH_COMMANDS.filter((command) => command.label.replace(/\s/g, '').toLowerCase().includes(q.replace(/\s/g, '')) || command.keys.split(' ').some((key) => key.startsWith(q)))
}

// `/` 메뉴에서 고른 명령. `/`부터 커서까지 지운 뒤 그 자리에 명령을 적용한다.
export function applySlash(id: CommandId, state: TextState, from: number): TextState {
  const removed = replace(state, from, state.start, '', from, from)
  return runCommand(id, removed)
}

// 앞뒤가 같은 부분을 빼고 바뀐 가운데만 넣는 편집 하나로 만든다(되돌리기 한 번에 하나, ADR-225-2).
export function toEdit(before: string, after: TextState): TextEdit {
  const next = after.value
  let prefix = 0
  const max = Math.min(before.length, next.length)
  while (prefix < max && before.charCodeAt(prefix) === next.charCodeAt(prefix)) prefix += 1
  // 서로게이트 쌍 가운데서 자르지 않는다.
  if (prefix > 0 && /[\uD800-\uDBFF]/.test(before.charAt(prefix - 1))) prefix -= 1
  let suffix = 0
  while (suffix < max - prefix && before.charCodeAt(before.length - 1 - suffix) === next.charCodeAt(next.length - 1 - suffix)) suffix += 1
  if (suffix > 0 && /[\uDC00-\uDFFF]/.test(before.charAt(before.length - suffix))) suffix -= 1
  return { from: prefix, to: before.length - suffix, insert: next.slice(prefix, next.length - suffix), selectStart: after.start, selectEnd: after.end }
}
// ---- 코드 블록 언어(MEG-315 기술 검토 8절) ----

// 언어 목록(D2). id는 여는 울타리에 붙이는 정보 문자열이고, ''는 언어 없음이다. 이름은 캔버스 승인본(Version 153)을 따른다.
export const CODE_LANGUAGES: ReadonlyArray<{ id: string; label: string }> = [
  { id: '', label: '언어 없음' },
  { id: 'bash', label: 'Bash (셸)' },
  { id: 'python', label: 'Python' },
  { id: 'javascript', label: 'JavaScript' },
  { id: 'typescript', label: 'TypeScript' },
  { id: 'java', label: 'Java' },
  { id: 'c', label: 'C' },
  { id: 'sql', label: 'SQL' },
  { id: 'json', label: 'JSON' },
  { id: 'yaml', label: 'YAML' },
  { id: 'http', label: 'HTTP' },
  { id: 'dockerfile', label: 'Dockerfile' },
  { id: 'html', label: 'HTML·XML' },
]

// 울타리 코드 블록 하나. [from, to)는 여는 울타리부터 블록 끝까지다(닫히지 않으면 목록·인용·문서가 끝나는 곳까지).
// [langFrom, langTo)는 여는 줄의 언어 표시(정보 문자열의 첫 단어), [langFrom, infoTo)는 정보 문자열 전체 자리다.
// run은 여는 울타리 글자(``` 또는 ~~~), closed는 닫는 울타리가 있는지다.
export type Fence = { from: number; to: number; langFrom: number; langTo: number; infoTo: number; language: string; run: string; closed: boolean }

const OPEN_FENCE = /^(`{3,}|~{3,})([ \t]*)(\S*)/
// 닫는 줄: 목록 들여쓰기·인용 기호(>) 뒤의 울타리
const CLOSE_LINE = /^[\s>]*(`{3,}|~{3,})\s*$/

// 커서(index)가 들어 있는 울타리 코드 블록. 여는 줄과 닫는 줄도 블록 안으로 본다. 없으면 null이다.
// 목록(- ```py)·인용(> ```py) 안의 블록도 찾도록 줄 단위로 세지 않고 노트 화면과 같은 구문 트리(mdast)의 위치를 쓴다.
// 들여쓴 코드 블록(울타리 없음)은 언어 표시가 없어 대상이 아니다.
export function fenceAround(value: string, index: number): Fence | null {
  let found: Fence | null = null
  const visit = (node: Nodes) => {
    if (found) return
    if (node.type === 'code') {
      const from = node.position?.start.offset
      const to = node.position?.end.offset
      if (from === undefined || to === undefined || index < from || index > to) return
      const lineEnd = lineEndOf(value, from)
      const open = OPEN_FENCE.exec(value.slice(from, lineEnd))
      if (!open) return
      const langFrom = from + open[1].length + open[2].length
      const lastStart = lineStartOf(value, to)
      const close = lastStart > from ? CLOSE_LINE.exec(value.slice(lastStart, to)) : null
      const closed = close !== null && close[1][0] === open[1][0] && close[1].length >= open[1].length
      found = {
        from, to, langFrom, langTo: langFrom + open[3].length, infoTo: from + value.slice(from, lineEnd).trimEnd().length,
        language: open[3], run: open[1], closed,
      }
      return
    }
    if ('children' in node) for (const child of node.children) visit(child as Nodes)
  }
  visit(fromMarkdown(value))
  return found
}

export function isMermaidFence(fence: Fence): boolean {
  return fence.language.toLowerCase() === 'mermaid'
}

// 여는 줄의 언어 표시만 바꾼다. 내용과 닫는 울타리는 그대로다. 커서는 바뀐 글자 수만큼 따라 옮긴다.
// 언어 없음('')을 고르면 정보 문자열 전체를 지운다. 언어 뒤의 설명(예: title=x)만 남기면 그 글자가 언어로 읽히기 때문이다.
export function setFenceLanguage(state: TextState, fence: Fence, language: string): TextState {
  const from = fence.langFrom
  const to = language === '' ? fence.infoTo : fence.langTo
  const delta = language.length - (to - from)
  const shift = (index: number) => (index >= to ? index + delta : index <= from ? index : from + language.length)
  return { value: state.value.slice(0, from) + language + state.value.slice(to), start: shift(state.start), end: shift(state.end) }
}

// 언어 목록에서 고른 언어로 코드 블록을 넣거나 바꾼다.
//  - 커서가 코드 블록 안이면 그 블록의 언어를 바꾼다(D6).
//  - mermaid 블록 안이면 언어를 바꾸지 않고, 블록 다음에 새 블록을 넣는다(그림이 끊기지 않게). 닫히지 않은 mermaid 블록은 먼저 닫는다.
//  - 그 밖에는 지금처럼 넣거나 고른 줄을 감싼다.
export function codeBlockCommand(state: TextState, language: string): TextState {
  if (state.start === state.end) {
    const fence = fenceAround(state.value, state.start)
    if (fence && !isMermaidFence(fence)) return setFenceLanguage(state, fence, language)
    if (fence && fence.closed) return insertBlock(state, fence.to, fence.to, '```' + language + '\n\n```', 4 + language.length)
    if (fence) {
      const lead = state.value.slice(0, fence.to).endsWith('\n') ? '' : '\n'
      const insert = lead + fence.run + '\n\n```' + language + '\n\n```'
      const caret = fence.to + insert.length - 4
      return replace(state, fence.to, fence.to, insert, caret, caret)
    }
  }
  return blockCommand(state, 'codeBlock', language)
}

// ---- 글자를 고르면 뜨는 서식 메뉴(MEG-322, 2026-12-02 캔버스 Version 174 승인) ----

export type LineType = 'text' | 'h1' | 'h2' | 'h3' | 'bullet' | 'ordered' | 'todo' | 'quote'

// 메뉴의 줄 종류. 순서와 이름은 캔버스 F5-1b-v3-select-block-pc와 같다. key는 바로 치는 기호다.
export const LINE_TYPES: ReadonlyArray<{ id: LineType; label: string; key: string }> = [
  { id: 'text', label: '텍스트', key: '' },
  { id: 'h1', label: '제목 1', key: '#' },
  { id: 'h2', label: '제목 2', key: '##' },
  { id: 'h3', label: '제목 3', key: '###' },
  { id: 'bullet', label: '글머리 목록', key: '-' },
  { id: 'ordered', label: '번호 목록', key: '1.' },
  { id: 'todo', label: '할 일', key: '[]' },
  { id: 'quote', label: '인용', key: '>' },
]

const HEADING_PREFIX = /^(#{1,6}) /

function typeOfLine(line: string): LineType {
  const heading = HEADING_PREFIX.exec(line)
  if (heading) return heading[1].length === 1 ? 'h1' : heading[1].length === 2 ? 'h2' : 'h3'
  if (LINE_PATTERN.quote.test(line)) return 'quote'
  if (LINE_PATTERN.todo.test(line)) return 'todo'
  if (LINE_PATTERN.bullet.test(line)) return 'bullet'
  if (LINE_PATTERN.ordered.test(line)) return 'ordered'
  return 'text'
}

// 선택이 시작하는 줄의 종류(메뉴에 「지금」으로 보인다)
export function currentLineType(state: TextState): LineType {
  const { from } = lineRange(state)
  const lineEnd = state.value.indexOf('\n', from)
  return typeOfLine(state.value.slice(from, lineEnd === -1 ? state.value.length : lineEnd))
}

// 고른 줄들의 종류를 정한다(켜고 끄기가 아니라 그 종류로 바꾼다). 「텍스트」는 줄 기호를 모두 뺀다.
// 들여쓰기는 남기고, 번호는 단계마다 센다(하위 줄은 바뀐 기호 폭만큼 옮긴다). 빈 줄은 건드리지 않는다(빈 줄 하나뿐이면 그 줄에 넣는다).
export function setLineType(state: TextState, type: LineType): TextState {
  const { from, to } = lineRange(state)
  const lines = state.value.slice(from, to).split('\n')
  const skipBlank = lines.some((line) => line.trim() !== '')
  return markLines(state, from, to, (line, number) => {
    if (skipBlank && line.trim() === '') return line
    let bare = line.replace(HEADING_PREFIX, '')
    bare = strip(bare, LINE_PATTERN.quote)
    bare = strip(strip(strip(bare, LINE_PATTERN.todo), LINE_PATTERN.bullet), LINE_PATTERN.ordered)
    const indent = /^\s*/.exec(bare)![0]
    const text = bare.slice(indent.length)
    if (type === 'text') return indent + text
    if (type === 'h1' || type === 'h2' || type === 'h3') return '#'.repeat(Number(type[1])) + ' ' + text
    const mark = type === 'bullet' ? '- ' : type === 'ordered' ? `${number}. ` : type === 'todo' ? '- [ ] ' : '> '
    return indent + mark + text
  })
}

// 고른 글자가 이미 그 서식 기호로 감싸여 있는지(메뉴 버튼의 눌린 모양). 기울임(*)은 굵게(**)와 헷갈리지 않게 본다.
export function isWrapped(state: TextState, id: 'bold' | 'italic' | 'code' | 'strike'): boolean {
  const mark = WRAP_MARK[id]!
  const { value, start, end } = state
  if (start === end) return false
  const outside = value.slice(start - mark.length, start) === mark && value.slice(end, end + mark.length) === mark
  const inside = end - start > mark.length * 2 && value.slice(start, start + mark.length) === mark && value.slice(end - mark.length, end) === mark
  if (!outside && !inside) return false
  if (id !== 'italic') return true
  // `**굵게**`를 기울임으로 보지 않는다(별 세 개면 둘 다)
  const before = outside ? value.slice(Math.max(0, start - 3), start) : value.slice(start, start + 3)
  return !before.includes('**') || before === '***'
}
