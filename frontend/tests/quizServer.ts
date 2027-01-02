import type { Page, Route } from '@playwright/test'

// 떠올려 보기 퀴즈(E11~E14, E40~E45)의 합성 서버. 실제 백엔드처럼 설명을 보기 전에는 답과 설명을 주지 않는다.
// 시험은 state를 바꾸거나 fail로 한 요청만 실패시킨다.
type Item = {
  id: number; kind: 'new' | 'review'; question: string; term: { id: number; label: string; has_entry: boolean } | null
  revealed: boolean; answered: boolean; your_answer: string | null; answered_on: string | null
  correct_answer: string; explanation: string; usage_note?: string; pitfall_note?: string
  rating: string | null; next_review_on: string | null; followups: { seq: number; question: string; answered: boolean }[]
}
export type Review = { id: number; question: string; term: Item['term']; rating: string; skipped: boolean; next_review_on: string }

export const Q = '영상 통화는 왜 TCP보다 UDP를 자주 쓸까요?'
export const UDP = { id: 31, label: 'UDP', has_entry: true }
export const question = (id: number, extra: Partial<Item> = {}): Item => ({
  id, kind: 'new', question: `합성 질문 ${id}`, term: { id: 1000 + id, label: `용어${id}`, has_entry: true }, revealed: false, answered: false, your_answer: null, answered_on: null,
  correct_answer: `합성 핵심 ${id}`, explanation: `합성 이유 ${id}`, rating: null, next_review_on: null, followups: [], ...extra,
})
export const review = (id: number, extra: Partial<Review> = {}): Review => ({
  id, question: `합성 질문 ${id}`, term: { id: 1000 + id, label: `용어${id}`, has_entry: true }, rating: 'review_again', skipped: false, next_review_on: '2027-01-06', ...extra,
})
export const error = (status: number, code: string, detail?: string, seconds?: number) => ({ status, json: { error: { code, detail, message: 'Synthetic', request_id: 'r-1', retry_after_seconds: seconds } } })
const NEXT: Record<string, string | null> = { can_explain: null, confused: '2027-01-09', review_again: '2027-01-06' }

export async function quizServer(page: Page, options: { items?: Item[]; reviews?: Review[]; today?: object; role?: 'member' | 'visitor' } = {}) {
  const state = {
    items: options.items ?? [question(51), question(52)],
    reviews: options.reviews ?? [] as Review[],
    // 문제 대신 줄 응답(예: { status: 'none' })과 ready에 덧붙일 값
    today: options.today ?? {} as object,
    carriedOver: false,
    date: '2027-01-04',
    // 모달을 띄울지(E40). 기본은 띄우지 않는다
    prompt: { show: false, quiz_date: '2027-01-04', kind: null } as object,
    role: options.role ?? 'member' as 'member' | 'visitor',
    calls: [] as string[],
    bodies: [] as unknown[],
    // 'POST /api/quiz/items/51/reveal' 같은 요청 하나를 대신 처리한다
    fail: {} as Record<string, ((route: Route) => unknown) | undefined>,
    count: (call: string) => state.calls.filter((each) => each === call).length,
  }
  const canAsk = (item: Item) => item.kind === 'new' && item.answered && item.followups.length < 2 && item.followups.every((each) => each.answered)
  const explain = ({ correct_answer, explanation, usage_note, pitfall_note, your_answer, answered_on }: Item) => ({ correct_answer, explanation, ...(usage_note && { usage_note }), ...(pitfall_note && { pitfall_note }), your_answer, answered_on })
  const view = (item: Item) => ({
    id: item.id, kind: item.kind, difficulty: '중', question: item.question, term: item.term, revealed: item.revealed, answered: item.answered,
    ...(item.revealed && explain(item)), rating: item.rating, next_review_on: item.next_review_on, followups: item.followups, can_request_followup: canAsk(item),
  })
  await page.route('**/api/**', async (route) => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    if (!path.startsWith('/api/')) return route.fallback()
    const call = `${request.method()} ${path}`
    state.calls.push(call)
    const body = request.postDataJSON() as { answer?: string; rating?: string } | null
    if (body) state.bodies.push(body)
    const override = state.fail[call]
    if (override) return override(route)
    const json = (value: unknown) => route.fulfill({ json: value })
    if (path === '/api/me') return json(state.role === 'visitor' ? { authenticated: false } : { authenticated: true, role: 'member', display_name: '합성 사용자' })
    if (path === '/api/notes') return json({ subjects: [], notes: [] })
    if (path === '/api/favorites') return json({ favorites: [] })
    if (path.startsWith('/api/glossary/')) return json({ source: 'glossary', term: { id: 31, key: 'udp', label: 'UDP' }, body_markdown: '합성 용어 설명', images: [], is_favorite: false })
    if (path === '/api/quiz/prompt') return json(request.method() === 'GET' ? state.prompt : { quiz_date: state.date })
    if (path === '/api/quiz/today') return json('status' in state.today ? state.today : { status: 'ready', quiz_date: state.date, carried_over: state.carriedOver, items: state.items.map(view) })
    if (path === '/api/quiz/reviews') return json({ items: state.reviews })
    const removed = /^\/api\/quiz\/reviews\/(\d+)$/.exec(path)
    if (removed) {
      state.reviews = state.reviews.filter((each) => each.id !== Number(removed[1]))
      return json({ item_id: Number(removed[1]) })
    }
    const match = /^\/api\/quiz\/items\/(\d+)\/(.+)$/.exec(path)
    if (!match) return route.fulfill(error(404, 'not_found'))
    const listed = state.reviews.find((each) => each.id === Number(match[1]))
    const item = state.items.find((each) => each.id === Number(match[1])) ?? (listed && question(listed.id, { kind: 'review', revealed: true, answered: true, your_answer: '처음 낸 답', answered_on: '2027-01-01' }))
    if (!item) return route.fulfill(error(404, 'not_found'))
    if (match[2] === 'reveal') {
      item.revealed = true
      return json({ item_id: item.id, ...explain(item), rating: listed?.rating ?? item.rating, next_review_on: listed?.next_review_on ?? item.next_review_on })
    }
    if (match[2] === 'answer') {
      if (item.revealed && !item.answered) return route.fulfill(error(409, 'conflict', 'already_revealed'))
      Object.assign(item, { revealed: true, answered: true, your_answer: body!.answer, answered_on: '2027-01-04' })
      return json({ item_id: item.id, difficulty: '중', ...explain(item), can_request_followup: true, followups_remaining: 2 })
    }
    if (match[2] === 'rating') {
      if (!item.revealed) return route.fulfill(error(409, 'conflict', 'reveal_first'))
      const rating = body!.rating!
      Object.assign(item, { rating, next_review_on: NEXT[rating] })
      state.reviews = state.reviews.flatMap((each) => each.id !== item.id ? [each] : NEXT[rating] === null ? [] : [{ ...each, rating, skipped: false, next_review_on: NEXT[rating] }])
      return json({ item_id: item.id, rating, next_review_on: NEXT[rating] })
    }
    if (match[2] === 'followups') {
      const seq = item.followups.length + 1
      item.followups.push({ seq, question: `합성 꼬리 질문 ${seq}`, answered: false })
      return json({ seq, question: `합성 꼬리 질문 ${seq}`, followups_remaining: 2 - seq })
    }
    const seq = Number(match[2].split('/')[1])
    item.followups[seq - 1].answered = true
    return json({ seq, answered: true, can_request_followup: canAsk(item) })
  })
  return state
}
