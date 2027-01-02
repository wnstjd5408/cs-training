// 가짜 응답을 한곳에 모았다. API spec v0.2 3절 예시와 2.2절 응답 모양을 따르고, 값은 모두 합성이다.
// 실제 API가 생기면 해당 엔드포인트의 항목만 지우거나 apiSource를 real로 두면 된다.
import type { ApiErrorBody, FieldError, NoteListResponse } from '../types.ts'
import { getMockSession, setMockSession } from './session.ts'
import { adminNoteRoutes, readNoteForMock, readNoteList } from './adminNoteMocks.ts'
import { mockQuizAction, mockQuizItems, mockQuizReviews } from './quiz.ts'

import { adminReportRoutes } from './adminReportMocks.ts'
export type MockRequest = { method: string; path: string; query: URLSearchParams; body: unknown }
export type MockResponse = { status: number; body?: unknown }
import { adminGlossaryRoutes, readOperatorTerm } from './adminGlossaryMocks.ts'
import { agentRoutes } from './agent.ts'

export type Route = {
  method: string
  pattern: RegExp
  handle: (request: MockRequest, params: string[]) => MockResponse
}

// 오류 본문은 1.4 형식이다. message는 1.4.6의 영어 고정 문구를 그대로 쓴다.
export function mockError(status: number, code: string, message: string, detail?: string): MockResponse {
  const body: ApiErrorBody = { error: { code, message, request_id: 'r-mock-0001', ...(detail ? { detail } : {}) } }
  return { status, body }
}

const loginRequired = () => mockError(401, 'login_required', 'Login is required')
const notFound = () => mockError(404, 'not_found', 'Resource not found')

const publicNotes = () => readNoteList(null).notes.filter((note) => note.is_published !== false)

// 운영자 API의 가짜 응답이 맨 앞에서 부른다. 서버처럼 방문자는 401 login_required, 일반 사용자는 403 forbidden을 돌려주고,
// 운영자면 null이라 그대로 이어서 처리한다(backend/app/auth.py의 require_operator와 같은 규칙이다).
//   handle: () => operatorOnly() ?? { status: 200, body: ... }
export function operatorOnly(): MockResponse | null {
  const session = getMockSession()
  if (session === 'visitor') return loginRequired()
  if (session === 'member') return mockError(403, 'forbidden', 'Operator permission is required')
  return null
}

// 합성 계정. 실제 계정·비밀번호가 아니다. 역할 값은 서버 계약(member·operator)과 같다.
const ACCOUNTS = {
  'member@example.test': { password: 'example-password', role: 'member', display_name: '합성 사용자' },
  'operator@example.test': { password: 'example-password', role: 'operator', display_name: '합성 운영자' },
} as const

// E06 예시 2의 용어 7을 즐겨찾기했는지. 가짜 응답이 흉내 낸다.
let favoriteTerm7 = false
// 저장한 노트(최근에 저장한 순서)와 그때의 제목·과목
let favoriteNotes: { id: number; title: string; subjects: { id: number; name: string }[] }[] = []
// E05에 저장 여부를 더한다. 비공개 노트는 저장할 수 없고, is_favorite은 로그인했을 때만 준다.
const withFavorite = <T extends { id: number }>(body: T, published = true) => ({
  ...body, can_favorite: published, ...(getMockSession() === 'visitor' ? {} : { is_favorite: published && favoriteNotes.some((note) => note.id === body.id) }),
})
// E38로 기록한 최근 본 노트의 id. 앞이 가장 최근이다.
let recentNoteIds: number[] = []
// E10 가짜 응답이 같은 대상의 재신고(200)를 흉내 내려고 기억하는 신고 대상. 새로 고치면 비워진다.
const reportedTargets = new Set<string>()

export const SUBJECTS = [
  { id: 1, name: '네트워크', note_count: 2 },
  { id: 2, name: '운영체제', note_count: 1 },
  { id: 3, name: '데이터베이스', note_count: 1 },
]

export const NOTES = [
  { id: 11, title: '예시 노트 · 요청이 서버까지 가는 길', studied_on: '2026-10-14', subjects: [SUBJECTS[0]], parent_note_id: null },
  { id: 12, title: '예시 노트 · 프로세스가 번갈아 실행되는 이유', studied_on: '2026-10-09', subjects: [SUBJECTS[1]], parent_note_id: null },
  { id: 13, title: '예시 노트 · 인덱스가 조회를 빠르게 하는 방식', studied_on: '2026-10-02', subjects: [SUBJECTS[2]], parent_note_id: null },
  { id: 14, title: '예시 노트 · 캐시가 오래된 값을 돌려주는 경우', studied_on: '2026-09-27', subjects: [SUBJECTS[0]], parent_note_id: null },
].map((note) => ({ ...note, subjects: note.subjects.map(({ id, name }) => ({ id, name })) }))

const EXAMPLE_IMAGE =
  'data:image/svg+xml;utf8,' +
  encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="320" height="120"><rect width="320" height="120" fill="#dde2e9"/><text x="160" y="66" text-anchor="middle" font-size="20" fill="#16202f">EXAMPLE IMAGE</text></svg>')

const GLOSSARY_IMAGE =
  'data:image/svg+xml;utf8,' +
  encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="320" height="160"><rect width="320" height="160" fill="#dde2e9"/><text x="160" y="86" text-anchor="middle" font-size="20" fill="#16202f">합성 구조도</text></svg>')

// 노트 본문 속 label의 모든 위치를 glossary_spans 형식(코드포인트, 끝 제외)으로 만든다. 가짜 응답이 서버 계산을 흉내 낸다.
function spansOf(body: string, label: string, termId: number) {
  const spans: { term_id: number; start: number; end: number }[] = []
  for (let at = body.indexOf(label); at >= 0; at = body.indexOf(label, at + label.length)) {
    const start = [...body.slice(0, at)].length
    spans.push({ term_id: termId, start, end: start + [...label].length })
  }
  return spans
}

// 위치 계산 시험용 합성 노트: 제목·굵게·이스케이프·엔티티·목록·인라인 코드·코드 블록·이모지(UTF-16 두 칸)가 섞여 있다.
const RICH_BODY = [
  '## 프로세스 **스케줄링**',
  '',
  '😀 ExampleTerm 은 \\*별표\\* 와 &amp; 가 있는 글에서도 찾아요.',
  '',
  '- 첫째 항목 ExampleTerm',
  '- 둘째 `code ExampleTerm` 항목',
  '',
  '```js',
  'const a = ExampleTerm',
  '```',
  '',
  '끝 줄입니다.',
].join('\n')

const RICH_NOTE = {
  id: 12,
  revision: 1,
  title: '예시 노트 · 프로세스가 번갈아 실행되는 이유',
  studied_on: '2026-10-09',
  subjects: [{ id: 2, name: '운영체제' }],
  sources: [],
  body_markdown: RICH_BODY,
  images: {},
  glossary_terms: [{ term_id: 7, key: 'exampleterm', label: 'ExampleTerm' }],
  glossary_spans: spansOf(RICH_BODY, 'ExampleTerm', 7),
}

// E24로 이 세션에서 발급한 이메일. 같은 이메일을 다시 발급하면 409 email_exists를 시험할 수 있게 둔다(새로 고치면 사라진다).
const issuedEmails = new Set<string>()

// fields[].reason별 고정 문구(API spec 1.4.3, backend/app/errors.py FIELD_MESSAGES와 같다). 화면은 이 문구가 아니라 reason으로 분기한다.
const FIELD_MESSAGES: Record<string, string> = {
  required: 'Value is required',
  too_long: 'Value is too long',
  out_of_range: 'Value is out of range',
  invalid_format: 'Value format is invalid',
  invalid_value: 'Value is not allowed or refers to a missing item',
}

// 이 합성 이메일로 로그인하면 403 origin_not_allowed를 받는다. 화면 시험용이며 실제 계정이 아니다.
const BLOCKED_ORIGIN_EMAIL = 'blocked-origin@example.test'

const routes: Route[] = [
  ...adminReportRoutes,
  // CS Agent E27·E28·E30·E31·E32(MEG-255). E29의 가짜 SSE는 agent.ts의 openMockTurnStream이 따로 준다.
  ...agentRoutes,
  // 백엔드 상태 확인. 개발 서버 프록시가 실제 백엔드의 /health로 이어 주는 경로와 같은 모양이다.
  { method: 'GET', pattern: /^\/api\/health$/, handle: () => ({ status: 200, body: { status: 'ok' } }) },
  ...adminNoteRoutes,
  // E01 로그인. 맞지 않으면 사유를 구분하지 않고 401 invalid_credentials다.
  {
    method: 'POST',
    pattern: /^\/api\/auth\/login$/,
    handle: ({ body }) => {
      const { email, password } = (body ?? {}) as { email?: string; password?: string }
      // 허용되지 않은 주소에서 보낸 요청을 흉내 낸다(MEG-330). 실제 서버는 계정과 상관없이 Origin만 보고 403을 준다.
      if (email === BLOCKED_ORIGIN_EMAIL) return mockError(403, 'origin_not_allowed', 'Request origin is not allowed')
      const account = typeof email === 'string' && email in ACCOUNTS ? ACCOUNTS[email as keyof typeof ACCOUNTS] : null
      if (!account || account.password !== password) {
        return mockError(401, 'invalid_credentials', 'Invalid email or password')
      }
      setMockSession(account.role)
      return { status: 200, body: { user: { role: account.role, display_name: account.display_name } } }
    },
  },
  ...adminGlossaryRoutes,
  // E02 로그아웃. 세션이 없어도 204다.
  {
    method: 'POST',
    pattern: /^\/api\/auth\/logout$/,
    handle: () => {
      setMockSession('visitor')
      return { status: 204 }
    },
  },
  // E03 내 상태. 비로그인도 200이다.
  {
    method: 'GET',
    pattern: /^\/api\/me$/,
    handle: () => {
      const session = getMockSession()
      if (session === 'visitor') return { status: 200, body: { authenticated: false } }
      const account = session === 'operator' ? ACCOUNTS['operator@example.test'] : ACCOUNTS['member@example.test']
      return { status: 200, body: { authenticated: true, role: account.role, display_name: account.display_name } }
    },
  },
  // E04 과목·노트 목록. 운영자는 노트마다 공개 여부 등이 더 온다.
  {
    method: 'GET',
    pattern: /^\/api\/notes$/,
    // 운영자 노트 화면(E16~E18 가짜 응답)에서 만들거나 고친 노트가 목록에도 보이도록 그 저장소의 내용을 준다.
    handle: ({ query }) => {
      const body: NoteListResponse = readNoteList(query.get('subject_id'))
      return { status: 200, body }
    },
  },
  // E05 노트 읽기. 예시 1의 노트 11과, 마크다운 문법·이모지가 섞인 시험용 노트 12만 있다.
  {
    method: 'GET',
    pattern: /^\/api\/notes\/(\d+)$/,
    handle: (_request, [noteId]) => {
      // 운영자가 노트 화면에서 만들거나 고친 노트는 그 저장소의 내용을 준다. 비공개로 바꾸거나 삭제한 노트는 예시 노트라도 404다.
      const stored = readNoteForMock(Number(noteId))
      if (stored?.kind === 'hidden') return notFound()
      if (stored?.kind === 'found') return { status: 200, body: withFavorite(stored.body, stored.published) }
      if (noteId === '12') return { status: 200, body: withFavorite(RICH_NOTE) }
      if (noteId !== '11') return notFound()
      return {
        status: 200,
        body: withFavorite({
          id: 11,
          revision: 3,
          title: 'Example Note',
          studied_on: '2026-10-14',
          subjects: [{ id: 1, name: '네트워크' }],
          sources: [{ url: 'https://example.test/doc', label: '예시 문서' }],
          body_markdown: '이 노트는 ExampleTerm 을 설명합니다. UnknownWord 는 사전에 없습니다. ![그림](note-image:blk-1)',
          images: {
            // 예시 1은 https://storage.example.test/... URL이다. 가짜 응답에서도 그림이 보이도록 같은 모양의 data URL을 쓴다.
            'blk-1': { url: EXAMPLE_IMAGE, alt: '그림', expires_at: '2026-10-23T05:35:00Z' },
          },
          glossary_terms: [{ term_id: 7, key: 'exampleterm', label: 'ExampleTerm' }],
          glossary_spans: [{ term_id: 7, start: 6, end: 17 }],
        }),
      }
    },
  },
  // E06 용어 바텀시트. 예시 2의 용어 7만 있고, 방문자에게는 is_favorite 키가 없다.
  {
    method: 'GET',
    pattern: /^\/api\/glossary\/(\d+)$/,
    handle: (_request, [termId]) => {
      // 운영자가 용어 사전 화면(E19~E23 가짜 응답)에서 만든 용어는 그 저장소의 내용을 준다.
      const operatorTerm = readOperatorTerm(Number(termId))
      if (operatorTerm) return { status: 200, body: operatorTerm }
      if (termId !== '7') return notFound()
      const body = {
        term: { id: 7, key: 'exampleterm', label: 'ExampleTerm' },
        body_markdown: '합성 설명 문장입니다.',
        // 예시 2는 https://storage.example.test/... URL이다. 가짜 응답에서도 그림이 보이도록 같은 모양의 data URL을 쓴다.
        images: [{ id: 3, url: GLOSSARY_IMAGE, alt: '합성 구조도' }],
      }
      return { status: 200, body: getMockSession() === 'visitor' ? body : { ...body, is_favorite: favoriteTerm7 } }
    },
  },
  // E07 용어 열람 기록. 방문자는 오류 없이 recorded가 false다.
  {
    method: 'POST',
    pattern: /^\/api\/term-views$/,
    handle: () => ({ status: 200, body: { recorded: getMockSession() !== 'visitor' } }),
  },
  // E09 AI 설명. 방문자는 항상 401 login_required다. 로그인한 사용자는 예시 노트 11의 선택 위치로 세 갈래 응답을 받는다(3절 예시 3).
  //  - UnknownWord(27~38): 새로 만든 공유 설명, ExampleTerm(6~17): 사전에 있는 용어, 그 밖: 저장하지 않는 1회용 설명
  {
    method: 'POST',
    pattern: /^\/api\/ai\/explanations$/,
    handle: ({ body }) => {
      if (getMockSession() === 'visitor') return loginRequired()
      const { note_id, selection } = (body ?? {}) as { note_id?: number; selection?: { start?: number; end?: number } }
      if (note_id !== 11 || !selection) return notFound()
      if (selection.start === 27 && selection.end === 38) {
        return {
          status: 200,
          body: {
            source: 'ai',
            term: { id: 12, key: 'unknownword', label: 'UnknownWord' },
            explanation: { id: 31, body: '합성 AI 설명입니다.', review_status: 'pending', cached: false },
            reportable: true,
            is_favorite: false,
          },
        }
      }
      if (selection.start === 6 && selection.end === 17) {
        return {
          status: 200,
          body: {
            source: 'glossary',
            term: { id: 7, key: 'exampleterm', label: 'ExampleTerm' },
            body_markdown: '합성 설명 문장입니다.',
            images: [{ id: 3, url: GLOSSARY_IMAGE, alt: '합성 구조도' }],
            is_favorite: false,
          },
        }
      }
      return { status: 200, body: { source: 'ai', term: null, explanation: { id: null, body: '합성 1회용 AI 설명입니다.' }, reportable: false } }
    },
  },
  // E40 오늘의 퀴즈 모달. 다른 화면의 시험을 가리지 않게 늘 띄우지 않는다고 답한다. 띄우는 경우는 quizPrompt.spec.ts가 합성 HTTP 응답으로 본다.
  {
    method: 'GET',
    pattern: /^\/api\/quiz\/prompt$/,
    handle: () => getMockSession() === 'visitor' ? loginRequired() : { status: 200, body: { show: false, quiz_date: '2026-10-23', kind: null } },
  },
  // E11 오늘의 퀴즈. 방문자는 401 login_required, 로그인한 사용자는 예시 5의 ready(둘째 문항은 이미 답함)를 받는다. 답하기 전 문항에는 정답·해설이 없다.
  // 그 밖의 다섯 상태(not_open·none·generating·failed·ai_limit_reached)는 가짜 응답이 아니라 시험의 합성 HTTP 응답으로 만든다.
  {
    method: 'POST',
    pattern: /^\/api\/quiz\/today$/,
    handle: () => {
      if (getMockSession() === 'visitor') return loginRequired()
      return {
        status: 200,
        body: {
          status: 'ready',
          quiz_date: '2026-10-23',
          carried_over: false,
          items: mockQuizItems(),
        },
      }
    },
  },
  // E10 신고. 방문자는 401 login_required다. 로그인한 사용자는 AI 설명 31·퀴즈 문항 41·42만 신고할 수 있고(그 밖은 404),
  // 같은 대상을 다시 신고하면 200으로 기존 신고를 돌려준다(예시 7).
  {
    method: 'POST',
    pattern: /^\/api\/reports$/,
    handle: ({ body }) => {
      if (getMockSession() === 'visitor') return loginRequired()
      const { target } = (body ?? {}) as { target?: { type?: string; id?: number } }
      const known = (target?.type === 'ai_explanation' && target.id === 31) || (target?.type === 'quiz_item' && (target.id === 41 || target.id === 42))
      if (!known) return notFound()
      const key = `${target.type}:${target.id}`
      const again = reportedTargets.has(key)
      reportedTargets.add(key)
      return { status: again ? 200 : 201, body: { id: 5, status: 'open' } }
    },
  },
  // E33 즐겨찾기 목록. 용어 7 하나만 켜고 끌 수 있다.
  {
    method: 'GET',
    pattern: /^\/api\/favorites$/,
    handle: () => getMockSession() === 'visitor' ? loginRequired()
      : { status: 200, body: { favorites: favoriteTerm7 ? [{ term: { id: 7, label: 'ExampleTerm' }, favorited_at: '2026-12-29T03:00:00Z' }] : [] } },
  },
  // E08 즐겨찾기. 방문자는 항상 401 login_required다.
  {
    method: 'PUT',
    pattern: /^\/api\/favorites\/(\d+)$/,
    handle: ({ body }, [termId]) => {
      if (getMockSession() === 'visitor') return loginRequired()
      if (termId !== '7') return notFound()
      favoriteTerm7 = Boolean((body as { favorited?: boolean } | undefined)?.favorited)
      return { status: 200, body: { term_id: 7, is_favorite: favoriteTerm7 } }
    },
  },
  // E35 노트 즐겨찾기 목록, E36 저장·해제
  {
    method: 'GET',
    pattern: /^\/api\/note-favorites$/,
    handle: () => getMockSession() === 'visitor' ? loginRequired()
      : { status: 200, body: { notes: favoriteNotes.map((note) => ({ note, favorited_at: '2026-12-31T03:00:00Z' })) } },
  },
  {
    method: 'PUT',
    pattern: /^\/api\/note-favorites\/(\d+)$/,
    handle: ({ body }, [noteId]) => {
      if (getMockSession() === 'visitor') return loginRequired()
      const id = Number(noteId)
      const favorited = Boolean((body as { favorited?: boolean } | undefined)?.favorited)
      if (!favorited) favoriteNotes = favoriteNotes.filter((note) => note.id !== id)
      else if (!favoriteNotes.some((note) => note.id === id)) {
        const stored = readNoteForMock(id)
        const found = stored?.kind === 'found' ? (stored.published ? stored.body : null) : stored?.kind === 'hidden' ? null
          : id === 12 ? RICH_NOTE : id === 11 ? { id: 11, title: 'Example Note', subjects: [{ id: 1, name: '네트워크' }] } : null
        if (!found) return notFound()
        favoriteNotes = [{ id, title: found.title, subjects: found.subjects }, ...favoriteNotes]
      }
      return { status: 200, body: { note_id: id, is_favorite: favorited } }
    },
  },
  // E37 최근 본 노트 목록, E38 기록, E39 지우기. 비공개 노트는 기록하지 않고 목록에도 없다.
  {
    method: 'GET',
    pattern: /^\/api\/recent-notes$/,
    handle: () => {
      if (getMockSession() === 'visitor') return loginRequired()
      const open = publicNotes()
      return { status: 200, body: { notes: recentNoteIds.flatMap((id) => open.filter((note) => note.id === id).map(({ title }) => ({ id, title }))) } }
    },
  },
  {
    method: 'PUT',
    pattern: /^\/api\/recent-notes\/(\d+)$/,
    handle: (_, [noteId]) => {
      if (getMockSession() === 'visitor') return loginRequired()
      const id = Number(noteId)
      if (!publicNotes().some((note) => note.id === id)) return notFound()
      recentNoteIds = [id, ...recentNoteIds.filter((each) => each !== id)].slice(0, 20)
      return { status: 204 }
    },
  },
  {
    method: 'DELETE',
    pattern: /^\/api\/recent-notes\/(\d+)$/,
    handle: (_, [noteId]) => {
      if (getMockSession() === 'visitor') return loginRequired()
      recentNoteIds = recentNoteIds.filter((each) => each !== Number(noteId))
      return { status: 204 }
    },
  },
  // E24 계정 발급(POST /api/admin/users, 운영자만). 요청 본문은 백엔드 CreateAccountRequest와 같다: { email, display_name, initial_password }(모르는 필드는 422).
  // 이미 있는 이메일은 409 conflict(detail email_exists), 값이 잘못되면 422 validation_failed와 fields[]다. 새로 만든 계정은 일반 사용자(member)다.
  {
    method: 'POST',
    pattern: /^\/api\/admin\/users$/,
    handle: ({ body }) => {
      const denied = operatorOnly()
      if (denied) return denied
      const input = (body ?? {}) as Record<string, unknown>
      const { email, display_name: displayName, initial_password: password } = input
      const fields: FieldError[] = []
      const bad = (name: string, reason: string) => fields.push({ name, reason, message: FIELD_MESSAGES[reason] })
      for (const name of Object.keys(input)) {
        if (!['email', 'display_name', 'initial_password'].includes(name)) bad(name, 'invalid_format')
      }
      if (typeof email !== 'string' || email.trim() === '') bad('email', 'required')
      else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) bad('email', 'invalid_format')
      if (typeof displayName !== 'string' || displayName.trim() === '') bad('display_name', 'required')
      else if (displayName.trim().length > 100) bad('display_name', 'too_long')
      if (typeof password !== 'string' || password === '') bad('initial_password', 'required')
      else if ([...password].length < 8) bad('initial_password', 'out_of_range')
      else if (new TextEncoder().encode(password).length > 72) bad('initial_password', 'too_long')
      if (fields.length > 0) {
        const error: ApiErrorBody = { error: { code: 'validation_failed', message: 'One or more fields are invalid', request_id: 'r-mock-0001', fields } }
        return { status: 422, body: error }
      }
      const normalized = (email as string).trim().toLowerCase()
      if (normalized in ACCOUNTS || issuedEmails.has(normalized)) {
        return mockError(409, 'conflict', 'An account with this email already exists', 'email_exists')
      }
      issuedEmails.add(normalized)
      return { status: 201, body: { user: { email: normalized, display_name: (displayName as string).trim(), role: 'member' } } }
    },
  },
]

// 등록되지 않은 엔드포인트는 404 not_found로 답한다. 실제 백엔드에 없는 경로를 부른 것과 같다.
export function handleMock(request: MockRequest): MockResponse {
  if (/^\/api\/quiz\/(items|reviews)/.test(request.path)) {
    if (getMockSession() === 'visitor') return loginRequired()
    if (request.method === 'GET' && request.path === '/api/quiz/reviews') return { status: 200, body: { items: mockQuizReviews() } }
    const result = mockQuizAction(request)
    if (result) return result
  }
  for (const route of routes) {
    if (route.method !== request.method) continue
    const match = route.pattern.exec(request.path)
    if (match) return route.handle(request, match.slice(1))
  }
  return notFound()
}
