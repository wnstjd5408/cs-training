// 번호 목록의 단계별 번호 모양(MEG-343, 2026-12-18 캔버스 K-4 승인).
// 번호 목록만 단계로 센다(글머리 목록은 세지 않는다). 1단계 숫자, 2단계 알파벳, 3단계 로마자를 되풀이한다.
// 학습자 화면은 CSS list-style-type(NoteBody.module.css)으로 같은 모양을 그린다. 9단계까지 CSS 규칙이 있고
// 그보다 깊으면 9단계 모양(로마자)을 그대로 쓴다. 이 파일도 같은 규칙을 따라야 두 화면이 같다.
import type { ListItem } from './listStructure.ts'

export const DEEPEST_STYLED_LEVEL = 9

export type MarkerStyle = 'decimal' | 'alpha' | 'roman'

// level은 1부터 센 번호 목록 단계다.
export function markerStyle(level: number): MarkerStyle {
  const capped = Math.min(Math.max(level, 1), DEEPEST_STYLED_LEVEL)
  return (['decimal', 'alpha', 'roman'] as const)[(capped - 1) % 3]
}

// 브라우저의 lower-alpha와 같다: 1 → a, 26 → z, 27 → aa. 1보다 작으면 숫자로 보인다.
function alpha(value: number): string {
  let rest = value
  let out = ''
  while (rest > 0) {
    rest -= 1
    out = String.fromCharCode(97 + (rest % 26)) + out
    rest = Math.floor(rest / 26)
  }
  return out
}

// 브라우저의 lower-roman과 같다: 1~3999만 로마자이고 그 밖은 숫자로 보인다.
const ROMAN: ReadonlyArray<readonly [number, string]> = [
  [1000, 'm'], [900, 'cm'], [500, 'd'], [400, 'cd'], [100, 'c'], [90, 'xc'],
  [50, 'l'], [40, 'xl'], [10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i'],
]
function roman(value: number): string {
  let rest = value
  let out = ''
  for (const [size, letters] of ROMAN) {
    while (rest >= size) {
      out += letters
      rest -= size
    }
  }
  return out
}

// 항목 번호(value)를 단계 모양의 글자로 바꾼다. 마침표는 붙이지 않는다.
export function markerText(value: number, level: number): string {
  const style = markerStyle(level)
  if (style === 'alpha' && value >= 1) return alpha(value)
  if (style === 'roman' && value >= 1 && value <= 3999) return roman(value)
  return String(value)
}

// 줄을 읽은 목록 항목(scanLists)이 하위 번호 단계면 보일 글자(`a.`)를, 숫자 단계(1·4·7단계)거나 글머리면 null을 돌려준다.
// 단계는 번호 항목만 센다. 번호는 학습자 화면처럼 목록 첫 항목의 번호부터 차례로 센다(원문 `1. 1. 1.` → a. b. c.).
// scanLists는 학습자 화면(CommonMark)과 같은 목록을 읽도록 시험한다(MEG-335 무작위 목록 시험).
// baseLevel은 이 목록 바깥(인용 너머)에 있는 번호 목록 단계 수다. 학습자 화면의 CSS는 인용을 건너 `ol` 조상을 센다.
export function nestedMarkerLabel(item: ListItem, baseLevel = 0): string | null {
  if (item.number === null) return null
  let level = baseLevel
  for (let node: ListItem | null = item; node; node = node.parent) if (node.number !== null) level += 1
  if (markerStyle(level) === 'decimal') return null
  const value = (item.run[0].number ?? 1) + item.run.indexOf(item)
  return `${markerText(value, level)}.`
}
