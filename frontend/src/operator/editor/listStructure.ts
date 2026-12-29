// 마크다운 목록의 단계와 번호(MEG-335). 편집 명령이 하위 목록의 들여쓰기와 번호를 정할 때 쓰는 순수 함수다.
// 학습자 화면은 CommonMark로 읽으므로, 하위 항목은 상위 항목의 기호 폭(`- ` 2칸, `1. ` 3칸, `10. ` 4칸)만큼 들여 써야 한다.
// 구문 트리(mdast) 대신 줄을 직접 읽는다. 편집 중의 빈 항목(`1. ` 아래 `   1. `)은 CommonMark에서 아직 목록이 아니라
// 트리에 나오지 않기 때문이다. 인용(`>`) 안의 목록은 다루지 않는다.

export type ListItem = {
  line: number
  // 기호가 시작하는 칸과 글자가 시작하는 칸(탭은 4칸 단위로 센다)
  indent: number
  content: number
  // 번호 목록이면 번호, 아니면 null. kind가 같은 이웃 항목끼리 한 목록이다(`-`, `*`, `+`, `.`, `)`).
  number: number | null
  kind: string
  parent: ListItem | null
  // 같은 상위 항목 아래에서 바로 앞에 이어진 항목(사이에 본문이 끼면 null)
  prev: ListItem | null
  // 윗줄 문단에 바로 이어진 첫 항목인지. 이때 번호는 1이어야 한다(아니면 문단 글자로 읽힌다).
  afterParagraph: boolean
  run: ListItem[]
}

export type ListScan = {
  // 줄마다: 항목이 시작하는 줄이면 그 항목
  items: Array<ListItem | null>
  // 줄마다: 그 줄이 들어 있는 항목(항목 줄이면 상위 항목). 목록 밖이면 null이다.
  owners: Array<ListItem | null>
  runs: ListItem[][]
}

const ITEM = /^([ \t]*)([-*+]|(\d{1,9})([.)]))(?:([ \t]+)(.*))?$/
const THEMATIC_BREAK = /^\s*([-*_])(\s*\1){2,}\s*$/
const FENCE_OPEN = /^[ \t]*(`{3,}(?=[^`]*$)|~{3,})/
// 빈 줄 없이도 윗줄 문단을 끝내는 줄(제목·인용)
const BREAKS_PARAGRAPH = /^[ \t]*(#{1,6}([ \t]|$)|>)/

function columnOf(text: string): number {
  let column = 0
  for (const char of text) column += char === '\t' ? 4 - (column % 4) : 1
  return column
}

function leadingOf(text: string): string {
  return /^[ \t]*/.exec(text)![0]
}

type Marker = { indent: number; content: number; number: number | null; kind: string; text: string }

function markerOf(line: string): Marker | null {
  if (THEMATIC_BREAK.test(line)) return null
  const match = ITEM.exec(line)
  if (!match) return null
  const [, lead, mark, digits, delimiter, gap = '', text = ''] = match
  const indent = columnOf(lead)
  const afterMark = indent + mark.length
  const gapWidth = columnOf(lead + mark + gap) - afterMark
  // 글자가 없거나 5칸 이상 띄우면 기호 다음 한 칸까지만 기호로 본다(CommonMark).
  const content = text.trim() === '' || gapWidth > 4 ? afterMark + 1 : afterMark + gapWidth
  return { indent, content, number: digits === undefined ? null : Number(digits), kind: delimiter ?? mark, text }
}

// 기호와 뒤 띄어쓰기의 폭. 목록 줄이 아니면 null이다.
export function markerWidth(line: string): number | null {
  const marker = markerOf(line)
  return marker && marker.content - marker.indent
}

// 기호 뒤를 2~4칸 띄운 항목을 한 칸으로 줄인다. 기호를 바꿀 때 남은 칸이 기호 앞으로 나가지 않게 한다.
export function tightMarker(line: string): string {
  return line.replace(/^([ \t]*(?:[-*+]|\d{1,9}[.)])) {2,4}(?=\S)/, '$1 ')
}

// 안의 글자를 목록으로 읽지 않는 블록(울타리 코드, HTML 주석·pre 등)
type RawBlock = { container: ListItem | null; ends: (line: string) => boolean }
const HTML_COMMENT = /^[ \t]*<!--/
const HTML_RAW = /^[ \t]*<(pre|script|style|textarea)(\s|>|$)/i

function rawBlockOf(text: string, container: ListItem | null): RawBlock | null {
  const fence = FENCE_OPEN.exec(text)
  if (fence) {
    const run = fence[1]
    return {
      container,
      ends: (line) => {
        const close = line.trim()
        return close.length >= run.length && close === run[0].repeat(close.length)
      },
    }
  }
  const end = HTML_COMMENT.test(text) ? /-->/ : HTML_RAW.test(text) ? /<\/(pre|script|style|textarea)>/i : null
  return end && { container, ends: (line) => end.test(line) }
}

// 편집 뒤의 줄을 읽을 때 넘기는 정보. originOf는 그 줄이 편집 전 몇째 줄이었는지다(새 줄이면 null).
type Edited = { before: ListScan; originOf: (line: number) => number | null }

export function scanLists(lines: readonly string[], edited?: Edited): ListScan {
  const items: ListScan['items'] = []
  const owners: ListScan['owners'] = []
  const runs: ListItem[][] = []
  // 지금 열려 있는 항목(바깥부터)
  let open: ListItem[] = []
  let raw: RawBlock | null = null
  let paragraphOpen = false
  // 바로 앞 글이 들여 쓴 코드 블록인지(빈 줄을 건너도 이어진다). 학습자 화면(micromark)은 그 뒤의 새 목록도 문단 뒤처럼 읽어
  // 1이 아닌 번호로 시작하면 글자로 본다.
  let afterIndentedCode = false

  lines.forEach((line, index) => {
    items[index] = null
    const top = open.at(-1) ?? null
    if (line.trim() === '') {
      owners[index] = raw ? raw.container : top
      paragraphOpen = false
      return
    }
    const codeBefore = afterIndentedCode
    afterIndentedCode = false
    const column = columnOf(leadingOf(line))
    if (raw) {
      if (column >= (raw.container?.content ?? 0)) {
        owners[index] = raw.container
        if (raw.ends(line)) raw = null
        return
      }
      // 항목보다 덜 들여 쓴 줄이 오면 항목과 함께 이 블록도 끝난다.
      raw = null
    }
    // 이 줄을 담을 수 있는 항목만 남긴다. closed의 첫 항목이 같은 단계의 앞 항목이다.
    const kept = open.filter((item) => column >= item.content)
    const closed = open.slice(kept.length)
    const parent = kept.at(-1) ?? null
    const indentedCode = column - (parent?.content ?? 0) >= 4

    const prev = closed[0] ?? null
    const afterParagraph = prev === null && (paragraphOpen || codeBefore)
    const origin = edited ? edited.originOf(index) : index
    // 문단에 바로 이어진 `2024. 출시`는 목록이 아니라 글자다(CommonMark). 명령이 넣거나 옮긴 항목이면 항목으로 보고 뒤에서 1로 고친다.
    const isText = (found: Marker) =>
      afterParagraph && found.number !== null && found.number !== 1 && !(edited && (origin === null || edited.before.items[origin]))
    const found = indentedCode ? null : markerOf(line)
    const marker = found && !isText(found) ? found : null
    if (marker) {
      const joined = prev !== null && prev.kind === marker.kind
      const item: ListItem = {
        line: index, indent: marker.indent, content: marker.content, number: marker.number, kind: marker.kind,
        parent, prev, afterParagraph, run: joined ? prev.run : [],
      }
      if (!joined) runs.push(item.run)
      item.run.push(item)
      items[index] = item
      owners[index] = parent
      open = [...kept, item]
      raw = rawBlockOf(marker.text, item)
      // 방금 넣은 빈 항목은 곧 글자가 들어갈 항목으로 본다. 아래에 이어진 글 때문에 목록이 끊긴 것으로 세지 않게 한다.
      const filled = marker.text.trim() !== '' || origin === null
      paragraphOpen = raw === null && filled && !BREAKS_PARAGRAPH.test(marker.text)
      if (raw?.ends(marker.text.replace(FENCE_OPEN, ''))) raw = null
      return
    }

    const opened = indentedCode ? null : rawBlockOf(line, parent)
    const breaks = !indentedCode && (opened !== null || BREAKS_PARAGRAPH.test(line) || THEMATIC_BREAK.test(line))
    // 덜 들여 썼어도 문단에 바로 이어진 글자는 그 문단에 붙는다(CommonMark lazy continuation). 항목은 열린 채로 둔다.
    if (closed.length > 0 && paragraphOpen && !breaks) {
      owners[index] = null
      return
    }
    owners[index] = parent
    open = kept
    // 여는 줄에서 바로 끝나는 HTML 주석(<!-- 글 -->)은 열어 두지 않는다.
    raw = opened?.ends(line.replace(FENCE_OPEN, '')) ? null : opened
    afterIndentedCode = indentedCode && !paragraphOpen
    paragraphOpen = !breaks && (paragraphOpen || !indentedCode)
  })
  return { items, owners, runs }
}

// 줄 앞 공백 가운데 앞쪽 base칸(상위 항목의 들여쓰기)만 delta칸 늘리거나 줄인다. 그 뒤의 공백과 탭은 코드 글자일 수 있어 그대로 둔다.
function shiftLine(line: string, base: number, delta: number): string {
  if (delta === 0 || line.trim() === '') return line
  const lead = leadingOf(line)
  let end = 0
  while (end < lead.length && columnOf(lead.slice(0, end)) < base) end += 1
  // 탭 하나가 base를 넘어가면 넘은 칸만 공백으로 남긴다.
  return ' '.repeat(Math.max(0, columnOf(lead.slice(0, end)) + delta)) + line.slice(end)
}

// 항목을 옮기거나 기호 폭을 바꾸고, 안에 든 줄(하위 항목·이어진 본문·코드)을 같은 만큼 따라 옮긴다.
// moves는 줄마다 스스로 옮길 칸, widths는 항목 줄마다 바뀐 기호 폭이다. lines는 기호를 이미 바꾼 줄이어도 된다.
export function moveLines(lines: readonly string[], scan: ListScan, moves: ReadonlyMap<number, number>, widths: ReadonlyMap<number, number>): string[] {
  if (moves.size === 0 && widths.size === 0) return [...lines]
  const inner = new Map<ListItem | null, number>([[null, 0]])
  return lines.map((line, index) => {
    // 상위 항목은 늘 앞줄에 있어 이미 계산되어 있다.
    const shift = inner.get(scan.owners[index])! + (moves.get(index) ?? 0)
    const item = scan.items[index]
    if (item) inner.set(item, shift + (widths.get(index) ?? 0))
    return shiftLine(line, item ? item.indent : (scan.owners[index]?.content ?? 0), shift)
  })
}

// 편집으로 구성이 바뀐 번호 목록만 다시 센다. 손대지 않은 목록은 번호가 어긋나 있어도 원문 그대로 둔다.
// before는 편집 전 구조, originOf는 편집 뒤 줄이 편집 전 몇째 줄이었는지다(새 줄이면 null).
export function renumber(lines: readonly string[], before: ListScan, originOf: (line: number) => number | null): string[] {
  const scan = scanLists(lines, { before, originOf })
  const next = [...lines]
  const widths = new Map<number, number>()
  const originItem = (item: ListItem) => {
    const line = originOf(item.line)
    return line === null ? null : before.items[line]
  }
  const numbered = new Set(scan.runs.flatMap((run) => (run[0].number === null ? [] : run.map(originItem))))
  for (const run of scan.runs) {
    const first = run[0]
    if (first.number === null) continue
    const origins = run.map(originItem)
    const oldRun = origins[0]?.run
    // 문단에 바로 이어진 목록은 1로 시작해야 목록으로 읽힌다.
    const mustBeOne = first.afterParagraph && first.number !== 1
    const same = oldRun && oldRun.length === run.length && oldRun[0].kind === first.kind && origins.every((item, index) => item === oldRun[index])
    if (same && !mustBeOne) continue
    // 시작 번호는 원래 목록의 것을 지킨다. 원래 첫 항목이 다른 번호 목록에 남아 있으면 새로 갈라진 목록이므로 1부터 센다.
    const oldFirst = oldRun?.[0]
    const keepsStart = oldFirst && oldFirst.number !== null && !mustBeOne && (oldFirst === origins[0] || !numbered.has(oldFirst))
    const start = keepsStart ? oldFirst.number! : 1
    run.forEach((item, index) => {
      const wanted = start + index
      if (item.number === wanted) return
      const line = next[item.line]
      const lead = leadingOf(line)
      const digits = /^\d+/.exec(line.slice(lead.length))![0]
      next[item.line] = `${lead}${wanted}${line.slice(lead.length + digits.length)}`
      const delta = String(wanted).length - digits.length
      if (delta !== 0) widths.set(item.line, delta)
    })
  }
  return moveLines(next, scan, new Map(), widths)
}

// Tab·Shift+Tab으로 [first, last] 줄을 한 단계 옮길 때 줄마다 움직일 칸 수(moves)와, 목록과 상관없이 2칸씩 옮길 줄(plain).
export function indentMoves(lines: readonly string[], scan: ListScan, first: number, last: number, direction: 1 | -1): { moves: Map<number, number>; plain: Set<number> } {
  const moves = new Map<number, number>()
  const plain = new Set<number>()
  const selected = (item: ListItem) => item.line >= first && item.line <= last
  // 상위 항목을 함께 골랐으면 그 항목을 따라 움직인다. 맨 바깥이라 더 내어 쓸 수 없는 상위 항목이면 하위 항목만 내어 쓴다.
  const inside = (owner: ListItem | null, test: (item: ListItem) => boolean) => {
    for (let item = owner; item; item = item.parent) if (test(item)) return true
    return false
  }
  const follows = (owner: ListItem | null) => inside(owner, (item) => selected(item) && (direction > 0 || moves.has(item.line)))
  for (let index = first; index <= last; index += 1) {
    const item = scan.items[index]
    if (follows(scan.owners[index])) {
      moves.delete(index)
    } else if (!item) {
      // 고른 항목 안의 본문·코드는 항목이 움직이지 않으면 함께 그대로 둔다(따로 내어 쓰면 항목에서 빠져나온다).
      if (inside(scan.owners[index], selected)) continue
      moves.delete(index)
      plain.add(index)
    } else if (direction > 0) {
      let target = item.prev
      while (target && selected(target)) target = target.prev
      if (target) moves.set(index, target.content - item.indent)
      // 앞 항목이 없으면 더 깊어질 수 없다. 맨 바깥 첫 항목은 전처럼 2칸까지 들여 쓴다(4칸부터는 코드로 읽힌다).
      else if (!item.parent && item.indent + 2 < 4) moves.set(index, 2)
    } else if (item.parent) {
      moves.set(index, item.parent.indent - item.indent)
      // 같은 상위 항목에 남는 뒤 줄은 내어 쓴 항목의 하위가 된다. 새 상위 항목의 글자 자리에 맞춰 옮긴다.
      const shift = item.parent.indent + (item.content - item.indent) - item.parent.content
      for (let after = index + 1; after < lines.length; after += 1) if (scan.owners[after] === item.parent) moves.set(after, shift)
    } else if (item.indent > 0) {
      moves.set(index, -Math.min(2, item.indent))
    }
  }
  return { moves, plain }
}
