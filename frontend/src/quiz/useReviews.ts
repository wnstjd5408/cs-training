// 다시 볼 문제 목록(E41). 계정마다 화면을 새로 만들므로(QuizPage의 key) 다른 계정의 목록이 남지 않는다.
import { useCallback, useEffect, useRef, useState } from 'react'
import { apiFetch, isApiError } from '../api/client.ts'
import type { QuizReview, QuizReviewsResponse } from '../api/types.ts'
import { createLatestRequest } from '../auth/latestRequest.ts'
import { currentSession } from '../auth/sessionGeneration.ts'

export type ReviewsFailure = 'rate_limited' | 'failed'

// onError가 true를 돌려주면(로그인 안내, 점검 안내) 실패로 보이지 않는다.
export function useReviews(session: number, onError: (error: unknown, hasItems: boolean) => boolean) {
  const [state, setState] = useState<{ items: QuizReview[] | null; failure: ReviewsFailure | null }>({ items: null, failure: null })
  const requests = useRef(createLatestRequest())
  const received = useRef(false)
  const latest = useRef(onError)
  useEffect(() => { latest.current = onError })
  useEffect(() => {
    const gate = requests.current
    return () => { gate.begin() }
  }, [])

  // 이미 받은 목록이 있으면 새 목록이 올 때까지, 그리고 실패해도 그대로 둔다
  const load = useCallback(() => {
    const id = requests.current.begin()
    const stale = () => !requests.current.isLatest(id) || currentSession() !== session
    apiFetch<QuizReviewsResponse>('/api/quiz/reviews').then((data) => {
      if (stale()) return
      received.current = true
      setState({ items: data.items, failure: null })
    }, (error: unknown) => {
      if (stale()) return
      if (latest.current(error, received.current)) return
      setState((previous) => ({ ...previous, failure: isApiError(error, 'rate_limited') ? 'rate_limited' : 'failed' }))
    })
  }, [session])

  const retry = useCallback(() => {
    setState((previous) => ({ ...previous, failure: null }))
    load()
  }, [load])

  // 진행 중이던 요청은 바꾸기 전의 목록을 줄 수 있어 버린다
  const change = useCallback((next: (items: QuizReview[]) => QuizReview[]) => {
    requests.current.begin()
    setState((previous) => ({ ...previous, items: previous.items && next(previous.items) }))
  }, [])

  return { ...state, load, retry, change }
}

export type Reviews = ReturnType<typeof useReviews>
