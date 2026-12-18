// 글자를 고르면 뜨는 서식 메뉴(MEG-322, 캔버스 Version 174 F5-1b-v3-select-*). 서식 버튼 줄을 없앤 대신이다.
// 윗줄: 줄 종류 바꾸기(텍스트·제목 1~3·글머리·번호·할 일·인용), 아랫줄: 굵게·기울임·취소선·인라인 코드·링크.
// 메뉴를 눌러도 선택이 풀리지 않게 mousedown 기본 동작을 막는다. 키보드는 지금처럼 단축키(Ctrl/Cmd+B 등)로 쓴다.
import { Facet, StateField } from '@codemirror/state'
import type { EditorState, Extension } from '@codemirror/state'
import { EditorView, showTooltip } from '@codemirror/view'
import { syntaxTree } from '@codemirror/language'
import type { Tooltip, TooltipView, ViewUpdate } from '@codemirror/view'
import { LINE_TYPES, currentLineType, isWrapped } from './textCommands.ts'
import type { CommandId, LineType, TextState } from './textCommands.ts'

export const SELECTION_MESSAGES = {
  menu: '고른 글자 서식',
  lineTypes: '줄 종류',
  changeLine: '줄 종류 바꾸기',
  now: '지금',
}

const IS_MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.userAgent)
const MOD = IS_MAC ? 'Cmd' : 'Ctrl'

type InlineId = 'bold' | 'italic' | 'strike' | 'code' | 'link'
const INLINE: ReadonlyArray<{ id: InlineId; label: string; keys: string; glyph: string }> = [
  { id: 'bold', label: '굵게', keys: `${MOD}+B`, glyph: '<b>B</b>' },
  { id: 'italic', label: '기울임', keys: `${MOD}+I`, glyph: '<i style="font-family: Georgia, serif">I</i>' },
  { id: 'strike', label: '취소선', keys: `${MOD}+Shift+S`, glyph: '<s>S</s>' },
  { id: 'code', label: '인라인 코드', keys: `${MOD}+E`, glyph: '<span class="cm-lp-selmono">&lt;/&gt;</span>' },
  {
    id: 'link',
    label: '링크',
    keys: `${MOD}+K`,
    glyph: '<svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13a5 5 0 0 0 7 0l3-3a5 5 0 0 0-7-7l-1 1"></path><path d="M14 11a5 5 0 0 0-7 0l-3 3a5 5 0 0 0 7 7l1-1"></path></svg>',
  },
]
const CHEVRON = '<svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6l6 6-6 6"></path></svg>'
const CHECK = '<svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12l5 5 9-10"></path></svg>'

export type SelectionHandlers = {
  run: (view: EditorView, id: CommandId) => void
  setLine: (view: EditorView, type: LineType) => void
}

// 줄 종류와 감싼 기호만 보면 되므로 원문 전체가 아니라 고른 줄과 앞뒤 몇 글자만 읽는다(본문은 최대 20만 자).
function textState(state: EditorState): TextState {
  const { main } = state.selection
  const from = Math.max(0, Math.min(state.doc.lineAt(main.from).from, main.from - 3))
  const to = Math.min(state.doc.length, Math.max(state.doc.lineAt(main.to).to, main.to + 3))
  return { value: state.sliceDoc(from, to), start: main.from - from, end: main.to - from }
}

// 고른 범위가 울타리 코드 블록에 닿는지. 코드 안에서는 서식이 뜻이 없고, 줄 종류를 바꾸면 블록이 깨진다.
function touchesCode(state: EditorState, from: number, to: number): boolean {
  let found = false
  syntaxTree(state).iterate({
    from,
    to,
    enter: (node) => {
      if (node.name === 'FencedCode') found = true
      return !found
    },
  })
  return found
}

// 툴팁이 같은 메뉴인지 CodeMirror가 create 함수로 판정하므로 한 함수를 쓴다(선택이 바뀔 때마다 새로 그리지 않게).
const createTip = (view: EditorView) => createMenu(view)

function menuFor(state: EditorState): readonly Tooltip[] {
  const { main } = state.selection
  if (main.empty || !state.facet(EditorView.editable) || touchesCode(state, main.from, main.to)) return []
  return [{ pos: main.from, end: main.to, above: true, strictSide: false, arrow: false, create: createTip }]
}

const handlersFacet = Facet.define<SelectionHandlers, SelectionHandlers | null>({ combine: (values) => values[0] ?? null })

function createMenu(view: EditorView): TooltipView {
  const dom = document.createElement('div')
  dom.className = 'cm-lp-selmenu'
  dom.setAttribute('role', 'toolbar')
  dom.setAttribute('aria-label', SELECTION_MESSAGES.menu)
  // 메뉴를 눌러도 편집 칸 선택이 풀리지 않게 한다.
  dom.addEventListener('mousedown', (event) => event.preventDefault())

  const lineButton = document.createElement('button')
  lineButton.type = 'button'
  lineButton.className = 'cm-lp-selblk'
  lineButton.setAttribute('aria-haspopup', 'menu')
  lineButton.setAttribute('aria-expanded', 'false')

  const list = document.createElement('ul')
  list.className = 'cm-lp-sellist'
  list.setAttribute('role', 'menu')
  list.setAttribute('aria-label', SELECTION_MESSAGES.lineTypes)
  list.hidden = true

  const sep = document.createElement('div')
  sep.className = 'cm-lp-selsep'
  sep.setAttribute('aria-hidden', 'true')

  const row = document.createElement('div')
  row.className = 'cm-lp-selrow'
  const inlineButtons = INLINE.map((item) => {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'cm-lp-selic'
    button.innerHTML = item.glyph
    button.setAttribute('aria-label', `${item.label} (${item.keys})`)
    button.title = `${item.label} (${item.keys})`
    button.addEventListener('click', () => view.state.facet(handlersFacet)?.run(view, item.id))
    row.append(button)
    return { item, button }
  })

  // 줄 종류 항목은 한 번만 만들고, 그릴 때는 상태만 바꾼다(다시 만들면 키보드 포커스가 빠진다).
  const options = LINE_TYPES.map((type) => {
    const option = document.createElement('li')
    option.setAttribute('role', 'menuitemradio')
    option.tabIndex = -1
    option.className = 'cm-lp-selopt'
    option.addEventListener('click', () => {
      closeList()
      view.state.facet(handlersFacet)?.setLine(view, type.id)
    })
    // 키보드: 위·아래로 옮기고 Enter·Space로 고르며 Esc로 닫는다.
    option.addEventListener('keydown', (event) => {
      const all = Array.from(list.querySelectorAll<HTMLElement>('[role="menuitemradio"]'))
      const index = all.indexOf(option)
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        const step = event.key === 'ArrowDown' ? 1 : -1
        all[(index + step + all.length) % all.length]?.focus()
      } else if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault()
        option.click()
      } else if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        closeList()
        lineButton.focus()
      }
    })
    list.append(option)
    return { type, option }
  })
  let shown: string | null = null

  const render = (state: EditorState) => {
    const text = textState(state)
    const current = currentLineType(text)
    if (current !== shown) {
      shown = current
      const label = LINE_TYPES.find((type) => type.id === current)?.label ?? ''
      lineButton.innerHTML = `<span>${label}</span><span class="cm-lp-selhint">${SELECTION_MESSAGES.changeLine}${CHEVRON}</span>`
      for (const { type, option } of options) {
        option.setAttribute('aria-checked', String(type.id === current))
        option.innerHTML = `<span>${type.label}</span>` + (type.id === current ? `<span class="cm-lp-selnow">${CHECK}${SELECTION_MESSAGES.now}</span>` : `<span class="cm-lp-selkey">${type.key}</span>`)
      }
    }
    for (const { item, button } of inlineButtons) {
      const pressed = item.id === 'link' ? false : isWrapped(text, item.id)
      if (item.id !== 'link') button.setAttribute('aria-pressed', String(pressed))
    }
    // 한글 조합 중에는 메뉴를 숨긴다(조합 중 화면을 바꾸지 않는다).
    dom.style.visibility = view.composing ? 'hidden' : ''
  }

  const closeList = () => {
    list.hidden = true
    lineButton.setAttribute('aria-expanded', 'false')
  }
  lineButton.addEventListener('click', (event) => {
    list.hidden = !list.hidden
    lineButton.setAttribute('aria-expanded', String(!list.hidden))
    // 키보드로 열었으면(detail 0) 지금 줄 종류 항목으로 포커스를 옮긴다.
    if (!list.hidden && event.detail === 0) list.querySelector<HTMLElement>('[aria-checked="true"]')?.focus()
  })

  dom.append(lineButton, list, sep, row)
  render(view.state)
  return {
    dom,
    update(update: ViewUpdate) {
      if (update.docChanged || update.selectionSet) closeList()
      render(update.state)
    },
  }
}

const menuField = StateField.define<readonly Tooltip[]>({
  create: menuFor,
  update(tooltips, tr) {
    if (!tr.docChanged && !tr.selection) return tooltips
    return menuFor(tr.state)
  },
  provide: (field) => showTooltip.computeN([field], (state) => state.field(field)),
})

export function selectionMenu(next: SelectionHandlers): Extension {
  return [handlersFacet.of(next), menuField]
}
