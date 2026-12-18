// 편집기에서 하위 번호 기호(ListMark)에 보일 글자(MEG-343). 화면 모듈(@codemirror/view) 없이 원문 상태만 읽어 Node에서도 시험한다.
import { syntaxTree } from '@codemirror/language'
import type { EditorState, Text } from '@codemirror/state'
import { markerStyle, markerText, nestedMarkerLabel } from './listMarker.ts'
import { scanLists } from './listStructure.ts'
import type { ListScan } from './listStructure.ts'

// 문법 나무의 마디. @lezer/common을 직접 의존성에 넣지 않으려고 syntaxTree의 반환 형식에서 꺼낸다.
export type SyntaxNode = ReturnType<ReturnType<typeof syntaxTree>['resolveInner']>

const LISTS = new Set(['BulletList', 'OrderedList'])

// 바깥 목록 하나를 scanLists로 읽은 결과. first는 읽기 시작한 줄 번호(1부터), quotes는 줄마다 벗긴 인용 기호의 길이다.
type Region = { first: number; last: number; quotes: number[]; scan: ListScan }
// 문서가 바뀔 때만 다시 읽는다. 키를 칠 때마다 원문 전체를 복사하지 않도록 화면에 보이는 기호가 든 목록만 읽는다.
const regions = new WeakMap<Text, Map<number, Region>>()

// 줄 앞의 인용 기호(`>`)를 depth겹 벗긴다. 기호가 없는 줄(인용에 이어진 글)은 그대로 둔다.
// cut은 벗긴 글자 수, text는 scanLists에 줄 글이다. 탭은 원래 줄의 칸으로 세어 공백으로 바꾼다.
// 기호 뒤의 탭은 한 칸을 기호 뒤 띄어쓰기로 쓴다(CommonMark).
function stripQuotes(line: string, depth: number): { cut: number; text: string } {
  let cut = 0
  let column = 0
  const advance = (until: number) => {
    for (; cut < until; cut += 1) column += line[cut] === '\t' ? 4 - (column % 4) : 1
  }
  let removed = 0
  for (let i = 0; i < depth; i += 1) {
    const found = /^[ \t]*> ?/.exec(line.slice(cut))
    if (!found) break
    advance(cut + found[0].length)
    removed = column
    if (!found[0].endsWith(' ') && line[cut] === '\t') removed += 1
  }
  if (depth === 0 || cut === 0) return { cut, text: line }
  const lead = /^[ \t]*/.exec(line.slice(cut))![0].length
  const start = cut
  advance(cut + lead)
  const text = ' '.repeat(Math.max(0, column - removed)) + line.slice(cut)
  cut = start
  return { cut, text }
}

function regionOf(state: EditorState, outer: SyntaxNode, depth: number): Region {
  const { doc } = state
  let first = doc.lineAt(outer.from).number
  // 목록 바로 위의 문단과 들여 쓴 코드 블록은 함께 읽는다. 문단에 바로 붙은 `2.`, 코드 블록 뒤의 `10.`은 학습자 화면에서
  // 목록이 아니라 글자다(scanLists가 이 판단을 한다).
  const prev = outer.prevSibling
  if (prev && ((prev.name === 'Paragraph' && doc.lineAt(prev.to).number === first - 1) || prev.name === 'CodeBlock')) {
    first = doc.lineAt(prev.from).number
  }
  const last = doc.lineAt(outer.to).number
  let byStart = regions.get(doc)
  if (!byStart) {
    byStart = new Map()
    regions.set(doc, byStart)
  }
  const cached = byStart.get(outer.from)
  if (cached && cached.first === first && cached.last >= last) return cached
  const lines: string[] = []
  const quotes: number[] = []
  for (let n = first; n <= last; n += 1) {
    const { cut, text } = stripQuotes(doc.line(n).text, depth)
    quotes.push(cut)
    lines.push(text)
  }
  const region = { first, last, quotes, scan: scanLists(lines) }
  byStart.set(outer.from, region)
  return region
}

// 문법 나무로 센 글자. 줄의 첫 기호가 아니어서(`1. 1. 글`의 둘째) scanLists가 읽지 않는 기호에 쓴다.
function treeLabel(state: EditorState, mark: SyntaxNode): string | null {
  const item = mark.parent
  const list = item?.parent
  if (!item || item.name !== 'ListItem' || !list || list.name !== 'OrderedList') return null
  let level = 0
  for (let node: SyntaxNode | null = list; node; node = node.parent) if (node.name === 'OrderedList') level += 1
  if (markerStyle(level) === 'decimal') return null
  const firstMark = list.firstChild?.getChild('ListMark')
  const start = firstMark ? Number.parseInt(state.sliceDoc(firstMark.from, firstMark.to), 10) : 1
  let index = 0
  for (let node = item.prevSibling; node; node = node.prevSibling) if (node.name === 'ListItem') index += 1
  return `${markerText(start + index, level)}.`
}

// 번호 기호가 하위 단계면 보일 글자(`a.`)를, 숫자 단계(1·4·7단계)거나 글머리면 null을 돌려준다.
// 단계와 번호는 학습자 화면과 맞추려고 scanLists로 센다. 문법 나무는 `2. 가` 아래 들여 쓴 `3. 나`를 하위 목록으로 읽지만
// 학습자 화면(CommonMark)은 문단 글자로 읽는다. 인용 안 목록은 인용 기호를 벗겨 읽고, 인용 바깥의 번호 목록 단계를 더한다.
export function nestedNumberLabel(state: EditorState, mark: SyntaxNode): string | null {
  // 기호를 담은 가장 바깥 목록(가장 가까운 인용 안에서)과, 그 바깥의 번호 목록·인용 수
  let outer: SyntaxNode | null = null
  let node: SyntaxNode | null = mark.parent
  for (; node && node.name !== 'Blockquote'; node = node.parent) if (LISTS.has(node.name)) outer = node
  let depth = 0
  let baseLevel = 0
  for (; node; node = node.parent) {
    if (node.name === 'Blockquote') depth += 1
    if (node.name === 'OrderedList') baseLevel += 1
  }
  if (!outer) return null
  const line = state.doc.lineAt(mark.from)
  const region = regionOf(state, outer, depth)
  const index = line.number - region.first
  const rest = line.text.slice(region.quotes[index])
  if (region.quotes[index] + rest.length - rest.trimStart().length !== mark.from - line.from) return treeLabel(state, mark)
  const item = region.scan.items[index]
  return item ? nestedMarkerLabel(item, baseLevel) : null
}
