import type { QuizItem, QuizReview } from '../types.ts'
import type { MockRequest, MockResponse } from './handlers.ts'
import { currentSession } from '../../auth/sessionGeneration.ts'

let session = -1
let items: QuizItem[] = []
const answers = new Map<string, string>()
const EXPLANATION = { correct_answer: '합성 정답', explanation: '합성 해설' }
const NEXT = { can_explain: null, confused: '2026-10-28', review_again: '2026-10-25' }
export function mockQuizItems(): QuizItem[] {
  if (session !== currentSession()) {
    session = currentSession()
    answers.clear()
    items = [
      { id: 41, kind: 'new', question: '합성 질문 1입니다.', term: { id: 7, label: 'ExampleTerm', has_entry: true }, revealed: false, answered: false, rating: null, next_review_on: null, followups: [], can_request_followup: false },
      { id: 42, kind: 'new', question: '합성 질문 2입니다.', term: null, revealed: true, answered: true, your_answer: '합성 답변', answered_on: '2026-10-23', ...EXPLANATION, rating: null, next_review_on: null, followups: [{ seq: 1, question: '합성 꼬리 질문', answered: false }], can_request_followup: false },
    ]
  }
  return structuredClone(items)
}
function error(status: number, code: string, detail?: string): MockResponse {
  return { status, body: { error: { code, detail, message: 'Synthetic error', request_id: 'r-mock-quiz' } } }
}
// E41. 설명을 본 뒤 "헷갈려요"나 "다시 볼래요"로 고른 문제
export function mockQuizReviews(): QuizReview[] {
  return mockQuizItems().flatMap(({ id, question, term, rating, next_review_on }) => rating && next_review_on ? [{ id, question, term, rating, skipped: false, next_review_on }] : [])
    .sort((a, b) => a.next_review_on.localeCompare(b.next_review_on))
}
// E39·E40·E42
function mockRecall(request: MockRequest): MockResponse | null {
  const match = /^\/api\/quiz\/(?:items\/(\d+)\/(reveal|rating)|reviews\/(\d+))$/.exec(request.path)
  if (!match) return null
  mockQuizItems()
  const item = items.find(value => value.id === Number(match[1] ?? match[3]))
  if (!item) return error(404, 'not_found')
  if (match[3] !== undefined) {
    Object.assign(item, { rating: null, next_review_on: null })
    return { status: 200, body: { item_id: item.id } }
  }
  if (match[2] === 'reveal') {
    Object.assign(item, { revealed: true, ...EXPLANATION })
    return { status: 200, body: { item_id: item.id, ...EXPLANATION, your_answer: item.your_answer ?? null, answered_on: item.answered_on ?? null, rating: item.rating, next_review_on: item.next_review_on } }
  }
  const rating = (request.body as { rating?: keyof typeof NEXT } | null)?.rating
  if (!rating || !(rating in NEXT)) return error(422, 'validation_failed')
  if (!item.revealed) return error(409, 'conflict', 'reveal_first')
  Object.assign(item, { rating, next_review_on: NEXT[rating] })
  return { status: 200, body: { item_id: item.id, rating, next_review_on: NEXT[rating] } }
}
export function mockQuizAction(request: MockRequest): MockResponse | null {
  const recall = mockRecall(request)
  if (recall) return recall
  const match = /^\/api\/quiz\/items\/(\d+)\/(answer|followups)(?:\/([12])\/answer)?$/.exec(request.path)
  if (!match) return null
  mockQuizItems()
  const item = items.find(value => value.id === Number(match[1]))
  if (!item) return error(404, 'not_found')
  const seq = Number(match[3])
  if (request.method === 'POST' && match[2] === 'followups' && !seq) {
    if (!item.answered) return error(409, 'conflict', 'answer_first')
    const existing = item.followups.find(value => !value.answered)
    if (existing) return { status: 200, body: { ...existing, followups_remaining: 2 - item.followups.length } }
    if (item.followups.length >= 2) return error(409, 'conflict', 'followup_limit_reached')
    const next = { seq: item.followups.length + 1, question: `합성 꼬리 질문 ${item.followups.length + 1}`, answered: false }
    item.followups.push(next)
    item.can_request_followup = false
    return { status: 200, body: { ...next, followups_remaining: 2 - item.followups.length } }
  }
  const answer = (request.body as { answer?: unknown } | null)?.answer
  if (typeof answer !== 'string' || !answer.trim() || [...answer].length > 1000) return error(422, 'validation_failed')
  if (request.method === 'POST' && match[2] === 'answer' && !seq) {
    if (item.answered && item.your_answer !== answer) return error(409, 'conflict', 'already_answered')
    if (!item.answered && item.revealed) return error(409, 'conflict', 'already_revealed')
    Object.assign(item, { revealed: true, answered: true, your_answer: answer, answered_on: '2026-10-23', ...EXPLANATION })
    item.can_request_followup = item.followups.length < 2 && item.followups.every(value => value.answered)
    return { status: 200, body: { ...item, item_id: item.id, followups_remaining: 2 - item.followups.length } }
  }
  if (request.method === 'PUT' && seq) {
    const followup = item.followups.find(value => value.seq === seq)
    if (!followup) return error(404, 'not_found')
    const key = `${item.id}:${seq}`
    if (followup.answered && answers.get(key) !== answer) return error(409, 'conflict', 'already_answered')
    answers.set(key, answer)
    followup.answered = true
    item.can_request_followup = item.followups.length < 2 && item.followups.every(value => value.answered)
    return { status: 200, body: { seq, answered: true, can_request_followup: item.can_request_followup } }
  }
  return error(404, 'not_found')
}
