// 엑셀이나 노션에서 복사한 표(클립보드의 HTML)를 마크다운 표로 바꾼다(MEG-434, PRD v0.4 R24·R25).
// DOMParser로 만든 문서는 화면에 붙지 않아 스크립트가 돌지 않고 그림도 불러오지 않는다. 보이는 글자만 가져온다.
import { writeCell } from './tableSource.ts'

const SKIP = new Set(['STYLE', 'SCRIPT', 'TEMPLATE', 'NOSCRIPT', 'TITLE'])
const BLOCK = new Set(['P', 'DIV', 'LI', 'UL', 'OL', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6'])

const hidden = (element: HTMLElement) => SKIP.has(element.tagName) || element.hidden || /display:\s*none|mso-hide:\s*all/i.test(element.getAttribute('style') ?? '')

function textOf(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) return (node.textContent ?? '').replace(/\s+/g, ' ')
  if (!(node.nodeType === Node.ELEMENT_NODE)) return ''
  const element = node as HTMLElement
  if (hidden(element)) return ''
  if (element.tagName === 'BR') return '\n'
  const text = [...element.childNodes].map(textOf).join('')
  return BLOCK.has(element.tagName) ? `\n${text}\n` : text
}

const clean = (text: string) => text.replace(/[ \t]*\n[ \t]*/g, '\n').replace(/\n{2,}/g, '\n').trim()

// 글자로 가져온 칸이 마크다운 서식으로 읽히지 않게 한다. 서식이 될 수 있는 자리에만 역슬래시를 붙인다.
const plain = (text: string) =>
  text.replace(/\\(?=[!-/:-@[-`{-~])/g, '\\\\').replace(/[`]|\*(?=\S)|(?<=\S)\*|(?<![\p{L}\p{N}])_(?=\S)|(?<=\S)_(?![\p{L}\p{N}])|<(?=[a-z/!?])|&(?=#?\w+;)|\[(?=[^\]]*\]\()/giu, '\\$&')

function gridOf(table: HTMLTableElement): string[][] {
  const grid: string[][] = []
  const taken: boolean[][] = []
  ;[...table.rows].filter((row) => !hidden(row)).forEach((row, r, rows) => {
    let c = 0
    for (const cell of row.cells) {
      if (hidden(cell)) continue
      while (taken[r]?.[c]) c += 1
      // 합친 칸은 첫 칸에만 글을 두고 나머지는 빈칸으로 둔다.
      for (let y = r; y < Math.min(rows.length, r + Math.max(1, cell.rowSpan)); y += 1) {
        for (let x = c; x < c + cell.colSpan; x += 1) {
          ;(taken[y] ??= [])[x] = true
          ;(grid[y] ??= [])[x] = y === r && x === c ? clean(textOf(cell)) : ''
        }
      }
      c += cell.colSpan
    }
  })
  // 엑셀은 내용이 없는 줄과 열까지 넣기도 한다. 끝의 빈 줄과 빈 열은 뺀다.
  const filled = grid.filter(Boolean)
  while (filled.length && filled[filled.length - 1].every((text) => !text)) filled.pop()
  let cols = Math.max(0, ...filled.map((row) => row.length))
  while (cols > 0 && filled.every((row) => !row[cols - 1])) cols -= 1
  return filled.map((row) => Array.from({ length: cols }, (_, i) => row[i] ?? ''))
}

// 표가 아니거나 칸이 하나뿐이면 null이다. 표 말고 다른 글이 함께 있어도 null이다(글을 잃지 않게 지금처럼 글로 넣는다).
export function markdownFromHtml(html: string): string | null {
  if (!/<table/i.test(html)) return null
  const body = new DOMParser().parseFromString(html, 'text/html').body
  const tables = [...body.querySelectorAll('table')].filter((table) => !table.parentElement?.closest('table'))
  const grids = tables.map(gridOf).filter((grid) => grid.length > 0)
  if (!grids.some((grid) => grid.length * grid[0].length > 1)) return null
  tables.forEach((table) => table.remove())
  if (textOf(body).trim()) return null
  return grids
    .map(([head, ...rows]) => {
      const line = (cells: string[]) => `| ${cells.map((cell) => writeCell(plain(cell)).replace(/\\$/, '\\\\')).join(' | ')} |`
      return [line(head), `|${' --- |'.repeat(head.length)}`, ...rows.map(line)].join('\n')
    })
    .join('\n\n')
}
