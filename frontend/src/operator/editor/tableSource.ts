// 표 원문을 칸 단위로 읽고, 필요한 글자만 바꾸는 편집을 만든다(MEG-434, PRD v0.4 R9~R20).
// 화면과 나눠 둔 순수 함수다. 위치는 모두 표 원문(source) 안의 위치이고, 부르는 쪽이 표의 시작을 더한다.
import { dashCounts } from '../../notes/tableCells.ts'

// from·to는 칸의 글자, start·end는 앞뒤 빈칸까지 넣은 구간(`|` 사이)이다.
export type Cell = { from: number; to: number; start: number; end: number }
export type Row = { from: number; to: number; cells: Cell[]; opened: boolean; closed: boolean }
// rows[0]은 머리 행이고 구분 줄(rule)은 rows에 넣지 않는다.
export type Table = { source: string; rows: Row[]; rule: Row; cols: number }
export type Change = { from: number; to: number; insert: string }
export type Align = 'left' | 'center' | 'right'

function splitRow(source: string, from: number, to: number): Row {
  let i = from
  while (i < to && (source[i] === ' ' || source[i] === '\t')) i += 1
  const opened = source[i] === '|'
  if (opened) i += 1
  const cells: Cell[] = []
  let start = i
  const push = (end: number) => {
    let a = start
    let b = end
    while (a < b && /\s/.test(source[a])) a += 1
    while (b > a && /\s/.test(source[b - 1])) b -= 1
    if (a === b) a = b = Math.min(start + 1, end)
    cells.push({ from: a, to: b, start, end })
  }
  for (; i < to; i += 1) {
    if (source[i] === '\\') i += 1
    else if (source[i] === '|') {
      push(i)
      start = i + 1
    }
  }
  const closed = source.slice(start, to).trim() === ''
  if (!closed) push(to)
  return { from, to, cells, opened, closed }
}

// 머리 행보다 칸이 많은 행이 있으면 null이다. 그 표는 원문으로만 고친다(R13).
export function readTable(source: string): Table | null {
  const rows: Row[] = []
  let at = 0
  for (const line of source.split('\n')) {
    rows.push(splitRow(source, at, at + line.length))
    at += line.length + 1
  }
  const [head, rule, ...body] = rows
  if (!rule || rule.cells.length !== head.cells.length) return null
  const cols = head.cells.length
  return body.some((row) => row.cells.length > cols) ? null : { source, rows: [head, ...body], rule, cols }
}

export const rawCell = (table: Table, row: number, col: number) => {
  const cell = table.rows[row]?.cells[col]
  return cell ? table.source.slice(cell.from, cell.to) : ''
}

// 칸 원문에서 코드 밖의 <br>만 줄바꿈으로 바꾼다. 이스케이프한 글자와 짝이 없는 백틱은 건너뛴다.
function breaksToLines(raw: string): string {
  let out = ''
  for (let i = 0; i < raw.length; ) {
    const rest = raw.slice(i)
    const ticks = /^`+/.exec(rest)?.[0]
    let take = 1
    if (rest[0] === '\\') take = 2
    else if (ticks) {
      const close = new RegExp(`(?<!\`)${ticks}(?!\`)`).exec(rest.slice(ticks.length))
      take = close ? ticks.length + close.index + ticks.length : ticks.length
    } else {
      const tag = /^<br\s*\/?>/i.exec(rest)?.[0]
      if (tag) {
        out += '\n'
        i += tag.length
        continue
      }
    }
    out += rest.slice(0, take)
    i += take
  }
  return out
}

// 편집 칸에 보일 글자: `\|`는 `|`로, <br>은 줄바꿈으로 보인다.
export const showCell = (raw: string) => breaksToLines(raw).replace(/\\\|/g, '|')

// 편집 칸의 글자를 원문으로 바꾼다. `|` 앞 역슬래시가 늘 홀수 개가 되게 해 칸이 갈라지지 않는다.
// 줄 끝의 역슬래시가 <br>의 `<`를 글자로 만들지 않게 그때만 한 칸 띄운다. 맨 앞과 맨 뒤의 줄바꿈은 쓴 대로 남긴다.
export const writeCell = (text: string) =>
  text.replace(/^[^\S\n]+|[^\S\n]+$/g, '').replace(/(\\*)\|/g, (_, slashes: string) => `${slashes}${slashes.length % 2 === 0 ? '\\' : '\\\\'}|`).replace(/(\\*)[ \t]*\r?\n[ \t]*/g, (_, slashes: string) => `${slashes}${slashes.length % 2 ? ' ' : ''}<br>`)

export function editCell(table: Table, row: number, col: number, text: string): Change {
  const line = table.rows[row]
  const cell = line.cells[col]
  let insert = writeCell(text)
  if (!cell) {
    // 모자란 칸은 이 행에만 더한다(R14).
    return { from: line.to, to: line.to, insert: `${line.closed ? '' : ' |'}${'  |'.repeat(col - line.cells.length)} ${insert} |` }
  }
  if (/\\$/.test(insert) && table.source[cell.to] === '|') insert += ' '
  // 바깥쪽 |가 없는 줄에서 첫 칸이나 마지막 칸을 비우면 칸이 밀린다. 그 줄에만 |를 더해 자리를 지킨다.
  if (insert === '') {
    if (col === 0 && !line.opened) insert = '| '
    if (col === line.cells.length - 1 && !line.closed) insert += ' |'
  } else if (col === 0 && !line.opened && !/^\p{L}/u.test(insert)) {
    // 줄이 `- `, `#`, `1.`처럼 시작하면 표가 아니라 목록이나 제목으로 읽힌다.
    insert = `| ${insert}`
  }
  return { from: cell.from, to: cell.to, insert }
}

const blankRow = (cols: number) => `|${'  |'.repeat(cols)}`

// index 자리에 빈 행을 넣는다(1이면 머리 행 바로 아래). 머리 행 위에는 넣을 수 없다.
export function addRow(table: Table, index: number): Change[] {
  const before = index <= 1 ? table.rule : table.rows[index - 1]
  return [{ from: before.to, to: before.to, insert: `\n${blankRow(table.cols)}` }]
}

export const deleteRow = (table: Table, row: number): Change[] =>
  row > 0 ? [{ from: table.rows[row].from - 1, to: table.rows[row].to, insert: '' }] : []

// 새 열의 `-` 개수. 전체를 열 개수로 나눈 만큼이라, 다른 열은 같은 비율로 줄고 너비를 정하지 않은 표는 그대로다.
function newDashes(table: Table): number {
  const counts = table.rule.cells.map((cell) => dashes(table, cell))
  return Math.max(1, Math.round(counts.reduce((sum, count) => sum + count, 0) / counts.length))
}
const dashes = (table: Table, cell: Cell) => table.source.slice(cell.from, cell.to).split('-').length - 1

// index 자리에 빈 열을 넣는다. 그 자리까지 칸이 없는 짧은 행은 그대로 둔다.
export function addColumn(table: Table, index: number): Change[] {
  const changes: Change[] = []
  for (const row of [table.rows[0], table.rule, ...table.rows.slice(1)]) {
    const fill = row === table.rule ? ` ${'-'.repeat(newDashes(table))} ` : '  '
    const count = row.cells.length
    if (index > count) continue
    if (index === count) changes.push({ from: row.to, to: row.to, insert: `${row.closed ? '' : ' |'}${fill}|` })
    else {
      const at = row.cells[index].start
      changes.push({ from: at, to: at, insert: `${index === 0 && !row.opened ? '|' : ''}${fill}|` })
    }
  }
  return changes
}

export function deleteColumn(table: Table, index: number): Change[] {
  if (table.cols < 2) return []
  const changes: Change[] = []
  for (const row of [table.rows[0], table.rule, ...table.rows.slice(1)]) {
    const cell = row.cells[index]
    if (!cell) continue
    const last = index === row.cells.length - 1
    // 바깥쪽 |가 없는 줄은 앞에 |를 더한다. 한 열만 남거나 첫 칸이 비어도 표로 읽힌다.
    const lead = row.opened ? '' : '|'
    const tail = table.cols === 2 && !row.closed ? '|' : ''
    if (index === 0) changes.push({ from: cell.start, to: last && !row.closed ? cell.end : cell.end + 1, insert: last && !row.closed ? lead + tail : lead })
    else {
      if (lead) changes.push({ from: row.cells[0].start, to: row.cells[0].start, insert: lead })
      changes.push(last && !row.closed ? { from: cell.start - 1, to: cell.end, insert: tail } : { from: cell.start, to: cell.end + 1, insert: '' })
    }
    // 한 열만 남는 줄은 끝의 |도 있어야 편집기가 표로 읽는다.
    if (tail && !last) changes.push({ from: row.to, to: row.to, insert: ` ${tail}` })
  }
  // 정한 너비가 지운 뒤 모두 같아지면, 너비를 정하지 않은 표와 구분되게 하나를 더 쓴다(setShares와 같은 규칙).
  const left = table.rule.cells.filter((_, i) => i !== index)
  if (tableCounts(table) && left.length > 1 && left.every((cell) => dashes(table, cell) === dashes(table, left[0]))) {
    const cell = left[left.length - 1]
    const at = cell.from + table.source.slice(cell.from, cell.to).indexOf('-')
    changes.push({ from: at, to: at, insert: '-' })
  }
  return changes
}

export function alignOf(table: Table, col: number): Align {
  const { from, to } = table.rule.cells[col]
  const text = table.source.slice(from, to)
  return text.endsWith(':') ? (text.startsWith(':') ? 'center' : 'right') : 'left'
}

const ruleCell = (align: string, count: number) => `${align === 'center' ? ':' : ''}${'-'.repeat(count)}${align === 'left' ? '' : ':'}`

export function setAlign(table: Table, col: number, align: Align): Change[] {
  if (alignOf(table, col) === align) return []
  const cell = table.rule.cells[col]
  return [{ from: cell.from, to: cell.to, insert: ruleCell(align, dashes(table, cell)) }]
}

export const tableCounts = (table: Table) => dashCounts(table.source.slice(table.rule.from, table.rule.to))

// 구분 줄의 `-` 개수만 바꾼다. counts가 null이면 너비를 정하지 않은 표(모두 `---`)로 되돌린다.
function setDashes(table: Table, counts: readonly number[] | null): Change[] {
  return table.rule.cells.flatMap((cell, i) => {
    const raw = table.source.slice(cell.from, cell.to)
    const insert = raw.replace(/-+/, '-'.repeat(counts?.[i] ?? 3))
    return insert === raw ? [] : [{ from: cell.from, to: cell.to, insert }]
  })
}

// 너비 비율을 백분율 개수의 `-`로 적는다. 모두 같아지면 너비를 정하지 않은 표와 구분되게 마지막 열에 하나를 더 쓴다.
export function setShares(table: Table, shares: readonly number[]): Change[] {
  const counts = shares.map((share) => Math.max(1, Math.round(share * 100)))
  if (counts.every((count) => count === counts[0])) counts[counts.length - 1] += 1
  return setDashes(table, counts)
}
export const resetShares = (table: Table) => setDashes(table, null)
