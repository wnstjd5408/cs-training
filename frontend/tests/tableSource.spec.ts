// 표 원문을 고치는 순수 함수(MEG-434 AC-2·AC-3). 학습자 화면과 같은 파서로 고친 뒤의 표를 읽어 비교한다.
import { markdownLanguage } from '@codemirror/lang-markdown'
import { expect, test } from '@playwright/test'
import { fromMarkdown } from 'mdast-util-from-markdown'
import { gfmTableFromMarkdown } from 'mdast-util-gfm-table'
import { gfmTable } from 'micromark-extension-gfm-table'
import { columnWidths, dashCounts, fitShares } from '../src/notes/tableCells.ts'
import { addColumn, addRow, alignOf, deleteColumn, deleteRow, editCell, rawCell, readTable, resetShares, setAlign, setShares, showCell, tableCounts, writeCell } from '../src/operator/editor/tableSource.ts'
import type { Change, Table } from '../src/operator/editor/tableSource.ts'

const apply = (source: string, changes: Change[]) =>
  changes.toSorted((a, b) => b.from - a.from || b.to - a.to).reduce((text, c) => text.slice(0, c.from) + c.insert + text.slice(c.to), source)
const table = (source: string) => readTable(source)!

// 학습자 파서가 읽은 칸의 원문. 표가 아니면 null이다.
function parsed(source: string): string[][] | null {
  const tree = fromMarkdown(source, { extensions: [gfmTable()], mdastExtensions: [gfmTableFromMarkdown()] })
  const [node] = tree.children
  if (tree.children.length !== 1 || node.type !== 'table') return null
  return node.children.map((row) => row.children.map((cell) => {
    const [first, last] = [cell.children[0], cell.children.at(-1)]
    return first ? source.slice(first.position!.start.offset, last!.position!.end.offset).trim() : ''
  }))
}
// 편집기 파서가 표 하나로 읽는지 본다.
const drawn = (source: string) => {
  const { topNode } = markdownLanguage.parser.parse(source)
  return topNode.firstChild?.name === 'Table' && topNode.firstChild.nextSibling === null
}
const grid = (t: Table) => t.rows.map((_, r) => Array.from({ length: t.cols }, (_, c) => rawCell(t, r, c)))
const padded = (rows: string[][], cols: number) => rows.map((row) => Array.from({ length: cols }, (_, i) => row[i] ?? ''))

// expect를 수만 번 부르면 느려서 다를 때만 부른다.
function same(got: string[][], want: string[][], label: string) {
  if (JSON.stringify(got) !== JSON.stringify(want)) expect(got, label).toEqual(want)
}

// 되풀이할 수 있는 난수
function random(seed: number) {
  let state = seed
  return (max: number) => {
    state = (state * 1103515245 + 12345) % 2147483648
    return Math.floor((state / 2147483648) * max)
  }
}
const WORDS = ['', 'a', '가나', '**굵게**', 'x \\| y', '`코드`', 'a<br>b', '1', '긴 글 입니다', 'C:\\\\']
function make(next: (max: number) => number): string {
  const cols = 1 + next(4)
  const style = next(3)
  const line = (cells: string[]) => {
    const pad = ' '.repeat(1 + next(3))
    const body = cells.join(`${pad}|${pad}`)
    return style === 0 || cells.length === 1 || cells[0] === '' || cells.at(-1) === '' ? `|${pad}${body}${pad}|` : style === 1 ? `|${pad}${body}` : body
  }
  const word = () => WORDS[next(WORDS.length)]
  const head = line(Array.from({ length: cols }, () => word() || 'h'))
  const rule = `|${Array.from({ length: cols }, () => `${next(2) ? ':' : ''}${'-'.repeat(1 + next(5))}${next(2) ? ':' : ''}`).join('|')}|`
  const rows = Array.from({ length: next(4) }, () => line(Array.from({ length: 1 + next(cols) }, word)))
  return [head, rule, ...rows].join('\n')
}

test('무작위 표 3천 개: 칸·행·열을 고쳐도 다른 칸이 그대로이고 학습자 화면과 같게 읽힌다', () => {
  const next = random(434)
  let compared = 0
  for (let i = 0; i < 3000; i += 1) {
    const source = make(next)
    const t = table(source)
    const before = grid(t)
    same(padded(parsed(source) ?? [], t.cols), before, source)
    const check = (changes: Change[], want: string[][], label: string) => {
      const after = apply(source, changes)
      same(padded(parsed(after) ?? [], want[0].length), want, `${label}\n${source}\n→\n${after}`)
      same(grid(table(after)), want, `${label}(편집기)\n${source}\n→\n${after}`)
      if (!drawn(after)) expect(after, `${label}: 편집기가 표로 읽지 않음\n${source}`).toBe('표')
      compared += 1
    }
    const row = next(t.rows.length)
    const col = next(t.cols)
    const text = ['', '새 글', 'a|b', '줄\n바꿈', '끝\\', 'a\\|b', '끝\\\n다음', '- 항목', '# 제목', '1. 첫째', '> 인용', '```', '<div>', '-', '\n앞뒤 줄\n'][next(15)]
    check([editCell(t, row, col, text)], before.map((cells, r) => cells.map((cell, c) => (r === row && c === col ? writeCell(text) : cell))), `칸 ${row},${col}=${text}`)
    const at = 1 + next(t.rows.length)
    check(addRow(t, at), before.toSpliced(at, 0, before[0].map(() => '')), `행 추가 ${at}`)
    if (row > 0) check(deleteRow(t, row), before.toSpliced(row, 1), `행 지우기 ${row}`)
    const place = next(t.cols + 1)
    check(addColumn(t, place), before.map((cells) => cells.toSpliced(place, 0, '')), `열 추가 ${place}`)
    if (t.cols > 1) check(deleteColumn(t, col), before.map((cells) => cells.toSpliced(col, 1)), `열 지우기 ${col}`)
  }
  expect(compared).toBeGreaterThan(10_000)
})

test('칸 하나를 고치면 그 칸의 글자만 바뀐다', () => {
  const source = '| 이름   | 하는 일 |\n|:--|------:|\n| DNS    |  주소 찾기 |\n| TLS |'
  const t = table(source)
  expect(apply(source, [editCell(t, 1, 1, '이름 찾기')])).toBe(source.replace('주소 찾기', '이름 찾기'))
  // 모자란 칸은 그 행에만 더한다.
  expect(apply(source, [editCell(t, 2, 1, '암호화')])).toBe(`${source} 암호화 |`)
  // 바깥쪽 |가 없는 표에서 마지막 칸을 비워도 칸이 밀리지 않는다.
  expect(grid(table(apply('a | b\n- | -\nc | d', [editCell(table('a | b\n- | -\nc | d'), 1, 0, '')])))[1]).toEqual(['', 'd'])
})

test('머리 행보다 칸이 많은 행이 있으면 표로 고치지 않는다', () => {
  expect(readTable('| a |\n| - |\n| 1 | 2 |')).toBeNull()
  expect(readTable('| a |\n| - |\n| 1 |')).not.toBeNull()
})

test('<br>은 줄바꿈으로 보이고 <br>로 저장한다. 코드와 이스케이프는 글자 그대로다', () => {
  expect(showCell('가<br>나<br/>다<BR />라')).toBe('가\n나\n다\n라')
  expect(showCell('`<br>` ``a`<br>`` <br>끝')).toBe('`<br>` ``a`<br>`` \n끝')
  expect(showCell('\\<br> <b>')).toBe('\\<br> <b>')
  expect(showCell('`짝 없음<br>')).toBe('`짝 없음\n')
  expect(writeCell('가\n나 \r\n 다')).toBe('가<br>나<br>다')
  expect(writeCell('끝\\\n다음')).toBe('끝\\ <br>다음')
  expect(showCell(writeCell('a|b\nc'))).toBe('a|b\nc')
})

test('구분 줄의 - 개수로 너비를 읽고, 모두 같으면 너비를 정하지 않은 표다', () => {
  expect(dashCounts('| --- | :-: | --: |')).toEqual([3, 1, 2])
  expect(dashCounts('| --- | :---: | ---: |')).toBeNull()
  expect(dashCounts('| --- |')).toBeNull()
  expect(dashCounts('> | - | -- |')).toEqual([1, 2])
  expect(columnWidths('|---|---|')).toBeNull()
  // 가장 좁은 열 96px: 640px에서 15%
  const narrow = columnWidths(`|-----|${'-'.repeat(95)}|`)!
  expect(narrow.shares.map((share) => Math.round(share * 100))).toEqual([15, 85])
  expect(narrow.minWidth).toBe(640)
  expect(columnWidths('|-|--|-|-|-|-|-|-|')!.minWidth).toBe(768)
  expect(fitShares([1, 1, 98], 1000).map((share) => Math.round(share * 1000))).toEqual([96, 96, 808])
})

test('너비와 맞춤을 바꾸면 구분 줄만 바뀐다', () => {
  const source = '| a | b |\n| :--- | ---: |\n| 1 | 2 |'
  const t = table(source)
  const wide = apply(source, setShares(t, [0.65, 0.35]))
  expect(wide.split('\n')).toEqual(['| a | b |', `| :${'-'.repeat(65)} | ${'-'.repeat(35)}: |`, '| 1 | 2 |'])
  expect(apply(wide, resetShares(table(wide)))).toBe(source)
  // 직접 정한 너비가 모두 같으면 마지막 열에 하나를 더 쓴다.
  expect(tableCounts(table(apply(source, setShares(t, [0.5, 0.5]))))).toEqual([50, 51])
  const three = '|a|b|c|\n|--|--|---|'
  expect(tableCounts(table(apply(three, deleteColumn(table(three), 2))))).toEqual([2, 3])
  // 새 열은 전체를 열 개수로 나눈 만큼이고, 너비를 정하지 않은 표는 그대로다.
  expect(tableCounts(table(apply(wide, addColumn(table(wide), 1))))).toEqual([65, 50, 35])
  expect(tableCounts(table(apply(source, addColumn(t, 2))))).toBeNull()
  const center = apply(source, setAlign(t, 0, 'center'))
  expect(center.split('\n')[1]).toBe('| :---: | ---: |')
  expect(alignOf(table(center), 0)).toBe('center')
  expect(setAlign(t, 1, 'right')).toEqual([])
})

test('맨 앞과 맨 뒤의 <br>은 칸을 고쳐도 남는다', () => {
  expect(writeCell(`${showCell('<br>a')}z`)).toBe('<br>az')
  expect(writeCell('  a\n')).toBe('a<br>')
})
