import { ApiError, apiFetch, isApiError } from '../api/client.ts'
import type { QuizExplanation, QuizRating, QuizRatingResponse, QuizRevealResponse } from '../api/types.ts'

export type AnswerResult = QuizExplanation & { item_id: number; can_request_followup: boolean; followups_remaining: number }
export type FollowupResult = { seq: number; question: string; followups_remaining: number }
export type FollowupAnswerResult = { seq: number; answered: boolean; can_request_followup: boolean }

// 화면을 나갔다 돌아와도 진행 중인 쓰기를 중복 전송하지 않는다. 계정은 세션 번호로 분리한다.
const pending = new Map<string, { body: string | undefined; promise: Promise<unknown> }>()
const waits = new Map<string, { until: number; error: unknown }>()
const actionKey = (session: number, item: number, action: string) => `${session}:${item}:${action}`
// 서버가 정한 대기가 끝나는 때(ms). 기다릴 필요가 없으면 0이다.
export function actionWait(session: number, item: number, action: string): number {
  const until = waits.get(actionKey(session, item, action))?.until ?? 0
  return until > Date.now() ? until : 0
}

function request<T>(session: number, item: number, action: string, path: string, method: 'POST' | 'PUT' | 'DELETE', body?: object): Promise<T> {
  const key = actionKey(session, item, action)
  const sent = body && JSON.stringify(body)
  const active = pending.get(key)
  if (active) {
    if (active.body !== sent) return Promise.reject(new ApiError(409, { code: 'conflict', detail: 'write_pending', message: 'A write is pending', request_id: '' }))
    return active.promise as Promise<T>
  }
  const wait = waits.get(key)
  if (wait && wait.until > Date.now()) return Promise.reject(wait.error)
  waits.delete(key)
  const promise = apiFetch<T>(path, { method, ...(body ? { body } : {}) }).catch((error: unknown) => {
    if (isApiError(error) && (error.code === 'rate_limited' || error.detail === 'in_progress')) {
      const seconds = error.retryAfterSeconds ?? 60
      if (Number.isFinite(seconds) && seconds > 0) waits.set(key, { until: Date.now() + Math.min(seconds * 1000, 2_147_483_647), error })
    }
    throw error
  })
  const entry = { body: sent, promise }
  pending.set(key, entry)
  const clear = () => { if (pending.get(key) === entry) pending.delete(key) }
  void promise.then(clear, clear)
  return promise
}

const itemPath = (item: number) => `/api/quiz/items/${item}`
// E42 답 없이 설명 보기
export const revealItem = (session: number, item: number) => request<QuizRevealResponse>(session, item, 'reveal', `${itemPath(item)}/reveal`, 'POST')
// E12 답을 내고 설명 보기
export const submitAnswer = (session: number, item: number, answer: string) => request<AnswerResult>(session, item, 'submit', `${itemPath(item)}/answer`, 'POST', { answer })
// E13 꼬리 질문 받기
export const generateFollowup = (session: number, item: number) => request<FollowupResult>(session, item, 'followup', `${itemPath(item)}/followups`, 'POST')
// E14 꼬리 질문의 답 저장
export const saveFollowupAnswer = (session: number, item: number, seq: number, answer: string) => request<FollowupAnswerResult>(session, item, 'save', `${itemPath(item)}/followups/${seq}/answer`, 'PUT', { answer })
// E43 스스로 고른 결과 저장
export const rateItem = (session: number, item: number, rating: QuizRating) => request<QuizRatingResponse>(session, item, 'rate', `${itemPath(item)}/rating`, 'PUT', { rating })
// E45 다시 볼 문제에서 빼기
export const removeReview = (session: number, item: number) => request<{ item_id: number }>(session, item, 'remove', `/api/quiz/reviews/${item}`, 'DELETE')

// 승인된 시안의 실패 문구 앞에 덧붙이는 이유. 알려 줄 것이 없으면 null이다. 서버 message는 보여 주지 않는다.
export function failureReason(error: unknown): string | null {
  if (!isApiError(error)) return null
  if (error.code === 'login_required') return '로그인한 뒤 다시 시도해 주세요.'
  if (error.code === 'not_found') return '이 문제를 찾을 수 없어요.'
  if (error.code === 'validation_failed') return '답은 1~1,000자로 써 주세요.'
  if (error.code === 'ai_limit_reached') return '지금은 AI 사용 한도가 찼어요.'
  if (error.code === 'rate_limited') return '요청이 많아요. 잠시 뒤에 다시 시도해 주세요.'
  if (error.detail === 'already_answered') return '이미 다른 답이 저장되어 있어요.'
  if (error.detail === 'answer_first') return '먼저 저장된 답이 있어야 해요.'
  if (error.detail === 'followup_limit_reached') return '꼬리 질문은 문제마다 2개까지 받을 수 있어요.'
  if (error.detail === 'in_progress') return '꼬리 질문을 만드는 중이에요. 잠시 뒤에 다시 시도해 주세요.'
  if (error.detail === 'write_pending') return '앞서 보낸 답을 저장하고 있어요. 잠시 뒤에 다시 시도해 주세요.'
  return null
}

// 같은 요청을 다시 보내도 풀리지 않아 퀴즈를 다시 불러와야 하는 오류인가
export const needsReload = (error: unknown) => isApiError(error, 'not_found') || isApiError(error, 'login_required')
  || (isApiError(error) && ['already_answered', 'answer_first', 'followup_limit_reached'].includes(error.detail ?? ''))
