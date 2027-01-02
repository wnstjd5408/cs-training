// API spec v0.2의 요청·응답 모양 중 화면 공통 기반이 쓰는 것만 둔다. 화면별 응답 타입은 그 화면 티켓에서 더한다.

// 서버 계약의 역할 값이다. DB(profiles.role)와 E01·E03·E24 모두 'operator'와 'member'만 쓴다. 화면에서는 member를 "사용자"로 부른다.
export type Role = 'member' | 'operator'

// 1.4 오류 응답. 클라이언트는 code·detail·fields[].reason으로 분기한다. message는 영어 고정 문구라 분기에 쓰지 않는다.
export type FieldError = { name: string; reason: string; message: string }

export type ApiErrorBody = {
  error: {
    code: string
    message: string
    request_id: string
    detail?: string
    fields?: FieldError[]
    retry_after_seconds?: number
    // CS Agent E29의 409 in_progress·turn_in_progress에만 온다. 진행 중인 그 턴을 E30으로 이어 볼 때 쓴다(MEG-255).
    turn_id?: string
  }
}

// E01 POST /api/auth/login
export type LoginRequest = { email: string; password: string }
export type LoginResponse = { user: { role: Role; display_name: string } }

// E03 GET /api/me. 비로그인·비활성도 200이고 authenticated가 false다.
export type MeResponse = { authenticated: boolean; role?: Role; display_name?: string }

// E04 GET /api/notes. 운영자는 노트마다 is_published, revision, needs_review가 더 온다.
export type NoteListResponse = {
  subjects: { id: number; name: string; note_count: number }[]
  notes: {
    id: number
    title: string
    studied_on: string | null
    subjects: { id: number; name: string }[]
    parent_note_id: number | null
    is_published?: boolean
    revision?: number
    needs_review?: boolean
  }[]
}

// E05 GET /api/notes/{id}. glossary_spans의 start·end는 body_markdown 원문의 유니코드 코드포인트 위치이고 끝은 포함하지 않는다(2026-10-30 결정).
// images의 키는 본문 `note-image:<키>` 토큰이다. url은 서명 URL이라 expires_at 뒤에는 열리지 않을 수 있어 E05를 다시 불러 새로 받는다.
export type NoteReadResponse = {
  id: number
  revision: number
  title: string
  studied_on: string | null
  subjects: { id: number; name: string }[]
  sources: { url: string; label: string }[]
  body_markdown: string
  images: Record<string, { url: string; alt: string; expires_at: string }>
  glossary_terms: { term_id: number; key: string; label: string }[]
  glossary_spans: { term_id: number; start: number; end: number }[]
  // 운영자가 연 비공개 노트만 false다.
  can_favorite: boolean
  // 로그인했을 때만 온다.
  is_favorite?: boolean
}

// E06 GET /api/glossary/{term_id}. 사전에 없는 용어(AI로만 설명된 용어 포함)는 404다. is_favorite는 로그인했을 때만 온다.
// images[].url은 서버의 IMAGE_STORAGE가 supabase면 공개 주소, s3면 5분 서명 URL이다(MEG-350). 안 열리면 E06을 다시 불러 새 값을 받는다.
export type GlossaryResponse = {
  term: { id: number; key: string; label: string }
  body_markdown: string
  images: { id: number; url: string; alt: string }[]
  is_favorite?: boolean
}

// E07 POST /api/term-views. 방문자는 오류 없이 recorded가 false다.
export type TermViewResponse = { recorded: boolean }

// E08 PUT /api/favorites/{term_id}
export type FavoriteResponse = { term_id: number; is_favorite: boolean }

// E33 GET /api/favorites. 최근에 추가한 순서다. favorited_at은 UTC 초 단위(Z)다.
export type FavoriteListResponse = { favorites: { term: { id: number; label: string }; favorited_at: string }[] }

// E37 GET /api/recent-notes. 최근에 본 순서이고 지금 읽는 노트도 들어 있다. E38 PUT(기록)·E39 DELETE(지우기) /api/recent-notes/{note_id}는 본문 없이 204다.
export type RecentNoteListResponse = { notes: { id: number; title: string }[] }

// E35 GET /api/note-favorites. 최근에 저장한 순서다. 비공개 노트는 빠진다.
export type NoteFavoriteListResponse = { notes: { note: { id: number; title: string; subjects: { id: number; name: string }[] }; favorited_at: string }[] }

// E36 PUT /api/note-favorites/{note_id}
export type NoteFavoriteResponse = { note_id: number; is_favorite: boolean }

// E09 POST /api/ai/explanations. 헤더 Idempotency-Key. selection은 body_markdown 원문의 코드포인트 위치이고 끝은 포함하지 않는다.
export type ExplainRequest = { note_id: number; note_revision: number; selection: { start: number; end: number } }

// 응답은 세 갈래다(3절 예시 3). source가 ai이고 term이 null이면 저장하지 않는 1회용 설명이라 즐겨찾기·신고·열람 기록이 없다.
export type ExplainResponse =
  | {
      source: 'ai'
      term: { id: number; key: string; label: string } | null
      explanation: { id: number | null; body: string; review_status?: string; cached?: boolean }
      reportable: boolean
      is_favorite?: boolean
    }
  | {
      source: 'glossary'
      term: { id: number; key: string; label: string }
      body_markdown: string
      images: { id: number; url: string; alt: string }[]
      is_favorite?: boolean
    }

// E10 POST /api/reports (3절 예시 7). 새 신고는 201, 같은 사용자·같은 대상의 열린 신고가 이미 있으면 200으로 기존 id를 돌려준다.
export type ReportTarget = { type: 'ai_explanation' | 'quiz_item'; id: number }
export type ReportRequest = { target: ReportTarget; body: string }
export type ReportResponse = { id: number; status: string }

// 설명을 본 뒤 스스로 고른 결과(E43)
export type QuizRating = 'can_explain' | 'confused' | 'review_again'
export type QuizTerm = { id: number; label: string; has_entry: boolean }

// 설명을 본 문제에만 오는 값(E11·E12·E42). usage_note와 pitfall_note는 값이 있을 때만 온다.
export type QuizExplanation = {
  correct_answer: string
  explanation: string
  usage_note?: string
  pitfall_note?: string
  your_answer?: string | null
  answered_on?: string | null
}

// E11 POST /api/quiz/today의 문제 하나. 설명을 보기 전(revealed: false)에는 정답·설명·내 답이 오지 않는다.
// 난이도(difficulty)도 오지만 화면에 쓰지 않는다.
export type QuizItem = {
  id: number
  // review는 전에 고른 결과 때문에 다시 나온 문제다
  kind: 'new' | 'review'
  question: string
  term: QuizTerm | null
  revealed: boolean
  answered: boolean
  rating: QuizRating | null
  next_review_on: string | null
  followups: { seq: number; question: string; answered: boolean }[]
  can_request_followup: boolean
} & Partial<QuizExplanation>

// E42 POST /api/quiz/items/{id}/reveal
export type QuizRevealResponse = { item_id: number; rating: QuizRating | null; next_review_on: string | null } & QuizExplanation
// E43 PUT /api/quiz/items/{id}/rating
export type QuizRatingResponse = { item_id: number; rating: QuizRating; next_review_on: string | null }

// E44 GET /api/quiz/reviews. skipped면 다시 나온 날 설명을 봤지만 고르지 않은 문제다.
export type QuizReview = { id: number; question: string; term: QuizTerm | null; rating: QuizRating; skipped: boolean; next_review_on: string }
export type QuizReviewsResponse = { items: QuizReview[] }

// E40 GET /api/quiz/prompt. 모달을 띄울지와 문구의 종류
export type QuizPromptResponse = { show: true; quiz_date: string; kind: 'new' | 'review' } | { show: false; quiz_date: string; kind: null }

export type QuizTodayResponse =
  | { status: 'ready'; quiz_date: string; carried_over: boolean; items: QuizItem[] }
  | { status: 'not_open' }
  | { status: 'none' }
  | { status: 'generating'; retry_after_seconds?: number }
  | { status: 'failed' }
  | { status: 'ai_limit_reached' }
