// 편집 칸 안의 표(MEG-434, PRD v0.4 4.2~4.6절). 표를 그리고, 누른 칸에만 일반 입력 칸(textarea)을 띄운다.
// - 원문을 바꾸는 계산은 tableSource.ts가 한다. 칸을 떠날 때 그 칸의 글자만 편집 하나로 넣는다(되돌리기 한 번).
// - 떠나기 전에도 pendingText()가 쓰고 있는 글자까지 담은 원문을 돌려주므로 저장과 초안에서 빠지지 않는다.
// - 한글을 조합하는 동안에는 칸을 옮기거나 다시 그리지 않는다(settle).
import { Annotation, EditorSelection, EditorState, Prec, StateEffect, StateField, Transaction } from '@codemirror/state'
import type { Extension, Range, TransactionSpec } from '@codemirror/state'
import { Decoration, EditorView, WidgetType, keymap } from '@codemirror/view'
import type { DecorationSet } from '@codemirror/view'
import { isolateHistory, redo, redoDepth, undo } from '@codemirror/commands'
import { ensureSyntaxTree, syntaxTree } from '@codemirror/language'
import { MIN_COLUMN, fitShares } from '../../notes/tableCells.ts'
import { drawCell } from './cellView.ts'
import { markdownFromHtml } from './tableHtml.ts'
import { addColumn, addRow, alignOf, deleteColumn, deleteRow, editCell, rawCell, readTable, resetShares, setAlign, setShares, showCell, tableCounts } from './tableSource.ts'
import type { Change, Table } from './tableSource.ts'
import { TABLE_MESSAGES, TableTools } from './tableTools.ts'
import type { Action, ToolState } from './tableTools.ts'
import { insertBlock, runCommand, toEdit } from './textCommands.ts'
import type { CommandId } from './textCommands.ts'

// from·to는 본문에서 표가 차지하는 줄의 처음과 끝이다.
type Placed = { from: number; to: number; table: Table }
type Field = { tables: Placed[]; raw: number | null; deco: DecorationSet; widgets: DecorationSet }
type Active = { at: number; row: number; col: number; ta: HTMLTextAreaElement; original: string; last: string; box: Box }
type Lock = { shares: number[]; width: number }
type Box = { dom: HTMLElement; scroll: HTMLElement; grid: HTMLElement; table: HTMLTableElement; source: Table; lock: Lock | null; drag: number[] | null; tools: TableTools }

export type TableHost = {
  maxLength: () => number
  tooLong: () => void
  // 칸의 글자가 바뀌었다. pendingText()를 바깥에 알린다.
  changed: () => void
  notice: (text: string) => void
  announce: (text: string) => void
  // 위에 붙어 있는 저장 막대의 높이
  barHeight: () => number
}

// 표 부품이 스스로 만든 편집. 표 원문을 지키는 검사를 건너뛴다.
const mine = Annotation.define<boolean>()
const showRaw = StateEffect.define<number | null>()
const PRINTABLE = /^(Key|Digit|Numpad|Minus|Equal|Bracket|Semicolon|Quote|Backquote|Backslash|Comma|Period|Slash|Space|Intl)/
const SHORTCUTS: Record<string, CommandId> = { KeyB: 'bold', KeyI: 'italic', KeyE: 'code', KeyK: 'link', KeyS: 'strike' }
const WIDTH_STEP = 0.05
const ARROWS = '<svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 8l-4 4 4 4M16 8l4 4-4 4M4 12h16"></path></svg>'

const isWide = () => window.matchMedia('(min-width: 768px)').matches
const div = (className: string) => Object.assign(document.createElement('div'), { className })

class TableWidget extends WidgetType {
  readonly table: Table
  readonly ui: TableEditor
  constructor(table: Table, ui: TableEditor) {
    super()
    this.table = table
    this.ui = ui
  }
  eq(other: TableWidget) {
    return other.table.source === this.table.source
  }
  toDOM() {
    return this.ui.create(this.table)
  }
  updateDOM(dom: HTMLElement) {
    return this.ui.redraw(dom, this.table)
  }
  destroy(dom: HTMLElement) {
    this.ui.removed(dom)
  }
  ignoreEvent() {
    return true
  }
}

// 원문으로 보이는 표 위의 이름표. 고칠 수 있는 표면 「표로 보기」가 붙는다.
class TagWidget extends WidgetType {
  readonly back: boolean
  readonly ui: TableEditor
  constructor(back: boolean, ui: TableEditor) {
    super()
    this.back = back
    this.ui = ui
  }
  eq(other: TagWidget) {
    return other.back === this.back
  }
  toDOM() {
    const dom = div('cm-lp-tabletag')
    dom.append(Object.assign(document.createElement('span'), { textContent: this.back ? TABLE_MESSAGES.editingSource : TABLE_MESSAGES.uneditable }))
    if (this.back) {
      const button = Object.assign(document.createElement('button'), { type: 'button', textContent: TABLE_MESSAGES.backToTable })
      button.addEventListener('mousedown', (event) => event.preventDefault())
      button.addEventListener('click', () => this.ui.closeSource())
      dom.append(button)
    }
    return dom
  }
  ignoreEvent() {
    return true
  }
}

// 표의 맨 앞에 글자를 넣어도 표의 시작은 그 줄의 처음이다.
const lineStart = (state: EditorState, pos: number) => state.doc.lineAt(pos).from

export class TableEditor {
  private view!: EditorView
  private active: Active | null = null
  private composing = false
  private pending: (() => void) | null = null
  // 조합을 확정한 키. 같은 누름이 조합 뒤에 한 번 더 오면(Mac 등) 버린다.
  private held = ''
  private tabDown = false
  private breaking = false
  private readonly boxes = new WeakMap<HTMLElement, Box>()
  private readonly drawn = new WeakMap<HTMLElement, string>()
  private readonly sizes = new ResizeObserver((entries) => {
    for (const { target } of entries) {
      const box = this.boxes.get(target.closest<HTMLElement>('.cm-lp-tablebox')!)
      if (box) this.layout(box)
    }
  })
  private readonly field: StateField<Field>
  private readonly host: TableHost
  readonly extension: Extension

  constructor(host: TableHost) {
    this.host = host
    this.field = StateField.define<Field>({
      create: (state) => this.build(state, null),
      update: (value, tr) => {
        let raw = value.raw === null ? null : lineStart(tr.state, tr.changes.mapPos(value.raw, 1))
        for (const effect of tr.effects) if (effect.is(showRaw)) raw = effect.value
        if (raw !== null) {
          // 커서가 표를 떠나면 다시 표로 보인다.
          const { head } = tr.state.selection.main
          const end = this.tableEnd(tr.state, raw)
          if (head < raw || head > end) raw = null
        }
        if (!tr.docChanged && raw === value.raw && syntaxTree(tr.startState) === syntaxTree(tr.state)) return value
        return this.build(tr.state, raw)
      },
      provide: (field) => [
        EditorView.decorations.from(field, (value) => value.deco),
        EditorView.atomicRanges.of((view) => view.state.field(field).widgets),
      ],
    })
    const step = (down: boolean) => (view: EditorView) => {
      const { main } = view.state.selection
      if (!main.empty) return false
      const next = view.moveVertically(main, down).head
      const found = view.state.field(this.field).tables.find((t) => (down ? main.head < t.from && next >= t.from : main.head > t.to && next <= t.to))
      return found ? this.open(found, down ? 0 : found.table.rows.length - 1, 0) : false
    }
    this.extension = [
      this.field,
      Prec.high(keymap.of([{ key: 'ArrowDown', run: step(true) }, { key: 'ArrowUp', run: step(false) }])),
      EditorState.transactionFilter.of((tr) => this.guard(tr)),
      EditorView.domEventHandlers({
        keydown: (event, view) => this.beforeTyping(event, view),
        paste: (event, view) => this.pasteTable(event, view),
        focus: () => {
          window.setTimeout(() => this.follow(), 0)
          return false
        },
      }),
      EditorView.updateListener.of((update) => {
        if (this.active) {
          this.active.at = lineStart(update.state, update.changes.mapPos(this.active.at, 1))
          this.active.ta.readOnly = !update.state.facet(EditorView.editable)
        }
        if (update.selectionSet || update.docChanged) queueMicrotask(() => this.follow())
      }),
    ]
  }

  attach(view: EditorView): () => void {
    this.view = view
    const down = (event: KeyboardEvent) => {
      if (event.code === 'Tab') this.tabDown = true
    }
    const up = (event: KeyboardEvent) => {
      this.held = ''
      if (event.code === 'Tab') this.tabDown = false
    }
    const reset = () => {
      this.held = ''
      this.tabDown = false
    }
    document.addEventListener('keydown', down, true)
    document.addEventListener('keyup', up, true)
    window.addEventListener('blur', reset)
    return () => {
      document.removeEventListener('keydown', down, true)
      document.removeEventListener('keyup', up, true)
      window.removeEventListener('blur', reset)
      this.sizes.disconnect()
      this.active = null
    }
  }

  // ── 바깥(LiveEditor)이 쓰는 것 ──

  // 쓰고 있는 칸의 글자까지 담은 원문
  pendingText(): string {
    const doc = this.view.state.doc.toString()
    const change = this.active && this.changeOf(this.active)
    return change ? doc.slice(0, change.from) + change.insert + doc.slice(change.to) : doc
  }

  // 바깥에서 본문을 통째로 바꾸기 직전에 부른다. 쓰던 칸은 적용하지 않고 버린다.
  drop() {
    const cell = this.active
    this.active = null
    this.pending = null
    this.composing = false
    if (!cell) return
    this.closeTools(cell.box)
    this.redraw(cell.box.dom, cell.box.source)
  }

  // 쓰던 칸을 적용하고 닫는다.
  // edge는 칸의 글자와 한 번에 되돌아가게 함께 넣을 줄바꿈이다.
  leave(edge?: Change) {
    const cell = this.active
    if (!cell) return
    this.active = null
    this.closeTools(cell.box)
    this.apply(cell, edge)
  }

  // 조합 중이면 글자를 확정한 뒤 run을 부른다.
  settle(run: () => void, blur = true) {
    if (!this.composing) return run()
    this.pending = run
    if (blur) this.active?.ta.blur()
    // 조합이 끝났다는 알림이 오지 않아도 멈추지 않게 한다.
    window.setTimeout(() => {
      if (this.pending === run) this.flush()
    }, 300)
  }

  private flush() {
    this.composing = false
    const run = this.pending
    this.pending = null
    run?.()
  }

  // ── 표 찾기와 원문 지키기 ──

  // 원문 보기에서 고치는 범위의 끝. 고치는 동안 잠시 표가 아니어도 이어진 줄이면 원문 보기를 지킨다.
  private tableEnd(state: EditorState, from: number): number {
    let line = state.doc.lineAt(from)
    while (line.number < state.doc.lines && state.doc.line(line.number + 1).text.trim() !== '') line = state.doc.line(line.number + 1)
    return line.to
  }

  private build(state: EditorState, raw: number | null): Field {
    const tables: Placed[] = []
    const widgets: Range<Decoration>[] = []
    const marks: Range<Decoration>[] = []
    // 맨 바깥의 표만 다룬다. 목록과 인용 안의 표는 원문으로 고친다(R13).
    for (let node = (ensureSyntaxTree(state, state.doc.length, 100) ?? syntaxTree(state)).topNode.firstChild; node; node = node.nextSibling) {
      if (node.name !== 'Table') continue
      const { from } = state.doc.lineAt(node.from)
      const { to } = state.doc.lineAt(node.to)
      const table = readTable(state.sliceDoc(from, to))
      if (table && raw !== from) {
        tables.push({ from, to, table })
        widgets.push(Decoration.replace({ block: true, widget: new TableWidget(table, this) }).range(from, to))
        continue
      }
      marks.push(Decoration.widget({ block: true, side: -1, widget: new TagWidget(raw === from, this) }).range(from))
      for (let pos = from; pos <= to; pos = state.doc.lineAt(pos).to + 1) marks.push(Decoration.line({ class: 'cm-lp-rawtable' }).range(pos))
    }
    return { tables, raw, deco: Decoration.set([...widgets, ...marks], true), widgets: Decoration.set(widgets) }
  }

  // 사람이 한 편집이 표 원문의 일부만 지우거나, 표 바로 아래 줄에 글을 붙여 행으로 만들지 않게 한다.
  private guard(tr: Transaction): Transaction | readonly TransactionSpec[] {
    if (!tr.docChanged || tr.annotation(mine) || !tr.annotation(Transaction.userEvent) || tr.isUserEvent('undo') || tr.isUserEvent('redo')) return tr
    const before = tr.startState
    let broken = false
    let below = -1
    for (const { from, to } of before.field(this.field).tables) {
      let whole = false
      tr.changes.iterChangedRanges((a, b) => {
        if (a <= from && b >= to) whole = true
        else if (a <= to && b >= from) broken = true
      })
      if (whole || broken || to === before.doc.length) continue
      const end = tr.changes.mapPos(to, -1)
      if (end === tr.newDoc.length) continue
      if (before.doc.lineAt(to + 1).text.trim() === '' && tr.newDoc.lineAt(end + 1).text.trim() !== '') below = end + 1
    }
    if (broken) return []
    if (below < 0) return tr
    return tr.isUserEvent('input') ? [tr, { changes: { from: below, insert: '\n' }, sequential: true }] : []
  }

  // 표 바로 다음 빈 줄에 글을 쓰면 표의 행이 된다. 글자가 들어오기 전(조합 시작 전)에 빈 줄을 하나 더 둔다.
  private beforeTyping(event: KeyboardEvent, view: EditorView): boolean {
    // 마지막 칸에서 나온 Tab을 누르고 있어도 편집기 밖으로 나가지 않는다.
    if (event.code === 'Tab' && this.held === 'Tab') {
      event.preventDefault()
      return true
    }
    if (!(PRINTABLE.test(event.code) || event.key === 'Unidentified') || event.ctrlKey || event.metaKey || event.altKey) return false
    const { main } = view.state.selection
    if (!main.empty || !view.state.facet(EditorView.editable)) return false
    const line = view.state.doc.lineAt(main.head)
    if (line.text !== '' || !view.state.field(this.field).tables.some((t) => t.to + 1 === line.from)) return false
    view.dispatch({ changes: { from: main.head, insert: '\n' }, selection: { anchor: main.head + 1 }, annotations: mine.of(true), userEvent: 'input.type' })
    return false
  }

  private pasteTable(event: ClipboardEvent, view: EditorView): boolean {
    const { state } = view
    if (!state.facet(EditorView.editable) || state.field(this.field).raw !== null) return false
    const { main } = state.selection
    for (let node: { name: string; parent: unknown } | null = syntaxTree(state).resolveInner(main.from, -1); node; node = node.parent as typeof node) {
      if (node.name === 'FencedCode' || node.name === 'CodeBlock') return false
    }
    const block = markdownFromHtml(event.clipboardData?.getData('text/html') ?? '')
    if (!block) return false
    event.preventDefault()
    const value = state.doc.toString()
    const next = insertBlock({ value, start: main.from, end: main.to }, main.from, main.to, block, block.length)
    const edit = toEdit(value, next)
    view.dispatch({
      changes: { from: edit.from, to: edit.to, insert: edit.insert },
      selection: EditorSelection.cursor(next.start),
      userEvent: 'input.paste',
      annotations: isolateHistory.of('full'),
      scrollIntoView: true,
    })
    return true
  }

  private tableAt(at: number): Placed | null {
    return this.view.state.field(this.field).tables.find((t) => at >= t.from && at <= t.to) ?? null
  }

  private boxOf(placed: Placed): Box | null {
    for (const dom of this.view.contentDOM.querySelectorAll<HTMLElement>('.cm-lp-tablebox')) {
      if (this.view.posAtDOM(dom) === placed.from) return this.boxes.get(dom) ?? null
    }
    return null
  }

  // 본문 커서가 표 원문 안에 있으면(방향키, 되돌리기, `/표`) 그 칸을 연다. 커서가 보이지 않는 곳에 남지 않게 한다.
  private follow(force = false) {
    if (this.active || !(force || this.view.hasFocus)) return
    const { from, to } = this.view.state.selection.main
    const placed = this.tableAt(from)
    if (!placed || to > placed.to || (from === placed.from && to === placed.to)) {
      if (force) this.view.focus()
      return
    }
    const { rows } = placed.table
    let row = rows.findIndex((r) => from - placed.from <= r.to)
    if (row < 0) row = rows.length - 1
    const cells = rows[row].cells
    let col = cells.findIndex((c) => from - placed.from <= c.to)
    if (col < 0) col = cells.length - 1
    const cell = cells[col]
    const inside = from < to && from - placed.from >= cell.from && to - placed.from <= cell.to && !/[\\<]/.test(rawCell(placed.table, row, col))
    if (from < to && !inside) return
    this.open(placed, row, col, inside ? [from - placed.from - cell.from, to - placed.from - cell.from] : undefined)
  }

  // ── 그리기 ──

  create(table: Table): HTMLElement {
    const dom = div('cm-lp-tablebox')
    const scroll = div('cm-lp-tablescroll')
    const grid = div('cm-lp-tablegrid')
    const element = document.createElement('table')
    const tools = new TableTools(() => this.toolState(), (action) => this.run(action), () => this.active?.ta.focus())
    const box: Box = { dom, scroll, grid, table: element, source: table, lock: null, drag: null, tools }
    grid.append(element, this.addButton(box, 'row'))
    scroll.append(grid)
    dom.append(scroll, this.addButton(box, 'column'))
    dom.addEventListener('mousedown', (event) => this.press(event, box))
    // 도구나 칸에서 표 밖으로 포커스가 나가면 쓰던 칸을 적용한다.
    dom.addEventListener('focusout', () => {
      if (this.pending) return
      window.setTimeout(() => {
        if (this.active?.box === box && !this.pending && document.hasFocus() && !box.dom.contains(document.activeElement)) this.leave()
      }, 0)
    })
    this.boxes.set(dom, box)
    this.sizes.observe(scroll)
    this.redraw(dom, table)
    return dom
  }

  removed(dom: HTMLElement) {
    const box = this.boxes.get(dom)
    if (box) this.sizes.unobserve(box.scroll)
    // 화면 밖으로 멀리 나가 표가 지워지면 쓰던 칸을 적용한다.
    window.setTimeout(() => {
      if (this.active && !this.active.ta.isConnected) this.leave()
    }, 0)
  }

  // 표를 새로 만들지 않고 달라진 칸만 바꾼다. 쓰고 있는 칸은 건드리지 않는다.
  redraw(dom: HTMLElement, table: Table): boolean {
    const box = this.boxes.get(dom)
    if (!box) return false
    box.source = table
    const element = box.table
    while (element.rows.length > table.rows.length) element.deleteRow(-1)
    table.rows.forEach((_, r) => {
      const tr = element.rows[r] ?? element.insertRow()
      while (tr.cells.length > table.cols) tr.deleteCell(-1)
      for (let c = 0; c < table.cols; c += 1) {
        const td = tr.cells[c] ?? tr.appendChild(document.createElement(r === 0 ? 'th' : 'td'))
        td.style.textAlign = alignOf(table, c)
        if (this.active && td.contains(this.active.ta)) continue
        const raw = rawCell(table, r, c)
        if (this.drawn.get(td) === raw) continue
        this.drawn.set(td, raw)
        drawCell(td, raw)
      }
    })
    if (box.lock && box.lock.shares.length !== table.cols) box.lock = null
    this.layout(box)
    return true
  }

  // 지금 보이는 너비의 비율. 너비를 정하지 않았고 고정하지도 않은 표는 null이다(글 길이에 맞춘다).
  private shares(box: Box): number[] | null {
    if (box.drag) return box.drag
    const counts = isWide() ? tableCounts(box.source) : null
    return counts ? fitShares(counts, this.room(box)) : (box.lock?.shares ?? null)
  }

  private room(box: Box) {
    return Math.max(box.scroll.clientWidth || 640, box.source.cols * MIN_COLUMN)
  }

  private layout(box: Box) {
    const shares = this.shares(box)
    const { table, grid } = box
    let group = table.querySelector('colgroup')
    table.classList.toggle('cm-lp-tablefixed', shares !== null)
    if (!shares) {
      group?.remove()
      grid.style.minWidth = ''
    } else {
      group ??= table.insertBefore(document.createElement('colgroup'), table.firstChild)
      group.replaceChildren(...shares.map((share) => {
        const col = document.createElement('col')
        col.style.width = `${share * 100}%`
        return col
      }))
      grid.style.minWidth = isWide() ? `${Math.floor(MIN_COLUMN / Math.min(...shares))}px` : `${box.lock?.width ?? 0}px`
    }
    const bars = [...grid.querySelectorAll<HTMLElement>('.cm-lp-tableline')]
    bars.splice(box.source.cols - 1).forEach((bar) => bar.remove())
    const cells = [...(table.rows[0]?.cells ?? [])]
    const total = table.offsetWidth
    let left = 0
    for (let col = 0; col < box.source.cols - 1; col += 1) {
      left += shares ? shares[col] * 100 : total ? (cells[col].offsetWidth / total) * 100 : 100 / box.source.cols
      const bar = bars[col] ?? grid.appendChild(this.line(box, col))
      bar.style.left = `${left}%`
    }
    if (this.active?.box === box) this.fit(this.active.ta)
  }

  // 지금 보이는 너비를 고정한다. 입력 칸이나 쓰는 글이 열을 밀지 않게, 칸을 열기 전에 부른다(R23-1).
  private hold(box: Box) {
    if (this.shares(box)) return
    const width = box.table.getBoundingClientRect().width
    if (!width) return
    box.lock = { shares: [...box.table.rows[0].cells].map((cell) => cell.getBoundingClientRect().width / width), width }
    this.layout(box)
  }

  // 열 사이의 선. 끌면 옆 열과 너비를 나누고 표 전체 너비는 그대로다(R23-2). 놓을 때 편집 하나로 적는다.
  private line(box: Box, col: number): HTMLElement {
    const line = div('cm-lp-tableline')
    line.setAttribute('aria-hidden', 'true')
    line.innerHTML = `<span>${ARROWS}</span>`
    line.addEventListener('pointerdown', (event) => {
      if (event.button !== 0 || !this.view.state.facet(EditorView.editable)) return
      this.hold(box)
      const base = this.shares(box)
      const width = box.table.getBoundingClientRect().width
      if (!base || !width) return
      const start = event.clientX
      let moved = false
      line.setPointerCapture(event.pointerId)
      const move = (next: PointerEvent) => {
        box.drag = shift(base, col, col + 1, (next.clientX - start) / width, MIN_COLUMN / width)
        moved ||= Math.abs(next.clientX - start) > 2
        box.dom.classList.add('cm-lp-tabledragging')
        this.layout(box)
      }
      const end = () => {
        line.removeEventListener('pointermove', move)
        line.removeEventListener('lostpointercapture', end)
        box.dom.classList.remove('cm-lp-tabledragging')
        const { drag } = box
        box.drag = null
        if (drag && moved) this.write(box, drag)
        this.layout(box)
      }
      line.addEventListener('pointermove', move)
      line.addEventListener('lostpointercapture', end)
    })
    return line
  }

  private write(box: Box, shares: number[]) {
    const placed = this.tableAt(this.view.posAtDOM(box.dom))
    if (placed) this.change(placed, setShares(placed.table, shares))
  }

  // 가장자리의 +. 쓰던 칸이 있으면 포커스를 옮기지 않아 한글 조합이 그대로 남는다.
  private addButton(box: Box, kind: 'row' | 'column'): HTMLElement {
    const button = Object.assign(document.createElement('button'), { type: 'button', className: `cm-lp-tableadd cm-lp-tableadd-${kind}`, textContent: '+', tabIndex: -1 })
    button.setAttribute('aria-label', kind === 'row' ? TABLE_MESSAGES.addRow : TABLE_MESSAGES.addColumn)
    button.addEventListener('click', () => {
      const placed = this.tableAt(this.view.posAtDOM(box.dom))
      if (!placed || !this.view.state.facet(EditorView.editable)) return
      const { table } = placed
      const { lock } = box
      if (kind === 'column') this.resizeLock(box, table.cols, true)
      const done = this.change(placed, kind === 'row' ? addRow(table, table.rows.length) : addColumn(table, table.cols))
      if (!done) box.lock = lock
      if (!done || this.active) return
      const now = this.tableAt(placed.from)
      if (now) this.open(now, kind === 'row' ? table.rows.length : 0, kind === 'row' ? 0 : table.cols)
    })
    return button
  }

  // 너비를 정하지 않은 표도 열을 더하거나 지울 때 보이던 비율을 지킨다.
  private resizeLock(box: Box, index: number, add: boolean) {
    if (!box.lock) return
    const { shares } = box.lock
    const next = add ? shares.toSpliced(index, 0, 1 / shares.length) : shares.toSpliced(index, 1)
    const sum = next.reduce((a, b) => a + b, 0)
    box.lock = { ...box.lock, shares: fitShares(next.map((share) => share / sum), Math.max(this.room(box), next.length * MIN_COLUMN)) }
  }

  // ── 칸 고치기 ──

  // 새 칸으로 포커스를 먼저 옮긴 뒤 앞 칸을 적용한다. 휴대폰 자판이 내려갔다 올라오지 않는다.
  private open(placed: Placed, row: number, col: number, select?: [number, number]): boolean {
    const box = this.boxOf(placed)
    const td = box?.table.rows[row]?.cells[col]
    if (!box || !td || !this.view.state.facet(EditorView.editable)) return false
    const before = this.active
    if (before && td.contains(before.ta)) {
      before.ta.focus()
      return true
    }
    this.hold(box)
    const ta = document.createElement('textarea')
    ta.rows = 1
    ta.spellcheck = false
    ta.value = showCell(rawCell(placed.table, row, col))
    ta.setAttribute('aria-label', TABLE_MESSAGES.cell(row + 1, col + 1, row === 0 ? '' : showCell(rawCell(placed.table, 0, col)).replace(/\n/g, ' ')))
    this.active = { at: placed.from, row, col, ta, original: ta.value, last: ta.value, box }
    this.listen(ta)
    this.drawn.delete(td)
    td.replaceChildren(ta)
    ta.focus({ preventScroll: true })
    ta.setSelectionRange(select?.[0] ?? ta.value.length, select?.[1] ?? ta.value.length)
    this.fit(ta)
    if (before) {
      this.closeTools(before.box, before.box === box)
      this.apply(before)
    }
    if (!box.tools.dom.isConnected) box.dom.append(box.tools.dom)
    box.dom.style.setProperty('--cm-lp-top', `${this.host.barHeight() + 4}px`)
    box.dom.classList.add('cm-lp-tableactive')
    ;[...box.table.rows].forEach((tr, r) => tr.classList.toggle('cm-lp-tablerow', r === row))
    ta.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    const now = this.tableAt(this.active.at)
    const line = now?.table.rows[row]
    if (now && line) this.view.dispatch({ selection: EditorSelection.cursor(now.from + (line.cells[col]?.from ?? line.to)) })
    return true
  }

  private closeTools(box: Box, keep = false) {
    box.tools.close()
    if (keep) return
    box.tools.dom.remove()
    box.dom.classList.remove('cm-lp-tableactive')
    for (const tr of box.table.rows) tr.classList.remove('cm-lp-tablerow')
  }

  private changeOf(cell: Active): Change | null {
    const placed = this.tableAt(cell.at)
    if (!placed?.table.rows[cell.row] || cell.ta.value === cell.original) return null
    const change = editCell(placed.table, cell.row, cell.col, cell.ta.value)
    if (placed.table.source.slice(change.from, change.to) === change.insert) return null
    return { from: placed.from + change.from, to: placed.from + change.to, insert: change.insert }
  }

  private apply(cell: Active, edge?: Change) {
    const change = this.changeOf(cell)
    const changes = [edge?.from === 0 ? edge : null, change, edge?.from === 0 ? null : edge].filter((each) => !!each)
    if (changes.length) this.view.dispatch({ changes, userEvent: 'input.table', annotations: [mine.of(true), isolateHistory.of('full')] })
    if (cell.box.dom.isConnected) this.redraw(cell.box.dom, cell.box.source)
  }

  // 표의 구조나 너비를 편집 하나로 바꾼다. 최대 글자 수를 넘으면 아무것도 바꾸지 않고 false다.
  private change(placed: Placed, changes: Change[]): boolean {
    if (!changes.length) return false
    // 쓰고 있는 칸의 글자까지 더해서 본다. 나중에 그 글자가 한도에 막혀 사라지지 않게 한다.
    const grow = changes.reduce((sum, change) => sum + change.insert.length - (change.to - change.from), 0)
    if (grow > 0 && this.pendingText().length + grow > this.host.maxLength()) {
      this.host.tooLong()
      return false
    }
    const before = this.view.state.doc
    this.view.dispatch({
      changes: changes.map((change) => ({ from: placed.from + change.from, to: placed.from + change.to, insert: change.insert })),
      userEvent: 'input.table',
      annotations: [mine.of(true), isolateHistory.of('full')],
    })
    return this.view.state.doc !== before
  }

  // 표에서 나간다. 본문의 맨 끝(맨 앞)이면 이어 쓸 빈 줄을 만든다.
  // Esc(grow=false)는 원문을 바꾸지 않게 표의 반대쪽 줄로 나가고, 본문이 표뿐일 때만 빈 줄을 만든다.
  private exit(before = false, grow = true) {
    const start = this.active && this.tableAt(this.active.at)
    if (!this.active || !start) return this.leave()
    const { at } = this.active
    const { length } = this.view.state.doc
    const edge = before ? start.from === 0 : start.to === length
    const other = before ? start.to < length : start.from > 0
    const room = this.pendingText().length < this.host.maxLength()
    const add = edge && room && (grow || !other)
    this.leave(add ? { from: before ? 0 : length, to: before ? 0 : length, insert: '\n' } : undefined)
    // 맨 앞에 줄바꿈을 넣었으면 표가 한 칸 뒤로 밀렸다.
    const placed = this.tableAt(add && before ? at + 1 : at)
    if (!placed) return
    const up = edge && !add && other ? !before : before
    const pos = up ? placed.from - 1 : placed.to + 1
    if (pos >= 0 && pos <= this.view.state.doc.length) this.view.dispatch({ selection: { anchor: pos }, scrollIntoView: true })
    this.view.focus()
  }

  private move(rows: number, cols: number) {
    const cell = this.active
    const placed = cell && this.tableAt(cell.at)
    if (!cell || !placed) return
    const { table } = placed
    if (rows) return cell.row + rows >= table.rows.length ? this.exit() : cell.row + rows < 0 ? this.exit(true) : void this.open(placed, cell.row + rows, cell.col)
    const index = cell.row * table.cols + cell.col + cols
    if (index < 0) return this.exit(true)
    // 마지막 칸의 Tab은 행을 만들지 않고 표 다음 줄로 나간다(R21).
    if (index >= table.rows.length * table.cols) {
      this.exit()
      if (this.tabDown) this.held = 'Tab'
      return
    }
    this.open(placed, Math.floor(index / table.cols), index % table.cols)
  }

  private press(event: MouseEvent, box: Box) {
    const target = event.target as HTMLElement
    if (!target.closest('.cm-lp-tabletools')) box.tools.close()
    if (target instanceof HTMLTextAreaElement) return
    event.preventDefault()
    const td = target.closest<HTMLTableCellElement>('td,th')
    if (!td || event.button !== 0) return
    const row = (td.parentElement as HTMLTableRowElement).rowIndex
    this.settle(() => {
      const placed = this.tableAt(this.view.posAtDOM(box.dom))
      if (placed) this.open(placed, row, td.cellIndex)
    })
  }

  // 이 칸에서 쓴 것이 있으면 입력 칸의 되돌리기를 그대로 쓰고, 없으면 본문을 되돌린다.
  private history(back: boolean): boolean {
    const cell = this.active
    if (!cell || cell.ta.value !== cell.original || (!back && redoDepth(this.view.state) === 0)) return false
    this.active = null
    this.closeTools(cell.box)
    ;(back ? undo : redo)(this.view)
    // 표 밖의 편집을 되돌리면 표는 그대로라, 쓰던 입력 칸을 직접 치운다.
    this.redraw(cell.box.dom, cell.box.source)
    this.follow(true)
    return true
  }

  private fit(ta: HTMLTextAreaElement) {
    ta.style.height = '0'
    ta.style.height = `${ta.scrollHeight}px`
  }

  // 입력 칸에 글을 넣는다. 브라우저의 입력으로 넣어 칸 안의 되돌리기가 이어진다.
  private insert(ta: HTMLTextAreaElement, text: string) {
    this.breaking = true
    const before = ta.value
    const done = document.execCommand(text ? 'insertText' : 'delete', false, text)
    if (!done && ta.value === before) {
      ta.setRangeText(text, ta.selectionStart, ta.selectionEnd, 'end')
      ta.dispatchEvent(new Event('input'))
    }
    this.breaking = false
  }

  private format(ta: HTMLTextAreaElement, id: CommandId) {
    const before = { value: ta.value, start: ta.selectionStart, end: ta.selectionEnd }
    const edit = toEdit(before.value, runCommand(id, before))
    ta.setSelectionRange(edit.from, edit.to)
    if (edit.from !== edit.to || edit.insert) this.insert(ta, edit.insert)
    ta.setSelectionRange(edit.selectStart, edit.selectEnd)
  }

  private input(cell: Active) {
    const { ta } = cell
    cell.box.tools.close()
    const limit = this.host.maxLength()
    const text = this.pendingText()
    if (!this.composing && text.length > limit && text.length > this.view.state.doc.length) {
      // 넘긴 입력만 되돌린다.
      const at = Math.max(0, ta.selectionEnd - (ta.value.length - cell.last.length))
      ta.value = cell.last
      ta.setSelectionRange(at, at)
      this.host.tooLong()
    } else if (!this.composing) cell.last = ta.value
    // 조합 중에 넘친 글자를 되돌린 때에도 알려야 폼과 초안에 지운 글자가 남지 않는다.
    this.host.changed()
    this.fit(ta)
  }

  private paste(event: ClipboardEvent, ta: HTMLTextAreaElement) {
    const data = event.clipboardData
    if (!data) return
    if (markdownFromHtml(data.getData('text/html'))) {
      event.preventDefault()
      this.host.notice(TABLE_MESSAGES.pastedTable)
      return
    }
    // 엑셀의 칸 하나는 끝에 줄바꿈이 붙어 온다.
    const text = data.getData('text/plain').replace(/\r?\n$/, '')
    if (!/[\r\n]/.test(data.getData('text/plain'))) return
    event.preventDefault()
    this.insert(ta, text.replace(/\s*[\r\n]+\s*/g, ' '))
    if (/[\r\n]/.test(text)) this.host.notice(TABLE_MESSAGES.pastedLines)
  }

  private listen(ta: HTMLTextAreaElement) {
    const current = () => (this.active?.ta === ta ? this.active : null)
    ta.addEventListener('compositionstart', () => {
      this.composing = true
    })
    ta.addEventListener('compositionend', () => {
      this.composing = false
      // 마지막 글자가 입력 칸에 들어온 뒤에 미뤄 둔 일을 한다.
      window.setTimeout(() => {
        const cell = current()
        if (cell && !this.composing) this.input(cell)
        if (this.pending) this.flush()
      }, 0)
    })
    ta.addEventListener('input', () => {
      const cell = current()
      if (cell) this.input(cell)
    })
    ta.addEventListener('paste', (event) => this.paste(event, ta))
    // Enter는 글자만 확정한다. 줄은 Shift+Enter로만 바꾼다(휴대폰 자판과 조합을 확정하는 Enter의 줄바꿈 포함).
    ta.addEventListener('beforeinput', (event) => {
      if (!this.breaking && (event.inputType === 'insertLineBreak' || event.inputType === 'insertParagraph')) event.preventDefault()
    })
    ta.addEventListener('keydown', (event) => this.key(event, ta))
  }

  private key(event: KeyboardEvent, ta: HTMLTextAreaElement) {
    const key = event.code === 'NumpadEnter' ? 'Enter' : event.code || event.key
    const act = (run: () => void) => {
      event.preventDefault()
      run()
    }
    const lineBreak = () => {
      if (!ta.readOnly && this.active?.ta === ta) this.insert(ta, '\n')
    }
    if (event.isComposing || (event.keyCode === 229 && this.composing)) {
      // 글자를 확정하는 Enter·Esc는 칸을 옮기지 않는다. Tab과 Shift+Enter는 확정한 뒤 한 번만 한다.
      const fresh = this.held !== key
      if (key === 'Tab') act(() => fresh && this.settle(() => this.move(0, event.shiftKey ? -1 : 1), false))
      else if (key === 'Enter' && event.shiftKey) act(() => fresh && this.settle(lineBreak, false))
      this.held = key
      return
    }
    if (this.held === key && (key === 'Tab' || key === 'Enter' || key === 'Escape')) return event.preventDefault()
    const mod = event.ctrlKey || event.metaKey
    const { selectionStart: from, selectionEnd: to, value } = ta
    if (key === 'Tab') return act(() => this.move(0, event.shiftKey ? -1 : 1))
    if (key === 'Enter') return act(() => event.shiftKey && !mod && lineBreak())
    if (key === 'Escape') {
      // 마우스로 연 메뉴는 포커스가 칸에 남는다. 메뉴부터 닫고, 한 번 더 누르면 표에서 나간다.
      return act(() => {
        if (!this.active?.box.tools.close()) this.exit(false, false)
      })
    }
    if (key === 'F10' && event.altKey) return act(() => this.active?.box.tools.focus())
    if (mod && (key === 'KeyZ' || key === 'KeyY')) {
      if (this.history(key === 'KeyZ' && !event.shiftKey)) event.preventDefault()
      return
    }
    const command = mod && !event.altKey ? SHORTCUTS[key] : undefined
    if (command && event.shiftKey === (command === 'strike')) return act(() => !ta.readOnly && this.format(ta, command))
    if (mod || event.shiftKey || event.altKey || from !== to) return
    if (key === 'ArrowLeft' && from === 0) return act(() => this.move(0, -1))
    if (key === 'ArrowRight' && from === value.length) return act(() => this.move(0, 1))
    if (key === 'ArrowDown' && from === value.length) return act(() => this.move(1, 0))
    if (key === 'ArrowUp' && from === 0) return act(() => this.move(-1, 0))
  }

  // ── 도구 ──

  private toolState(): ToolState {
    const cell = this.active
    const placed = cell && this.tableAt(cell.at)
    const disabled = new Set<Action>()
    if (!cell || !placed) return { align: 'left', disabled, widths: false }
    const { table } = placed
    if (cell.row === 0) disabled.add('rowAbove').add('deleteRow')
    if (table.cols === 1) disabled.add('deleteColumn')
    if (!this.nudged(cell, 1)) disabled.add('wider')
    if (!this.nudged(cell, -1)) disabled.add('narrower')
    if (!tableCounts(table)) disabled.add('resetWidths')
    return { align: alignOf(table, cell.col), disabled, widths: isWide() && table.cols > 1 }
  }

  // 지금 열을 5% 넓히거나 좁힌 비율. 오른쪽 열과 나누고, 마지막 열은 왼쪽 열과 나눈다. 더 바꿀 수 없으면 null이다.
  private nudged(cell: Active, direction: 1 | -1): number[] | null {
    const base = this.shares(cell.box)
    if (!base || base.length < 2) return null
    const other = cell.col === base.length - 1 ? cell.col - 1 : cell.col + 1
    const next = shift(base, cell.col, other, direction * WIDTH_STEP, MIN_COLUMN / this.room(cell.box))
    return Math.abs(next[cell.col] - base[cell.col]) < 0.01 ? null : next
  }

  private run(action: Action) {
    const start = this.active
    if (!start) return
    this.settle(() => {
      const cell = this.active ?? start
      const { row, col, box } = cell
      if (action === 'wider' || action === 'narrower') {
        const next = this.nudged(cell, action === 'wider' ? 1 : -1)
        if (!next) return
        this.write(box, next)
        box.tools.refresh()
        const shown = this.shares(box)
        const head = showCell(rawCell(box.source, 0, col)).replace(/\n/g, ' ') || String(col + 1)
        if (shown) this.host.announce(TABLE_MESSAGES.width(head, Math.round(shown[col] * 100)))
        return
      }
      this.leave()
      const placed = this.tableAt(cell.at)
      if (!placed) return
      const { table } = placed
      if (action === 'source') {
        const at = placed.from + (table.rows[row].cells[col]?.from ?? table.rows[row].to)
        this.view.dispatch({ effects: showRaw.of(placed.from), selection: { anchor: at }, scrollIntoView: true })
        this.view.focus()
        return
      }
      if (action === 'deleteTable') {
        this.change(placed, [{ from: 0, to: table.source.length, insert: '' }])
        this.view.dispatch({ selection: { anchor: placed.from } })
        this.view.focus()
        return
      }
      const edits: Record<Exclude<Action, 'wider' | 'narrower' | 'source' | 'deleteTable'>, () => [Change[], number, number]> = {
        rowAbove: () => [addRow(table, row), row, 0],
        rowBelow: () => [addRow(table, row + 1), row + 1, 0],
        deleteRow: () => [deleteRow(table, row), Math.min(row, table.rows.length - 2), col],
        columnLeft: () => [addColumn(table, col), row, col],
        columnRight: () => [addColumn(table, col + 1), row, col + 1],
        deleteColumn: () => [deleteColumn(table, col), row, Math.min(col, table.cols - 2)],
        left: () => [setAlign(table, col, 'left'), row, col],
        center: () => [setAlign(table, col, 'center'), row, col],
        right: () => [setAlign(table, col, 'right'), row, col],
        resetWidths: () => [resetShares(table), row, col],
      }
      const [changes, nextRow, nextCol] = edits[action]()
      const { lock } = box
      if (action === 'columnLeft' || action === 'columnRight') this.resizeLock(box, nextCol, true)
      if (action === 'deleteColumn') this.resizeLock(box, col, false)
      if (action === 'resetWidths') box.lock = null
      const done = this.change(placed, changes)
      if (!done) box.lock = lock
      const now = this.tableAt(placed.from)
      if (now) this.open(now, done ? nextRow : row, done ? nextCol : col)
    })
  }

  closeSource() {
    this.view.dispatch({ effects: showRaw.of(null) })
    this.view.focus()
    this.follow()
  }
}

// shares에서 i 열을 delta만큼 넓히고 j 열에서 그만큼 뺀다. 두 열 모두 min보다 좁아지지 않는다.
function shift(shares: readonly number[], i: number, j: number, delta: number, min: number): number[] {
  const change = Math.max(Math.min(0, min - shares[i]), Math.min(Math.max(0, shares[j] - min), delta))
  return shares.map((share, index) => (index === i ? share + change : index === j ? share - change : share))
}
