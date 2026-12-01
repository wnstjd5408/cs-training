// 코드 블록 강조 모듈을 필요할 때만 불러와 색 구간을 돌려준다(MEG-315 기술 검토 D3).
// 불러오기 전과 불러오지 못했을 때는 null이라 지금처럼 한 가지 색으로 그린다. 오류 문구나 다시 시도는 없다.
import { useEffect, useMemo, useState } from 'react'
import type { ToneRange } from './codeHighlight.ts'
import type { CodeLanguage } from './codeLanguage.ts'

type Highlighter = typeof import('./codeHighlight.ts')

let loaded: Highlighter | null = null
let loading: Promise<Highlighter> | null = null

function load(): Promise<Highlighter> {
  loading ??= import('./codeHighlight.ts').then(
    (module) => {
      loaded = module
      return module
    },
    (error: unknown) => {
      // 다음에 코드 블록이 새로 나타날 때(다른 노트를 열 때 등) 한 번 더 불러 본다.
      loading = null
      throw error
    },
  )
  return loading
}

// 편집기 미리보기는 글자마다 본문 전체를 다시 그린다. 바뀌지 않은 블록을 다시 강조하지 않게 최근 결과를 둔다.
const CACHE_LIMIT = 200
const cache = new Map<string, ToneRange[]>()

function rangesOf(highlighter: Highlighter, language: CodeLanguage, value: string): ToneRange[] {
  const key = `${language}\n${value}`
  const hit = cache.get(key)
  if (hit) {
    cache.delete(key)
    cache.set(key, hit)
    return hit
  }
  const ranges = highlighter.highlightRanges(value, language)
  cache.set(key, ranges)
  if (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value!)
  return ranges
}

export function useCodeTokens(language: CodeLanguage, value: string): ToneRange[] | null {
  const [ready, setReady] = useState(loaded !== null)
  useEffect(() => {
    if (ready) return
    let alive = true
    load().then(
      () => {
        if (alive) setReady(true)
      },
      () => {},
    )
    return () => {
      alive = false
    }
  }, [ready])
  return useMemo(() => (ready && loaded ? rangesOf(loaded, language, value) : null), [ready, language, value])
}
