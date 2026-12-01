import { expect, test } from '@playwright/test'
import { createLowlight } from 'lowlight'
import python from 'highlight.js/lib/languages/python'
import { highlightRanges, toneRanges } from '../src/notes/codeHighlight.ts'
import { CODE_LANGUAGE_IDS, codeLanguage } from '../src/notes/codeLanguage.ts'
import { splitByTones, splitBySpans } from '../src/notes/spans.ts'
import type { Segment } from '../src/notes/spans.ts'
import { CODE_LANGUAGES } from '../src/operator/editor/textCommands.ts'

// MEG-315 코드 블록 구문 강조의 순수 함수(브라우저 없이). 합성 코드만 쓴다.

test('AC-1 언어 표시는 지원 언어 12개와 별칭만 받고, 없거나 모르는 언어는 null(한 가지 색)이다', () => {
  expect(CODE_LANGUAGE_IDS).toHaveLength(12)
  for (const id of CODE_LANGUAGE_IDS) expect(codeLanguage(id)).toBe(id)
  expect(codeLanguage('Python')).toBe('python')
  expect(codeLanguage('  JS ')).toBe('javascript')
  expect(codeLanguage('shell')).toBe('bash')
  expect(codeLanguage('docker')).toBe('dockerfile')
  expect(codeLanguage('yml')).toBe('yaml')
  expect(codeLanguage('xml')).toBe('html')
  for (const none of [undefined, null, '', '   ', 'mermaid', 'go', 'c++', 'console', 'text', 'plaintext', 'constructor', '__proto__', 'toString']) {
    expect(codeLanguage(none)).toBeNull()
  }
})

test('편집기 언어 목록은 언어 없음 + 지원 언어 12개이고, 넣는 이름이 모두 강조 대상이다', () => {
  expect(CODE_LANGUAGES.map((option) => option.id)).toEqual(['', ...CODE_LANGUAGE_IDS])
  for (const option of CODE_LANGUAGES.slice(1)) expect(codeLanguage(option.id)).toBe(option.id)
})

test('강조 결과의 글자를 이으면 원문과 같다(탭, CRLF, 한글, 이모지, 엔티티 모양 글자)', () => {
  const lowlight = createLowlight({ python })
  const code = 'def f(x):\r\n\t# 한글 주석 😀\r\n    return "<b>&amp;</b>" + str(x)  \n'
  const text = (node: { type: string; value?: string; children?: unknown[] }): string =>
    node.type === 'text' ? node.value! : (node.children ?? []).map((child) => text(child as typeof node)).join('')
  const tree = lowlight.highlight('python', code)
  expect(text(tree)).toBe(code)
  const ranges = toneRanges(tree)
  expect(ranges.length).toBeGreaterThan(0)
  for (let i = 0; i < ranges.length; i += 1) {
    expect(ranges[i].start).toBeLessThan(ranges[i].end)
    expect(ranges[i].end).toBeLessThanOrEqual(code.length)
    if (i > 0) expect(ranges[i].start).toBeGreaterThanOrEqual(ranges[i - 1].end)
  }
})

test('AC-1 언어별 색 종류: 키워드·함수 이름·형·문자열·주석·숫자', () => {
  const code = 'def f(x: int):\n    # note\n    return "s" + str(1)'
  const tones = highlightRanges(code, 'python').map((range) => [code.slice(range.start, range.end), range.tone])
  expect(tones).toEqual(expect.arrayContaining([
    ['def', 'keyword'], ['f', 'function'], ['int', 'type'], ['# note', 'comment'], ['return', 'keyword'], ['"s"', 'string'], ['str', 'type'], ['1', 'number'],
  ]))
  const json = '{"a": [1, true, null], "b": "c"}'
  const jsonTones = highlightRanges(json, 'json').map((range) => [json.slice(range.start, range.end), range.tone])
  // JSON의 true·null은 값(literal)이라 숫자 색이다(기술 검토 7절)
  expect(jsonTones).toEqual(expect.arrayContaining([['"a"', 'function'], ['1', 'number'], ['true', 'number'], ['null', 'number'], ['"c"', 'string']]))
  // 문자열 안 끼워 넣기(`${...}`)는 문자열 색을 물려받지 않는다
  const js = 'const s = `id=${user.id}`'
  const jsTones = highlightRanges(js, 'javascript')
  const inner = js.indexOf('user.id')
  expect(jsTones.some((range) => range.tone === 'string' && range.start <= inner && range.end > inner)).toBe(false)
  expect(jsTones.some((range) => range.tone === 'string' && js.slice(range.start, range.end).includes('`id='))).toBe(true)
  // 12개 언어 모두 오류 없이 강조한다
  for (const id of CODE_LANGUAGE_IDS) expect(Array.isArray(highlightRanges('x = 1 # y', id))).toBe(true)
})

test('AC-2 색 구간 경계에서 자른 조각은 원문과 1:1이고, 용어 조각과 1:1이 아닌 조각은 자르지 않는다', () => {
  // 원문 위치 100부터 'const a = ExampleTerm'이 있고, 'ExampleTerm'(110~121)이 용어다.
  const text = 'const a = ExampleTerm'
  const pieces = [{ text, srcStart: 100, srcEnd: 121, exact: true }]
  const segments = splitBySpans(pieces, [{ termId: 7, start: 110, end: 121 }])
  const tones = [{ start: 100, end: 105, tone: 'keyword' as const }, { start: 110, end: 121, tone: 'function' as const }]
  const out = splitByTones(segments, tones)
  expect(out.map((s) => [s.text, s.srcStart, s.srcEnd, s.tone, s.termId])).toEqual([
    ['const', 100, 105, 'keyword', undefined],
    [' a = ', 105, 110, undefined, undefined],
    ['ExampleTerm', 110, 121, undefined, 7],
  ])
  expect(out.map((s) => s.text).join('')).toBe(text)
  // 1:1이 아닌 조각(이스케이프 등)은 그대로 둔다
  const loose: Segment[] = [{ text: '*', srcStart: 0, srcEnd: 2, exact: false }]
  expect(splitByTones(loose, [{ start: 0, end: 2, tone: 'string' }])).toEqual(loose)
  // 색 구간이 없으면 그대로다
  expect(splitByTones(pieces, [])).toEqual(pieces)
})
