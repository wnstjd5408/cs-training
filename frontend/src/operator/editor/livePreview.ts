// 운영자 편집기의 라이브 미리보기(MEG-316, ADR-225-3). 원문은 그대로 두고 화면에서만 마크다운 기호를 숨기거나 꾸민다.
// - 줄 서식 기호(# > - [ ] -)는 커서 줄에서도 숨긴다. 「제목 1」을 고르면 그 줄이 바로 제목 모양이 된다.
// - 글자 서식 기호(** ` ~~ 링크 주소)는 커서가 있는 줄에서만 회색으로 보인다.
// - 한글 등 입력기 조합 중에는 숨김을 바꾸지 않는다. 조합 중 커서 옆 DOM을 바꾸면 글자가 깨질 수 있다(CodeMirror 관리자 답변 2026-08).
import { EditorSelection, EditorState, Facet, RangeSetBuilder } from '@codemirror/state'
import type { Extension, Range } from '@codemirror/state'
import { Decoration, EditorView, ViewPlugin, WidgetType } from '@codemirror/view'
import type { DecorationSet, ViewUpdate } from '@codemirror/view'
import { syntaxTree } from '@codemirror/language'
import { codeLanguage } from '../../notes/codeLanguage.ts'
import { CODE_LANGUAGES } from './textCommands.ts'
import { nestedNumberLabel } from './nestedNumbers.ts'

// 줄 앞에 숨기는 기호(제목·인용·할 일·글머리)의 끝 위치. 없거나 코드 블록 안이면 null이다.
// 번호 목록의 숫자는 숨기지 않으므로 넣지 않는다(하위 번호는 글자로 바꿔 보이지만 커서는 그 앞에 둘 수 있다). 커서를 옮길 때마다 불리므로 원문 전체를 읽지 않는다.
const HIDDEN_PREFIX = /^(#{1,6} |\s*> |\s*[-*+] \[[ xX]\] |\s*[-*+] )/
function hiddenPrefixEnd(state: EditorState, lineFrom: number, text: string): number | null {
  const match = HIDDEN_PREFIX.exec(text)
  if (!match) return null
  for (let node: { name: string; parent: unknown } | null = syntaxTree(state).resolveInner(lineFrom, 1); node; node = node.parent as typeof node) {
    if (node.name === 'FencedCode' || node.name === 'CodeBlock') return null
  }
  return lineFrom + match[1].length
}

// 화면 문구. 캔버스 Version 148 승인본(2026-12-01).
export const LIVE_MESSAGES = {
  slashHint: "'/'를 눌러 서식 고르기",
  headingHint: (level: number) => `제목 ${level}`,
  todo: '할 일',
  todoDone: '완료한 할 일',
  // 코드 블록 언어 칩(MEG-322, 캔버스 Version 174 F5-1b-v3-lang-*)
  noLanguage: '언어 없음',
  chipLabel: (label: string) => `코드 블록 언어: ${label}. 눌러서 바꾸기`,
}

// 언어 칩을 눌렀을 때 부르는 처리기. fenceFrom은 여는 울타리 줄의 시작, rect는 칩의 화면 위치다.
export type CodeChipHandler = (view: EditorView, fenceFrom: number, rect: DOMRect) => void
export const codeChipHandler = Facet.define<CodeChipHandler, CodeChipHandler | null>({ combine: (values) => values[0] ?? null })

// 칩에 보일 언어 이름. 목록에 있으면 목록 이름(괄호 설명은 뺀다), 목록 밖이면 쓴 그대로, 없으면 「언어 없음」.
function chipName(info: string): string {
  if (!info) return LIVE_MESSAGES.noLanguage
  const known = codeLanguage(info)
  const option = known === null ? undefined : CODE_LANGUAGES.find((item) => item.id === known)
  return option ? option.label.replace(/ \(.*\)$/, '') : info
}

// 하위 번호 목록의 번호(MEG-343). 원문 숫자 대신 단계 모양의 글자(a. i.)를 보인다. 화면 읽기 도구도 이 글자를 읽는다.
class NumberWidget extends WidgetType {
  readonly text: string
  constructor(text: string) {
    super()
    this.text = text
  }
  eq(other: NumberWidget) {
    return other.text === this.text
  }
  toDOM() {
    const span = document.createElement('span')
    span.className = 'cm-lp-num'
    span.textContent = this.text
    return span
  }
}

class BulletWidget extends WidgetType {
  eq() {
    return true
  }
  toDOM() {
    const span = document.createElement('span')
    span.className = 'cm-lp-bullet'
    span.textContent = '•'
    span.setAttribute('aria-hidden', 'true')
    return span
  }
}

// 할 일 체크박스. 누르면 원문의 [ ]와 [x]를 바꾼다. 키보드는 Ctrl/Cmd+Enter가 맡는다.
class CheckWidget extends WidgetType {
  readonly checked: boolean
  readonly pos: number
  readonly editable: boolean
  constructor(checked: boolean, pos: number, editable: boolean) {
    super()
    this.checked = checked
    this.pos = pos
    this.editable = editable
  }
  eq(other: CheckWidget) {
    return other.checked === this.checked && other.pos === this.pos && other.editable === this.editable
  }
  toDOM(view: EditorView) {
    const box = document.createElement('input')
    box.type = 'checkbox'
    box.checked = this.checked
    box.className = 'cm-lp-check'
    box.tabIndex = -1
    box.disabled = !view.state.facet(EditorView.editable)
    box.setAttribute('aria-label', this.checked ? LIVE_MESSAGES.todoDone : LIVE_MESSAGES.todo)
    // 원문을 바꿔 다시 그리므로 브라우저의 체크 표시 바꾸기는 막는다(저장 중 읽기 전용일 때 겉모양만 바뀌지 않게).
    box.addEventListener('click', (event) => event.preventDefault())
    box.addEventListener('mousedown', (event) => {
      event.preventDefault()
      if (!view.state.facet(EditorView.editable)) return
      view.dispatch({ changes: { from: this.pos + 1, to: this.pos + 2, insert: this.checked ? ' ' : 'x' }, userEvent: 'input.toggle' })
    })
    return box
  }
  ignoreEvent() {
    return false
  }
}

// 코드 블록 오른쪽 위 언어 칩. 누르면 「이 코드 블록의 언어」 목록을 연다(MEG-315 D6 경로를 대신한다).
class LangChipWidget extends WidgetType {
  readonly name: string
  readonly fenceFrom: number
  constructor(name: string, fenceFrom: number) {
    super()
    this.name = name
    this.fenceFrom = fenceFrom
  }
  eq(other: LangChipWidget) {
    return other.name === this.name && other.fenceFrom === this.fenceFrom
  }
  toDOM(view: EditorView) {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'cm-lp-chip'
    button.tabIndex = -1
    button.contentEditable = 'false'
    button.setAttribute('aria-haspopup', 'listbox')
    button.setAttribute('aria-label', LIVE_MESSAGES.chipLabel(this.name))
    button.textContent = this.name
    const chevron = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
    chevron.setAttribute('aria-hidden', 'true')
    chevron.setAttribute('width', '12')
    chevron.setAttribute('height', '12')
    chevron.setAttribute('viewBox', '0 0 24 24')
    chevron.innerHTML = '<path d="M6 9l6 6 6-6" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"></path>'
    button.append(chevron)
    button.disabled = !view.state.facet(EditorView.editable)
    // 누르는 순간 편집 칸의 선택·포커스를 건드리지 않는다. 목록은 처리기가 연다.
    button.addEventListener('mousedown', (event) => event.preventDefault())
    button.addEventListener('click', (event) => {
      event.preventDefault()
      if (!view.state.facet(EditorView.editable)) return
      view.state.facet(codeChipHandler)?.(view, this.fenceFrom, button.getBoundingClientRect())
    })
    return button
  }
  ignoreEvent() {
    return true
  }
}

const hide = Decoration.replace({})
const bullet = Decoration.replace({ widget: new BulletWidget() })
const mark = (cls: string) => Decoration.mark({ class: cls })
const line = (cls: string) => Decoration.line({ class: cls })
// 흐린 안내 글자. 커서 옆에 요소를 끼우면 첫 글자를 칠 때 그 요소가 사라지며 Firefox가 다음 글자를 놓친다(2026-12-01 시험).
// 그래서 글자 사이가 아니라 줄 속성으로 달고 CSS(::before, 겹쳐 그림)로 보인다.
// here는 커서가 있는 줄이다. 조합 중에는 이 줄의 안내만 숨긴다(MEG-396).
const hinted = (text: string, here: boolean) =>
  Decoration.line({ class: here ? 'cm-lp-hinted cm-lp-hinted-here' : 'cm-lp-hinted', attributes: { 'data-hint': text } })
// 제목 크기는 학습자 렌더러와 같다(# 20px, ## 18px, ### 이하 16px).
const HEADING: Record<string, number> = { ATXHeading1: 1, ATXHeading2: 2, ATXHeading3: 3, ATXHeading4: 3, ATXHeading5: 3, ATXHeading6: 3 }
const INLINE: Record<string, string> = { StrongEmphasis: 'cm-lp-strong', Emphasis: 'cm-lp-em', Strikethrough: 'cm-lp-strike', InlineCode: 'cm-lp-code', Link: 'cm-lp-link' }
const INLINE_MARKS = new Set(['EmphasisMark', 'CodeMark', 'StrikethroughMark', 'LinkMark'])

function cursorLines(state: EditorState): Set<number> {
  const lines = new Set<number>()
  for (const range of state.selection.ranges) {
    const a = state.doc.lineAt(range.from).number
    const b = state.doc.lineAt(range.to).number
    for (let n = a; n <= b; n += 1) lines.add(n)
  }
  return lines
}

// 하위 번호 글자는 한 덩어리다. 커서가 숨긴 숫자 사이(`1`과 `.`)로 들어가 숫자를 고치지 않게 한다(K-4 결정 ③).
function build(view: EditorView): { decorations: DecorationSet; numbers: DecorationSet } {
  const { state } = view
  const active = cursorLines(state)
  const onActive = (from: number) => active.has(state.doc.lineAt(from).number)
  const items: Range<Decoration>[] = []
  const numbers: Range<Decoration>[] = []
  const main = state.selection.main
  if (main.empty && view.hasFocus && state.facet(EditorView.editable)) {
    const current = state.doc.lineAt(main.head)
    if (current.length === 0) items.push(hinted(LIVE_MESSAGES.slashHint, true).range(current.from))
  }
  const tree = syntaxTree(state)
  for (const { from, to } of view.visibleRanges) {
    tree.iterate({
      from,
      to,
      enter(node) {
        const name = node.name
        if (name in HEADING) {
          const level = HEADING[name]
          const current = state.doc.lineAt(node.from)
          items.push(line(`cm-lp-h${level}`).range(current.from))
          if (/^#{1,6}\s*$/.test(current.text)) items.push(hinted(LIVE_MESSAGES.headingHint(level), onActive(node.from)).range(current.from))
        } else if (name === 'HeaderMark' || name === 'QuoteMark') {
          // 뒤 띄어쓰기까지 숨긴다. `>글자`처럼 띄어쓰기가 없으면 기호만 숨긴다(글자를 숨기지 않게).
          const end = state.doc.sliceString(node.to, node.to + 1) === ' ' ? node.to + 1 : node.to
          if (end > node.from) items.push(hide.range(node.from, end))
        } else if (name in INLINE) {
          if (node.to > node.from) items.push(mark(INLINE[name]).range(node.from, node.to))
        } else if (INLINE_MARKS.has(name)) {
          if (node.to > node.from) items.push((onActive(node.from) ? mark('cm-lp-mark') : hide).range(node.from, node.to))
        } else if (name === 'URL' && node.node.parent?.name === 'Link') {
          if (!onActive(node.from) && node.to > node.from) items.push(hide.range(node.from, node.to))
        } else if (name === 'Blockquote' || name === 'FencedCode' || name === 'Table') {
          const cls = name === 'Blockquote' ? 'cm-lp-quote' : name === 'Table' ? 'cm-lp-table' : 'cm-lp-codeblock'
          for (let pos = node.from; pos <= node.to; ) {
            const current = state.doc.lineAt(pos)
            items.push(line(cls).range(current.from))
            pos = current.to + 1
          }
          if (name === 'FencedCode') {
            // 울타리 코드 블록이면 여는 줄 끝에 언어 칩을 단다. Mermaid는 그림 블록이라 언어를 바꾸지 않는다.
            const open = state.doc.lineAt(node.from)
            const infoNode = node.node.getChild('CodeInfo')
            const info = infoNode ? state.sliceDoc(infoNode.from, infoNode.to).trim() : ''
            // 커서가 여는 줄에 있으면 숨긴다(언어를 직접 치는 중이고, 커서 옆 요소는 Firefox에서 글자를 놓치게 한다).
            if (info.toLowerCase() !== 'mermaid' && !onActive(open.from)) {
              items.push(Decoration.widget({ widget: new LangChipWidget(chipName(info), open.from), side: 1 }).range(open.to))
            }
          }
          if (name !== 'Blockquote') return false
        } else if (name === 'HorizontalRule') {
          if (!onActive(node.from)) items.push(line('cm-lp-hr').range(state.doc.lineAt(node.from).from))
        } else if (name === 'TaskMarker') {
          const checked = /x/i.test(state.doc.sliceString(node.from, node.to))
          items.push(Decoration.replace({ widget: new CheckWidget(checked, node.from, state.facet(EditorView.editable)) }).range(node.from, node.to))
          if (checked) {
            const current = state.doc.lineAt(node.from)
            if (node.to + 1 < current.to) items.push(mark('cm-lp-done').range(node.to + 1, current.to))
          }
        } else if (name === 'ListMark') {
          const text = state.doc.sliceString(node.from, node.to)
          const after = state.doc.sliceString(node.to, node.to + 4)
          const dash = text === '-' || text === '*' || text === '+'
          // 할 일의 `- `는 체크박스로 대신하니 숨긴다. 번호 할 일(`1. [ ]`)은 번호를 그대로 둔다.
          if (dash && /^ \[[ xX]\]/.test(after)) items.push(hide.range(node.from, node.to + 1))
          else if (dash) items.push(bullet.range(node.from, node.to))
          else {
            // 하위 번호는 커서가 그 줄에 있어도 글자로 둔다(K-4 결정 ③ A). `1)`도 학습자 화면처럼 `a.`로 보인다.
            const label = nestedNumberLabel(state, node.node)
            if (label !== null) {
              const number = Decoration.replace({ widget: new NumberWidget(label) }).range(node.from, node.to)
              items.push(number)
              numbers.push(number)
            }
          }
        }
        return undefined
      },
    })
  }
  // RangeSetBuilder는 정렬된 입력을 받는다. 같은 위치에서는 줄 장식이 앞에 온다(startSide).
  items.sort((a, b) => a.from - b.from || a.value.startSide - b.value.startSide || a.to - b.to)
  const builder = new RangeSetBuilder<Decoration>()
  let lastHideEnd = -1
  for (const item of items) {
    // 숨김끼리 겹치면 CodeMirror가 오류를 내므로 앞 숨김 안에 든 것은 건너뛴다.
    const replacing = (item.value.spec as { widget?: unknown }).widget !== undefined || item.value === hide
    if (replacing && item.from < lastHideEnd && item.to > item.from) continue
    builder.add(item.from, item.to, item.value)
    if (replacing && item.to > item.from) lastHideEnd = Math.max(lastHideEnd, item.to)
  }
  return { decorations: builder.finish(), numbers: Decoration.set(numbers, true) }
}

const livePlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet
    numbers: DecorationSet
    pending = false
    constructor(view: EditorView) {
      const built = build(view)
      this.decorations = built.decorations
      this.numbers = built.numbers
    }
    update(update: ViewUpdate) {
      // 조합 중에는 위치만 옮기고 숨김은 그대로 둔다. 조합이 끝나면 compositionend가 다시 그리게 한다.
      if (update.view.composing || update.view.compositionStarted) {
        this.decorations = this.decorations.map(update.changes)
        this.numbers = this.numbers.map(update.changes)
        this.pending = true
        return
      }
      if (this.pending || update.docChanged || update.selectionSet || update.viewportChanged || update.focusChanged || syntaxTree(update.startState) !== syntaxTree(update.state)) {
        this.pending = false
        const built = build(update.view)
        this.decorations = built.decorations
        this.numbers = built.numbers
      }
    }
  },
  {
    decorations: (plugin) => plugin.decorations,
    provide: (plugin) => EditorView.atomicRanges.of((view) => view.plugin(plugin)?.numbers ?? Decoration.none),
  },
)

const redrawAfterComposition = EditorView.domEventHandlers({
  compositionend(_event, view) {
    window.setTimeout(() => {
      if (!view.composing) view.dispatch({})
    }, 0)
    return false
  },
})

// 조합 중에는 줄의 장식을 그대로 두므로 안내 글자(data-hint)가 친 글자와 겹친다(MEG-396).
// 줄은 건드리지 않고 편집기 바깥 요소의 클래스만 바꿔 CSS로 숨긴다. 장식이 낡은 동안(pending)만 붙고, 다시 그리면 떨어진다.
const composingClass = EditorView.editorAttributes.of((view) => (view.plugin(livePlugin)?.pending ? { class: 'cm-lp-composing' } : null))

// 커서가 숨긴 줄 기호 앞으로 가지 않게 한다. 줄 처음에 친 글자가 기호 뒤에 들어가야 서식이 깨지지 않는다.
// 기호 바로 뒤에서 왼쪽 방향키를 한 번 누를 때만 윗줄 끝으로 넘어가고, Home·클릭 등은 기호 뒤로 보낸다.
const caretGuard = EditorState.transactionFilter.of((tr) => {
  if (!tr.selection) return tr
  const { state } = tr
  const { selection } = state
  if (selection.ranges.length !== 1 || !selection.main.empty) return tr
  const head = selection.main.head
  const current = state.doc.lineAt(head)
  const end = hiddenPrefixEnd(state, current.from, current.text)
  if (end === null || head >= end) return tr
  const old = tr.startState.selection.main.head
  const stepLeft = !tr.docChanged && old === end && head === end - 1
  const target = stepLeft && current.number > 1 ? current.from - 1 : end
  return [tr, { selection: EditorSelection.cursor(target), sequential: true }]
})

export function livePreview(): Extension {
  return [livePlugin, redrawAfterComposition, composingClass, caretGuard]
}
