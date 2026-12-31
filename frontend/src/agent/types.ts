// CS Agent 'AI에게 질문'의 요청·응답 모양(API spec v0.2 3~6절 E27~E32, MEG-255)과 웹 검색(API spec v0.3 E34, MEG-390).
// 서버 구현(backend/app/agent.py, agent_access.py, agent_turns.py, agent_sources.py)이 실제로 내보내는 필드에 맞췄다.
// 화면은 이 타입만 쓰고, 서버 필드 이름이 바뀌면 이 파일과 agent/api.ts만 고친다.

export type AgentOrigin = 'note' | 'wiki' | 'none'
// 우리 자료의 출처 종류. 웹 출처는 E32로 열지 않아 여기에 넣지 않고 WebSource로 따로 둔다(노트·위키로 잘못 표시하지 않게).
export type SourceKind = 'note' | 'wiki'

// 3절 selection. start·end는 노트 원문의 유니코드 코드포인트 위치이고 끝은 포함하지 않는다(E09와 같은 규칙).
export type AgentSelection = {
  selection_id: string
  note_id: number
  note_revision: number
  start: number
  end: number
  text_preview: string
  revision_changed: boolean
}

// 3절 conversation(E27 응답, E28 응답의 앞부분).
export type AgentConversation = {
  conversation_id: string
  topic_label: string
  origin: AgentOrigin
  note?: { note_id: number; note_revision: number; title: string }
  // 위키에서 연 대화(origin wiki)의 사전 항목 `glossary:{term_id}`(MEG-252, MEG-254)
  wiki_ref?: string
  context_selections: AgentSelection[]
  created_at: string
}

export type QuestionKind = 'free' | 'suggested' | 'preset'
export type QuestionPreset = 'detail' | 'simple' | 'example'

// 가린 턴(hidden)의 추천 질문은 text가 빠진다(agent_access.turn_payload).
export type AgentQuestion = {
  kind: QuestionKind
  text?: string
  preset?: QuestionPreset
  from_turn_id?: string
}

export type TurnStatus = 'running' | 'completed' | 'cancelled' | 'failed'
// failed의 원인. limit는 사용 제한 화면(S12), 나머지는 요청 실패 화면(S8)이다.
export type TurnFailure = 'error' | 'interrupted' | 'limit'
export type AgentStep = 'understand' | 'retrieve' | 'compose'

// 5.2 출처. 출처를 열 때는 E32(turn_id + ref)를 부른다. 모델이 만든 주소는 쓰지 않는다.
export type DocSource = {
  ref: number
  source_kind: SourceKind
  title: string
  section?: string
  excerpt?: string
  cited_revision: number
}

// 웹 출처(v0.3). 번호는 노트 출처에 이어서 매긴다. E32를 부르지 않고(404) 받은 발췌와 원문 링크를 보여 준다.
// title·excerpt는 외부 글이라 글자 그대로만 그린다(HTML·마크다운 금지). 30일이 지나면 excerpt가 빠진다.
export type WebSource = {
  ref: number
  source_kind: 'web'
  title: string
  excerpt?: string
  url: string
  site: string
  retrieved_at: string
}

export type AgentSource = DocSource | WebSource

// 5.3 그림. 노트 근거 기간에는 diagram만 온다. image의 모양은 spec Q1에서 정한다.
export type AgentFigure = {
  figure_id?: string
  kind?: 'image' | 'diagram'
  mermaid?: string
  image?: unknown
  caption: string
  alt_text: string
  source_refs: number[]
  // 그림을 둘 절 번호(1부터). 서버 출력 검증이 sections 범위 안인지 확인한다.
  after_section: number
}

export type AgentSection = { heading?: string; body: string }

// 5절 turn.result. state마다 담는 필드가 다르다.
export type AnsweredResult = {
  state: 'answered'
  sections: AgentSection[]
  sources?: AgentSource[]
  figures?: AgentFigure[]
  suggestions?: string[]
}
export type PartialResult = {
  state: 'partial'
  sections: AgentSection[]
  limitation: string
  sources?: AgentSource[]
  figures?: AgentFigure[]
  suggestions?: string[]
}
export type ClarifyResult = {
  state: 'clarify'
  clarify: { prompt: string; options: { option_id: string; label: string }[] }
}
export type NoEvidenceResult = {
  state: 'no_evidence'
  notice_code: string
  next_actions: string[]
}
export type CorrectionResult = {
  state: 'correction'
  sections: AgentSection[]
  corrections: { note_excerpt: string; corrected: string; source_refs: number[] }[]
  unresolved?: string[]
  sources?: AgentSource[]
  figures?: AgentFigure[]
  suggestions?: string[]
}
export type TopicCheckResult = {
  state: 'topic_check'
  topic_check: { current_topic: string }
}
export type AgentResult =
  | AnsweredResult
  | PartialResult
  | ClarifyResult
  | NoEvidenceResult
  | CorrectionResult
  | TopicCheckResult

// 웹 검색을 쓰지 않고 넘어간 까닭(v0.3 E29). 넘어가도 노트 답변은 계속한다.
export type WebSkipReason = 'unavailable' | 'preset' | 'too_long' | 'empty_query' | 'daily_limit' | 'monthly_limit'

// 턴의 웹 검색 결과. 켜지 않은 질문이면 null이다. not_found는 쓸 자료가 없었거나 답이 인용하지 않은 것이다.
export type TurnWeb = {
  status: 'searching' | 'cited' | 'not_found' | 'failed' | 'skipped'
  reason: WebSkipReason | null
}

// 3절 turn(E28 turns[], E29 result 이벤트, E30 응답). 가린 턴은 result가 없고 hidden이 있다.
export type AgentTurn = {
  turn_id: string
  seq: number
  question: AgentQuestion
  status: TurnStatus
  created_at: string
  finished_at?: string
  failure?: TurnFailure
  // running일 때 지금 단계(E30). 스트림이 끊긴 뒤 화면이 단계 표시를 이어 갈 때 쓴다.
  step?: AgentStep
  result?: AgentResult
  web?: TurnWeb | null
  hidden?: { reason: 'source_revoked'; retry_allowed: boolean }
}

// E28 GET /api/ai/conversations/{conversation_id}
export type AgentConversationWithTurns = AgentConversation & { turns: AgentTurn[] }

// E30 GET /api/ai/turns/{turn_id}. running이면 다시 조회할 간격(초)이 함께 온다.
export type AgentTurnRead = AgentTurn & { retry_after_seconds?: number }

// E31 POST /api/ai/turns/{turn_id}/cancel
export type AgentCancelResponse = { turn_id: string; status: 'cancelled'; question: AgentQuestion }

// E32 GET /api/ai/turns/{turn_id}/sources/{ref}
export type AgentSourceView = {
  ref: number
  source_kind: SourceKind
  // 출처 원본 식별자. 노트는 노트 ID 문자열, 위키는 `glossary:{term_id}`다(MEG-254 결정 3에서 더한 필드라 없을 수도 있다).
  source_id?: string
  title: string
  section: string | null
  cited_revision: number
  paragraph_text: string
  highlight: unknown
  changed_since_cited: boolean
}

// 위키 출처에서 용어 시트를 연다(MEG-254). term_id와 시트 제목(출처 제목 = 용어 이름)을 받는다.
export type OpenTerm = (termId: number, label: string) => void

// E27 POST /api/ai/conversations 요청
export type CreateConversationRequest =
  | { origin: 'note'; note_id: number; note_revision: number; selection: { start: number; end: number } }
  | { origin: 'wiki'; wiki_ref: string }
  | { origin: 'none' }

// E29 POST /api/ai/conversations/{conversation_id}/turns 요청
export type AskQuestion =
  | { kind: 'free'; text: string }
  | { kind: 'suggested'; text: string; from_turn_id: string }
  | { kind: 'preset'; preset: QuestionPreset }

export type AskReply =
  | { turn_id: string; clarify_option_id: string }
  | { turn_id: string; text: string }
  | { turn_id: string; topic_choice: 'continue' }

// question은 다시 묻기(retry_of_turn_id)에서만 생략한다. 서버가 대상 턴에 저장된 질문을 쓴다(MEG-257).
// 가린 추천 질문 턴은 응답에서 질문 글이 빠지므로 화면은 질문을 보내지 않는다.
export type AskTurnRequest = {
  question?: AskQuestion
  add_selections?: { note_id: number; note_revision: number; start: number; end: number }[]
  exclude_selection_ids?: string[]
  reply?: AskReply | null
  retry_of_turn_id?: string | null
  // '웹도 함께 찾기' 스위치 값(v0.3). 서버는 저장하지 않으므로 질문마다 보낸다. + 버튼이 없으면 보내지 않는다.
  web_search?: boolean
}

// E34 GET /api/ai/web-search. 화면 안내용이고, 실제 한도는 E29가 다시 확인한다.
export type WebSearchStatus = {
  available: boolean
  reason: 'unavailable' | 'daily_limit' | 'monthly_limit' | null
  remaining_today?: number
  daily_limit?: number
  resets_at?: string
}

// 6절 진행 이벤트. result·error가 마지막 이벤트다.
export type StepEventData = { step: AgentStep; state: 'current' | 'done'; paragraph_count?: number; source_kind?: SourceKind }
// 웹 검색 진행(v0.3). 결과는 한 번에 온다. 끊긴 뒤 E30으로 이어 보면 results는 없다.
export type WebFound = { title: string; url: string; site: string }
export type WebEventData =
  | { status: 'searching' }
  | { status: 'done'; results: WebFound[] }
  | { status: 'failed' }
  | { status: 'skipped'; reason?: WebSkipReason }
export type TurnEvent =
  | { type: 'turn'; data: { turn_id: string; seq: number } }
  | { type: 'step'; data: StepEventData }
  | { type: 'web'; data: WebEventData }
  | { type: 'delayed' }
  | { type: 'result'; data: AgentTurn }
  | { type: 'error'; data: { code: string; message: string; request_id: string; retry_after_seconds?: number } }
