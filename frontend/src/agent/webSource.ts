// 웹 출처(MEG-390)를 그릴 때 쓰는 순수 함수. 제목·주소·발췌는 외부에서 온 글이라 그대로 믿지 않는다.
import type { AgentSource, DocSource, WebSource } from './types.ts'

export const isWebSource = (source: AgentSource): source is WebSource => source.source_kind === 'web'
export const isDocSource = (source: AgentSource): source is DocSource => source.source_kind !== 'web'

// https 주소만 링크로 만든다. 그 밖(http, javascript:, 깨진 주소, 계정 정보가 든 주소)은 null이라 글자로만 보인다.
export function safeWebUrl(url: unknown): string | null {
  if (typeof url !== 'string') return null
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'https:' && parsed.username === '' && parsed.password === '' ? parsed.href : null
  } catch {
    return null
  }
}

// 응답에 언어 값이 없어 글로 짐작한다. 라틴 글자만으로는 프랑스어·독일어도 영어가 되므로, 영어에만 흔한 낱말이 있을 때만 영어로 본다.
// 확실하지 않으면 언어를 표시하지 않는다. 'in'·'on'·'an'처럼 다른 언어에도 있는 낱말은 넣지 않는다.
const ENGLISH_WORDS = /\b(the|and|of|for|with|your|to|is|are|how|what|when|from|this|that)\b/i
export function looksEnglish(...texts: (string | undefined)[]): boolean {
  const text = texts.join(' ')
  const letters = text.match(/\p{L}/gu) ?? []
  const latin = letters.filter((letter) => /[A-Za-z]/.test(letter))
  return latin.length > letters.length * 0.9 && ENGLISH_WORDS.test(text)
}

// 검색한 날(한국 날짜, YYYY-MM-DD). 읽을 수 없는 값이면 null이다.
export function searchedOn(retrievedAt: string | undefined): string | null {
  const at = new Date(retrievedAt ?? '')
  return Number.isNaN(at.getTime()) ? null : new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Seoul' }).format(at)
}
