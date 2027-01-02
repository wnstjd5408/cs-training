// 표 도구(행·열·원문 보기)와 그 메뉴(MEG-434, 캔버스 F5-1b-v4-row-*·col-*·table-width-pc). 화면만 맡고, 표를 고치는 일은 TableCells가 한다.
import type { Align } from './tableSource.ts'

export const TABLE_MESSAGES = {
  tools: '표 도구',
  row: '행',
  column: '열',
  source: '원문 보기',
  rowAbove: '위에 행 추가',
  rowBelow: '아래에 행 추가',
  deleteRow: '행 지우기',
  deleteTable: '표 지우기',
  columnLeft: '왼쪽에 열 추가',
  columnRight: '오른쪽에 열 추가',
  align: '글자 맞춤',
  aligns: { left: '왼쪽', center: '가운데', right: '오른쪽' } satisfies Record<Align, string>,
  wider: '너비 넓히기',
  narrower: '너비 좁히기',
  resetWidths: '모든 열 너비 되돌리기',
  deleteColumn: '열 지우기',
  addRow: '마지막에 행 추가',
  addColumn: '마지막에 열 추가',
  cell: (row: number, col: number, head: string) => `${row}행 ${col}열${head ? `, ${head}` : ''}`,
  width: (head: string, percent: number) => `${head} 열, 너비 ${percent}%`,
  editingSource: '표 · 원문으로 고치는 중',
  backToTable: '표로 보기',
  uneditable: '표 · 머리 행보다 칸이 많은 행이 있어 원문으로 보여요. 머리 행에 칸을 더하면 표로 고칠 수 있어요.',
  pastedLines: '붙여 넣은 글의 줄바꿈을 빈칸으로 바꿨어요.',
  pastedTable: '칸 안에는 표를 넣을 수 없어요. 표 밖에 붙여 넣어 주세요.',
}

export type Action = 'rowAbove' | 'rowBelow' | 'deleteRow' | 'deleteTable' | 'columnLeft' | 'columnRight' | Align | 'wider' | 'narrower' | 'resetWidths' | 'deleteColumn' | 'source'
// 메뉴를 열 때 TableCells가 알려 주는 지금 상태
export type ToolState = { align: Align; disabled: ReadonlySet<Action>; widths: boolean }

const CHEVRON = '<svg aria-hidden="true" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"></path></svg>'
const CHECK = '<svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12l5 5 9-10"></path></svg>'
const M = TABLE_MESSAGES
type Item = Action | '-' | 'align'
const MENUS: Record<'row' | 'column', Item[]> = {
  row: ['rowAbove', 'rowBelow', '-', 'deleteRow', 'deleteTable'],
  column: ['columnLeft', 'columnRight', '-', 'align', '-', 'wider', 'narrower', 'resetWidths', '-', 'deleteColumn', 'deleteTable'],
}
const WIDTHS = new Set<Item>(['wider', 'narrower', 'resetWidths'])
const ALIGNS: Align[] = ['left', 'center', 'right']

function button(className: string, label: string): HTMLButtonElement {
  const element = document.createElement('button')
  element.type = 'button'
  element.className = className
  element.tabIndex = -1
  element.textContent = label
  return element
}

// 위·아래(메뉴)나 왼쪽·오른쪽(도구 줄)으로 포커스를 옮긴다.
function step(items: HTMLElement[], event: KeyboardEvent, back: string, next: string): boolean {
  const index = items.indexOf(document.activeElement as HTMLElement)
  const to = event.key === back ? index - 1 : event.key === next ? index + 1 : event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : null
  if (to === null) return false
  event.preventDefault()
  items[(to + items.length) % items.length]?.focus()
  return true
}

export class TableTools {
  readonly dom = document.createElement('div')
  private menu: HTMLElement | null = null
  private opener: HTMLButtonElement | null = null
  private readonly state: () => ToolState
  private readonly run: (action: Action) => void
  private readonly back: () => void

  // run은 고른 일을 하고, back은 고치던 칸으로 포커스를 돌린다.
  constructor(state: () => ToolState, run: (action: Action) => void, back: () => void) {
    this.state = state
    this.run = run
    this.back = back
    this.dom.className = 'cm-lp-tabletools'
    const bar = document.createElement('div')
    bar.className = 'cm-lp-tablebar'
    bar.setAttribute('role', 'toolbar')
    bar.setAttribute('aria-label', M.tools)
    for (const kind of ['row', 'column'] as const) {
      const open = button('cm-lp-tablebtn', M[kind])
      open.insertAdjacentHTML('beforeend', CHEVRON)
      open.setAttribute('aria-haspopup', 'menu')
      open.setAttribute('aria-expanded', 'false')
      // 키보드로 열면(detail 0) 첫 항목으로 포커스를 옮긴다.
      open.addEventListener('click', (event) => (this.opener === open ? this.close() : this.open(kind, open, event.detail === 0)))
      bar.append(open)
    }
    const source = button('cm-lp-tablebtn', M.source)
    source.addEventListener('click', () => this.run('source'))
    bar.append(source)
    this.dom.append(bar)
    // 누르는 동안 칸의 포커스와 조합을 지킨다.
    this.dom.addEventListener('mousedown', (event) => event.preventDefault())
    this.dom.addEventListener('keydown', (event) => {
      event.stopPropagation()
      const inMenu = this.menu?.contains(event.target as Node)
      if (event.key === 'Escape') {
        event.preventDefault()
        const { opener } = this
        this.close()
        if (opener) opener.focus()
        else this.back()
      } else if (event.key === 'Tab') {
        event.preventDefault()
        this.close()
        this.back()
      } else if (inMenu) step(this.items(), event, 'ArrowUp', 'ArrowDown')
      else step([...bar.querySelectorAll('button')], event, 'ArrowLeft', 'ArrowRight')
    })
  }

  focus() {
    this.dom.querySelector('button')?.focus()
  }

  // 열린 메뉴를 닫는다. 닫을 메뉴가 있었으면 true다.
  close(): boolean {
    const opened = this.menu !== null
    this.menu?.remove()
    this.menu = null
    this.opener?.setAttribute('aria-expanded', 'false')
    this.opener = null
    return opened
  }

  private items() {
    return [...(this.menu?.querySelectorAll<HTMLElement>('button') ?? [])]
  }

  private open(kind: 'row' | 'column', opener: HTMLButtonElement, focus: boolean) {
    this.close()
    const menu = document.createElement('div')
    menu.className = `cm-lp-tablemenu cm-lp-tablemenu-${kind}`
    menu.setAttribute('role', 'menu')
    menu.setAttribute('aria-label', M[kind])
    const now = this.state()
    let items = MENUS[kind]
    if (!now.widths) items = items.filter((item, i) => !WIDTHS.has(item) && !(item === '-' && WIDTHS.has(items[i + 1])))
    for (const item of items) {
      if (item === '-') menu.insertAdjacentHTML('beforeend', '<div class="cm-lp-selsep" role="separator"></div>')
      else if (item === 'align') {
        const group = document.createElement('div')
        group.setAttribute('role', 'group')
        group.setAttribute('aria-label', M.align)
        group.insertAdjacentHTML('beforeend', `<div class="cm-lp-tablegroup" aria-hidden="true">${M.align}</div>`)
        for (const align of ALIGNS) group.append(this.item(align, M.aligns[align]))
        menu.append(group)
      } else menu.append(this.item(item, M[item as keyof typeof M] as string))
    }
    this.menu = menu
    this.opener = opener
    opener.setAttribute('aria-expanded', 'true')
    this.dom.append(menu)
    this.refresh()
    if (focus) this.items()[0]?.focus()
  }

  private item(action: Action, label: string) {
    const element = button('cm-lp-tableitem', label)
    element.dataset.action = action
    element.setAttribute('role', ALIGNS.includes(action as Align) ? 'menuitemradio' : 'menuitem')
    element.addEventListener('click', () => {
      if (element.getAttribute('aria-disabled') === 'true') return
      // 너비는 이어서 여러 번 누르므로 메뉴를 닫지 않는다.
      if (action !== 'wider' && action !== 'narrower') this.close()
      this.run(action)
    })
    return element
  }

  // 메뉴가 열린 채로 표가 바뀌었을 때 고를 수 있는 항목과 표시를 맞춘다.
  refresh() {
    if (!this.menu) return
    const { align, disabled } = this.state()
    for (const element of this.items()) {
      const action = element.dataset.action as Action
      if (disabled.has(action)) element.setAttribute('aria-disabled', 'true')
      else element.removeAttribute('aria-disabled')
      if (!ALIGNS.includes(action as Align)) continue
      element.setAttribute('aria-checked', String(action === align))
      element.innerHTML = `<span>${M.aligns[action as Align]}</span>${action === align ? CHECK : ''}`
    }
  }
}
