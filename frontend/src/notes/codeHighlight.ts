// 코드 블록 구문 강조(MEG-315). lowlight(highlight.js 문법)로 강조하고 결과를 "시작·끝·색 종류" 구간으로 편다.
// 이 모듈은 지원 언어 블록이 있을 때만 따로 불러온다(useCodeTokens.ts, 기술 검토 D3). HTML 문자열은 만들지 않는다.
import { createLowlight } from 'lowlight'
import bash from 'highlight.js/lib/languages/bash'
import c from 'highlight.js/lib/languages/c'
import dockerfile from 'highlight.js/lib/languages/dockerfile'
import http from 'highlight.js/lib/languages/http'
import java from 'highlight.js/lib/languages/java'
import javascript from 'highlight.js/lib/languages/javascript'
import json from 'highlight.js/lib/languages/json'
import python from 'highlight.js/lib/languages/python'
import sql from 'highlight.js/lib/languages/sql'
import typescript from 'highlight.js/lib/languages/typescript'
import xml from 'highlight.js/lib/languages/xml'
import yaml from 'highlight.js/lib/languages/yaml'
import type { ElementContent, Root, RootContent } from 'hast'
import type { CodeLanguage } from './codeLanguage.ts'

// 색 종류 6가지(기술 검토 7절). 그 밖의 글자(변수·연산자·괄호)는 색을 입히지 않는다.
export type Tone = 'keyword' | 'string' | 'comment' | 'number' | 'function' | 'type'
// 블록 안 위치 [start, end). UTF-16 기준이며 겹치지 않고 앞에서부터 정렬돼 있다.
export type ToneRange = { start: number; end: number; tone: Tone }

const lowlight = createLowlight({ bash, c, dockerfile, http, java, javascript, json, python, sql, typescript, xml, yaml })

const GRAMMAR: Record<CodeLanguage, string> = {
  bash: 'bash', python: 'python', javascript: 'javascript', typescript: 'typescript', java: 'java', c: 'c',
  sql: 'sql', json: 'json', yaml: 'yaml', http: 'http', dockerfile: 'dockerfile', html: 'xml',
}

// highlight.js 이름 → 색 종류. 안쪽 요소의 이름이 이긴다(예: meta 안의 string은 string).
const TONE_OF_CLASS: Readonly<Record<string, Tone>> = {
  'hljs-keyword': 'keyword', 'hljs-name': 'keyword', 'hljs-selector-tag': 'keyword',
  'hljs-string': 'string', 'hljs-regexp': 'string',
  'hljs-comment': 'comment', 'hljs-quote': 'comment',
  'hljs-number': 'number', 'hljs-literal': 'number',
  'hljs-title': 'function', 'hljs-attr': 'function', 'hljs-attribute': 'function',
  'hljs-type': 'type', 'hljs-built_in': 'type', 'hljs-meta': 'type',
}

function toneOf(className: unknown): Tone | null {
  if (!Array.isArray(className)) return null
  for (const name of className) {
    if (typeof name === 'string' && Object.hasOwn(TONE_OF_CLASS, name)) return TONE_OF_CLASS[name]
  }
  return null
}

// 구문 트리의 글자를 순서대로 이어 위치를 센다. 트리 글자를 이으면 원문과 같다(기술 검토 4절, 시험으로 확인).
export function toneRanges(tree: Root): ToneRange[] {
  const out: ToneRange[] = []
  let offset = 0
  const walk = (nodes: Array<RootContent | ElementContent>, inherited: Tone | null) => {
    for (const node of nodes) {
      if (node.type === 'text') {
        const end = offset + node.value.length
        if (inherited && end > offset) {
          const last = out[out.length - 1]
          if (last && last.tone === inherited && last.end === offset) last.end = end
          else out.push({ start: offset, end, tone: inherited })
        }
        offset = end
      } else if (node.type === 'element') {
        // 문자열 안 끼워 넣기(`${...}`)는 문자열 색을 물려받지 않고 새로 시작한다.
        const className = node.properties.className
        const subst = Array.isArray(className) && className.includes('hljs-subst')
        walk(node.children, subst ? null : (toneOf(className) ?? inherited))
      }
    }
  }
  walk(tree.children, null)
  return out
}

// 코드를 강조한 색 구간. 문법이 처리하지 못하면 빈 목록이라 한 가지 색으로 남는다.
export function highlightRanges(code: string, language: CodeLanguage): ToneRange[] {
  try {
    const ranges = toneRanges(lowlight.highlight(GRAMMAR[language], code))
    // JSON의 true·false·null은 문법이 keyword로 표시하지만, 승인안(기술 검토 7절)대로 값(literal)인 숫자 색으로 그린다.
    return language === 'json' ? ranges.map((range) => (range.tone === 'keyword' ? { ...range, tone: 'number' } : range)) : ranges
  } catch {
    return []
  }
}
