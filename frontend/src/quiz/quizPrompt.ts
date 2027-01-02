// 오늘의 퀴즈 모달(QR1-2, MEG-438)의 요청과, 이 창에서 그날 더 물을 필요가 있는지의 기록.
import { apiFetch } from '../api/client.ts'
import type { QuizPromptResponse } from '../api/types.ts'

// 로그인 세션마다 이 창에서 마지막으로 정리된 퀴즈 날짜. 서버가 띄우지 말라고 했거나, 골랐거나, 오늘의 퀴즈를 연 날이다.
// 새로 고치면 사라지지만 고른 기록은 서버에 있다. 저장하지 못했어도 이 창에서는 그날 다시 묻지 않는다.
const settledOn = new Map<number, string>()
let inFlight: { session: number; promise: Promise<QuizPromptResponse> } | null = null

// 퀴즈의 하루는 한국 시각 08:30에 시작한다(UTC로는 전날 23:30).
export function currentQuizDate(now = Date.now()): string {
  return new Date(now + 30 * 60_000).toISOString().slice(0, 10)
}

export function isPromptSettled(session: number, quizDate = currentQuizDate()): boolean {
  return (settledOn.get(session) ?? '') >= quizDate
}

export function settlePrompt(session: number, quizDate: string): void {
  if (!isPromptSettled(session, quizDate)) settledOn.set(session, quizDate)
}

// E40. 창으로 돌아온 신호가 겹쳐 와도 한 번만 보낸다.
export function requestQuizPrompt(session: number): Promise<QuizPromptResponse> {
  if (inFlight?.session === session) return inFlight.promise
  const entry = { session, promise: apiFetch<QuizPromptResponse>('/api/quiz/prompt') }
  inFlight = entry
  const clear = () => {
    if (inFlight === entry) inFlight = null
  }
  entry.promise.then(clear, clear)
  return entry.promise
}

// E41. 저장하지 못해도 모달은 닫고 알리지 않는다(API spec 6절).
export function saveQuizPrompt(quizDate: string, choice: 'start' | 'later'): void {
  apiFetch('/api/quiz/prompt', { method: 'PUT', body: { quiz_date: quizDate, choice } }).catch(() => {})
}
