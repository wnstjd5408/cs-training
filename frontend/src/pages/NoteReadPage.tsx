import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import { Link, useParams } from 'react-router'
import { apiFetch, isApiError } from '../api/client.ts'
import type { NoteReadResponse } from '../api/types.ts'
import { AccountMenu } from '../account/AccountMenu.tsx'
import { useAuth } from '../auth/useAuth.ts'
import { AiExplainSheet } from '../ai/AiExplainSheet.tsx'
import { isRoomyReadWidth, useRoomyReadLayout, useWideLayout } from '../components/useWideLayout.ts'
import { toCodePointRange } from '../ai/explain.ts'
import { AppHeader, Button, LinkButton, SelectionAction, StateMessage } from '../components/index.ts'
import { cx } from '../components/cx.ts'
import { beginNoteRead, clearNoteFavorites, readNoteFavorite } from '../favorites/noteFavorites.ts'
import { NoteStar } from '../favorites/NoteStar.tsx'
import { useFavorites } from '../favorites/useFavorites.ts'
import { useStarForSession } from '../favorites/useStarForSession.ts'
import { TermSheet } from '../glossary/TermSheet.tsx'
import { isLoginRequired } from '../loginPrompt/isLoginRequired.ts'
import { LOGIN_PROMPT_MESSAGES } from '../loginPrompt/messages.ts'
import { useLoginPrompt } from '../loginPrompt/useLoginPrompt.ts'
import { NoteBody } from '../notes/NoteBody.tsx'
import { sourceRangeOfSelection } from '../notes/selection.ts'
import { useMaintenance } from '../maintenance/useMaintenance.ts'
import { refreshRecentNotes } from '../recentNotes/recentNotes.ts'
import { useRecentNotesShown } from '../recentNotes/useRecentNotesShown.ts'
import { useRecordRecentNote } from '../recentNotes/useRecordRecentNote.ts'
import { userPaths } from '../routes/paths.ts'
import type { ExplainTarget } from '../ai/explain.ts'
import { AgentPanel } from '../agent/AgentPanel.tsx'
import { FRESH_CONTEXT, INITIAL_AGENT_UI, agentAccessLost } from '../agent/agentUi.ts'
import type { AgentUi } from '../agent/agentUi.ts'
import { AgentAccessLostDocument, AgentSourceDocument } from '../agent/AgentSourceDocument.tsx'
import { shownAgentView, useAgentView } from '../agent/agentView.ts'
import { AGENT_MESSAGES } from '../agent/messages.ts'
import { PANEL_WIDTH_DEFAULT, READ_SIDEBAR_WIDTH, clampPanelWidth, viewportWidth } from '../agent/panelWidth.ts'
import { AGENT_DISABLED_BY_BUILD, closeAgentEntry, closeWikiEntry, useAgentEntryClosed, useWikiEntryOpen, wikiRef } from '../agent/availability.ts'
import type { TermSheetAsk } from '../glossary/TermSheet.tsx'
import { useAgentConversation } from '../agent/useAgentConversation.ts'
import { useAgentSource } from '../agent/useAgentSource.ts'
import type { OpenSource } from '../agent/useAgentSource.ts'
import { NoteListSidebar, SidebarToggle } from './NoteListSidebar.tsx'
import { SidebarFavorites } from './SidebarFavorites.tsx'
import { SidebarRecentNotes } from './SidebarRecentNotes.tsx'
import { SidebarIcon } from './SidebarIcon.tsx'
import { useSidebarClosed } from './sidebarState.ts'
import { useSidebarSubjects } from './sidebarSubjects.ts'
import { KeepReadingPlace } from './KeepReadingPlace.ts'
import { useSidebar } from './useSidebar.ts'
import sidebarStyles from './NoteListSidebar.module.css'
import styles from './NoteReadPage.module.css'

// 노트 선택 버튼('AI 설명' 또는 'AI에게 질문') 크기·간격(px). 선택 영역의 손잡이와 겹치지 않도록 선택 끝에서 조금 띄운다.
const BUTTON_GAP = 24
const BUTTON_WIDTH = 100

type PickedText = { start: number; end: number; top: number; left: number }

// 화면 문구. 임시이며 확정되면 이 한 곳만 고친다(PR에 기록).
const MESSAGES = {
  loading: '노트를 불러오는 중이에요',
  notFound: '찾을 수 없는 노트예요',
  notFoundAction: '노트 목록으로',
  failed: '노트를 불러오지 못했어요',
  rateLimited: '요청이 많아요. 잠시 뒤에 다시 시도해 주세요.',
  retry: '다시 시도',
  termHint: '밑줄 친 용어를 누르면 여기에 설명이 나와요.',
}

const subjectSearch = (id?: number) => id === undefined ? '' : new URLSearchParams({ subject_id: String(id) }).toString()

// readIn은 이 응답을 부른 때의 세션 번호다.
type Result = { key: string; data: NoteReadResponse; readIn: number } | { key: string; error: 'not_found' | 'failed' | 'rate_limited' }

export default function NoteReadPage() {
  const { noteId = '' } = useParams()
  // 노트가 바뀌면 이전 노트의 상태(펼친 시트·이미지 실패)를 버린다.
  return <NoteRead key={noteId} noteId={noteId} />
}

function NoteRead({ noteId }: { noteId: string }) {
  const auth = useAuth()
  const { handleLoginRequired, openLoginPrompt, closeLoginPrompt, panelOpen: loginPanelOpen } = useLoginPrompt()
  const { handleMaintenance } = useMaintenance()
  const [attempt, setAttempt] = useState(0)
  const [result, setResult] = useState<Result | null>(null)
  // 열린 용어 시트. openId는 열 때마다 올라가 같은 용어를 다시 열어도 새로 불러온다.
  // wikiLabel이 있으면 위키 출처의 '용어 시트 열기'로 연 시트다(MEG-254). 이 노트의 강조 용어가 아닐 수 있어 제목을 출처에서 받는다.
  const [openTerm, setOpenTerm] = useState<{ termId: number; openId: number; wikiLabel?: string } | null>(null)
  const openCount = useRef(0)
  // 본문에서 고른 글(원문 위치와 버튼 위치). 위치를 계산하지 못하는 선택이면 null이라 AI 설명 버튼이 보이지 않는다.
  const [pick, setPick] = useState<PickedText | null>(null)
  // 열린 AI 설명 시트. 요청 위치·개정은 버튼을 누른 때의 값이고 시트가 열려 있는 동안 바뀌지 않는다.
  const [openAi, setOpenAi] = useState<{ target: ExplainTarget; text: string; openId: number } | null>(null)
  const articleRef = useRef<HTMLElement>(null)
  // PC 폭(1024px 이상)이면 용어·AI 설명을 오른쪽 사이드 패널로 보인다. 용어 링크는 패널과 aria-expanded·aria-controls로 잇는다.
  const wide = useWideLayout()
  const panelId = useId()
  // 마지막으로 누른 용어 링크. 패널을 닫으면 포커스가 여기로 돌아간다.
  const lastTermLink = useRef<HTMLElement | null>(null)
  // 버튼을 누르는 동안 브라우저가 선택을 풀어도(터치) 버튼이 사라지지 않게 한다.
  const pressing = useRef(false)
  // PC 폭이면 노트 목록과 같은 왼쪽 사이드바를 둔다(MEG-393·MEG-398). 접은 상태는 노트 목록과 함께 쓴다.
  // 1360px보다 좁으면 오른쪽에 무엇을 연 동안 사이드바가 잠시 접히므로, 오른쪽 패널과 나란히 놓이는 폭은 1360px 이상에서만 뺀다.
  const roomy = useRoomyReadLayout()
  const sidebarId = useId()
  const [sidebarClosed, toggleClosed] = useSidebarClosed()
  const sidebarWidth = roomy && !sidebarClosed ? READ_SIDEBAR_WIDTH : 0
  const mainRef = useRef<HTMLElement>(null)
  const foldRef = useRef<HTMLButtonElement>(null)
  const toggleRef = useRef<HTMLButtonElement>(null)
  const [brokenImages, setBrokenImages] = useState<ReadonlySet<string>>(new Set())
  const key = `${noteId}:${attempt}`
  const valid = /^\d+$/.test(noteId)
  // CS Agent 'AI에게 질문'(MEG-258). 대화 상태는 이 노트 화면에 두어 패널을 닫았다 열어도 대화와 초안이 남는다(MEG-255 메모).
  // 노트 선택 버튼은 새 질문 입구가 열려 있으면 'AI에게 질문', 닫혀 있으면(노출 중단 플래그·503) 기존 'AI 설명'이다(MEG-259, agent/availability.ts).
  const agentClosed = useAgentEntryClosed()
  // 위키 질문 입구(MEG-254 결정 1·2). 위키 출처에서 연 용어 시트의 'AI에게 질문'만 이 값을 따른다. 노트 강조 시트에는 버튼이 없다.
  const wikiOpen = useWikiEntryOpen()
  // 위키 대화를 여는 중(E27)인지와, 열지 못했을 때 시트에 보일 안내
  const [wikiAsk, setWikiAsk] = useState<{ busy: boolean; notice: TermSheetAsk['notice'] }>({ busy: false, notice: null })
  const { state: agentState, controller: agent } = useAgentConversation(valid ? Number(noteId) : 0)
  // E27·E29가 503(노출 중단)을 돌려주면 입구를 닫는다. 열린 패널은 그대로 두어 지금 대화와 출처를 계속 읽게 한다.
  const agentFailureKind = agentState.failure?.kind
  useEffect(() => {
    if (agentFailureKind === 'service_unavailable') closeAgentEntry()
  }, [agentFailureKind])
  const [agentOpen, setAgentOpen] = useState(false)
  // PC 패널 보기의 폭(MEG-285). 기억하지 않고 패널을 닫으면 기본 폭으로 되돌린다(사람 결정). 화면을 줄여 최대를 넘으면 최대로 맞춘다.
  const [agentWidth, setAgentWidth] = useState(PANEL_WIDTH_DEFAULT)
  // 사이드바를 펼칠 때도 맞춘다. 브라우저가 resize를 미디어 쿼리 변경보다 먼저 알리므로, 사이드바가 있는지는 그린 값이 아니라 그때의 창 폭으로 정한다.
  // 그러지 않으면 창을 1360px 아래로 줄일 때 곧 사라질 사이드바 폭까지 빼서 패널이 좁아진 채로 남는다.
  useLayoutEffect(() => {
    const fit = () => setAgentWidth((current) => clampPanelWidth(current, viewportWidth() - (isRoomyReadWidth() && !sidebarClosed ? READ_SIDEBAR_WIDTH : 0)))
    if (sidebarWidth > 0) fit()
    window.addEventListener('resize', fit)
    return () => window.removeEventListener('resize', fit)
  }, [sidebarWidth, sidebarClosed])
  const [agentUi, setAgentUi] = useState<AgentUi>(INITIAL_AGENT_UI)
  const onAgentUi = useCallback((patch: Partial<AgentUi> | ((ui: AgentUi) => Partial<AgentUi>)) => setAgentUi((previous) => ({ ...previous, ...(typeof patch === 'function' ? patch(previous) : patch) })), [])
  const [agentSource, setAgentSource] = useState<OpenSource | null>(null)
  const agentSourceState = useAgentSource(agentSource)
  // PC 보기 방식(패널·떠 있는 창·전체 화면, MEG-261). 마지막 보기 방식으로 다시 연다.
  const [agentView, setAgentView] = useAgentView()
  const agentShown = wide && agentOpen ? shownAgentView(agentView, wide, agentSource !== null) : null
  // PC 출처 보기에서 노트 자리에 출처를 보여 주는 동안 노트를 읽던 위치. 돌아오면 되살린다.
  const noteScroll = useRef(0)
  const current = valid && result?.key === key ? result : null
  // 이미지 토큰마다 E05를 다시 부르는 것은 한 번뿐이다. 새 URL도 실패하면 대체 글로 둔다(Q-N11).
  const refreshedTokens = useRef(new Set<string>())
  const refreshing = useRef<Promise<NoteReadResponse> | null>(null)
  // 본문을 한 번이라도 보여 준 노트
  const openedNote = useRef<string | null>(null)

  useEffect(() => {
    if (!valid) return
    const controller = new AbortController()
    const read = beginNoteRead()
    apiFetch<NoteReadResponse>(`/api/notes/${noteId}`, { signal: controller.signal })
      .then((data) => {
        if (controller.signal.aborted) return
        openedNote.current = noteId
        readNoteFavorite(read, data.id, data.is_favorite ?? false)
        setResult({ key, data, readIn: read.session })
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return
        // 이미 연 노트를 다시 불러오다 점검을 만나면 화면을 바꾸지 않는다. 'AI에게 질문'의 대화와 쓰던 질문이 이 화면에 있다.
        if (openedNote.current !== noteId && handleMaintenance(error)) return
        const reason = isApiError(error, 'not_found') ? 'not_found' : isApiError(error, 'rate_limited') ? 'rate_limited' : 'failed'
        setResult({ key, error: reason })
      })
    return () => controller.abort()
  }, [noteId, key, valid, handleMaintenance])

  // 이미지가 안 열리면(서명 URL 만료 등) E05를 다시 불러 새 URL을 받는다. 동시에 여러 이미지가 실패해도 부르는 것은 한 번이다.
  const onImageError = useCallback((token: string, failedUrl: string) => {
    const fail = () => setBrokenImages((previous) => new Set(previous).add(token))
    if (refreshedTokens.current.has(token)) return fail()
    refreshedTokens.current.add(token)
    const read = beginNoteRead()
    refreshing.current ??= apiFetch<NoteReadResponse>(`/api/notes/${noteId}`)
      .then((data) => {
        readNoteFavorite(read, data.id, data.is_favorite ?? false)
        setResult({ key, data, readIn: read.session })
        return data
      })
      .finally(() => { refreshing.current = null })
    // 다시 받은 URL이 방금 실패한 URL과 같으면 img의 src가 그대로라 다시 불러오지 않는다. 새 URL이 없는 경우와 함께 실패로 닫는다.
    refreshing.current.then((data) => {
      if (data.images[token]?.url === failedUrl || !data.images[token]) fail()
    }, fail)
  }, [noteId, key])

  const note = current && 'data' in current ? current.data : null

  // 계정이 바뀌면 별을 새 계정의 저장 여부에 맞춘다.
  useStarForSession(note?.can_favorite ? note.id : null, current && 'data' in current ? current.readIn : null)
  // 본문이 뜬 노트를 기록한다(MEG-416). 사이드바가 없는 폭에서도 기록한다.
  useRecordRecentNote(note?.id ?? null)
  // 비공개가 됐거나 삭제된 노트면 펼쳐 둔 최근 본 노트에서도 그 줄을 없앤다.
  const missing = current !== null && 'error' in current && current.error === 'not_found'
  useEffect(() => {
    if (missing) refreshRecentNotes()
  }, [missing])

  const noteRevision = note?.revision
  const noteBody = note?.body_markdown
  const loginStatus = auth.status

  // 본문에서 글을 고르면 원문 위치를 계산해 AI 설명 버튼을 띄운다. 비었거나 위치를 모르면 버튼을 숨긴다.
  useEffect(() => {
    if (noteRevision === undefined || noteBody === undefined || loginStatus === 'loading') return
    const update = () => {
      if (pressing.current) return
      const article = articleRef.current
      const root = article?.querySelector('[data-note-body]')
      const selection = document.getSelection()
      if (!article || !root || !selection || selection.rangeCount === 0 || selection.isCollapsed) return setPick(null)
      const range = selection.getRangeAt(0)
      const source = sourceRangeOfSelection(root, range)
      if (!source || noteBody.slice(source.start, source.end).trim() === '') return setPick(null)
      const rect = range.getBoundingClientRect()
      const box = article.getBoundingClientRect()
      setPick({
        ...source,
        top: rect.bottom - box.top + BUTTON_GAP,
        left: Math.max(0, Math.min(rect.left - box.left, box.width - BUTTON_WIDTH)),
      })
    }
    document.addEventListener('selectionchange', update)
    return () => document.removeEventListener('selectionchange', update)
  }, [noteRevision, noteBody, loginStatus])
  // 노트 강조에서 연 시트의 용어. 위키 출처에서 연 시트는 이 값이 없고 제목을 wikiLabel로 받는다.
  const term = openTerm?.wikiLabel === undefined ? note?.glossary_terms.find((item) => item.term_id === openTerm?.termId) : undefined
  const termOpen = term !== undefined || openTerm?.wikiLabel !== undefined
  const termLabel = openTerm?.wikiLabel ?? term?.label ?? ''
  // 시트 안 즐겨찾기가 401 login_required를 받으면 용어 시트를 먼저 닫고 로그인 안내를 연다. 안내를 닫으면 누른 용어 링크로 포커스가 돌아간다.
  const onFavoriteLoginRequired = (error: unknown) => {
    if (!isLoginRequired(error)) return false
    setOpenTerm(null)
    // PC 폭에서는 용어 패널을 닫고 같은 자리에 로그인 안내 패널을 연다. 닫으면 마지막으로 누른 용어 링크로 포커스가 돌아간다.
    return handleLoginRequired(error, { panel: true, returnFocus: () => lastTermLink.current })
  }
  // AI 설명 버튼: 방문자는 요청 없이 로그인 안내를 열고, 로그인한 사용자는 E09 요청을 보내는 시트를 연다.
  const askAi = () => {
    pressing.current = false
    if (!note || !pick) return
    if (!agentClosed) return openAgent()
    const text = note.body_markdown.slice(pick.start, pick.end)
    // 버튼은 누르면 사라지므로, 시트·안내를 닫았을 때 포커스가 돌아갈 곳으로 본문을 먼저 잡아 둔다.
    articleRef.current?.focus({ preventScroll: true })
    document.getSelection()?.removeAllRanges()
    setPick(null)
    // 503으로 입구가 닫혔을 때는 'AI에게 질문' 패널이 열려 있을 수 있어 함께 닫는다.
    closeOthers()
    if (auth.role === 'visitor') return openLoginPrompt()
    openCount.current += 1
    setOpenAi({ target: { noteId: note.id, revision: note.revision, ...toCodePointRange(note.body_markdown, pick.start, pick.end) }, text, openId: openCount.current })
  }
  // 시트 안 E09가 401 login_required를 받으면(세션 만료) AI 설명 시트를 먼저 닫고 로그인 안내를 연다.
  const onAiLoginRequired = useCallback((error: unknown) => {
    if (!isLoginRequired(error)) return false
    setOpenAi(null)
    return handleLoginRequired(error)
  }, [handleLoginRequired])
  // 노트가 바뀌었다는 안내(409 stale_revision)에서 시트를 닫고 노트를 다시 불러온다. 사용자는 단어를 다시 고른다.
  const onReloadNote = useCallback(() => {
    setOpenAi(null)
    setPick(null)
    setAttempt((value) => value + 1)
  }, [])
  // 'AI에게 질문': 선택만으로는 아무 요청도 보내지 않고 질문 준비 화면(F6-1)을 연다.
  // 대화가 이미 있으면 그 대화를 보여 주고, 새로 고른 문장은 '현재 대화에 추가'·'이 내용으로 새 대화' 카드로 묻는다(F6-8, MEG-260).
  const openAgent = () => {
    if (!note || !pick) return
    const text = note.body_markdown.slice(pick.start, pick.end)
    articleRef.current?.focus({ preventScroll: true })
    document.getSelection()?.removeAllRanges()
    setPick(null)
    closeOthers('agent')
    if (auth.role === 'visitor') return openLoginPrompt()
    // 질문 없이 만든 대화(위키 출처의 'AI에게 질문', MEG-254)에서 노트 문장을 고르면 그 빈 대화를 버리고 노트 문장으로 새로 시작한다.
    // 빈 대화는 질문 준비 화면이라 '새로 선택한 내용' 카드를 보이지 않고, 위키 대화는 노트 선택을 더할 수 없기 때문이다(서버 add_selections는 노트 대화만).
    const empty = agentState.conversation !== null && agentState.turns.length === 0 && agentState.pending === null && agentState.failure === null
    if (empty) agent.reset()
    const started = !empty && (agentState.conversation !== null || agentState.pending !== null || agentState.turns.length > 0)
    const selection = { noteId: note.id, revision: note.revision, ...toCodePointRange(note.body_markdown, pick.start, pick.end), text }
    if (!started) setAgentUi((previous) => ({ ...previous, selection, excluded: false, expanded: false }))
    else {
      // 이미 문맥에 있는 문장(제외한 것은 빼고)을 다시 골랐으면 묻지 않고 대화만 연다.
      const known = agentState.conversation
        ? [...agentState.conversation.context_selections
            .filter((item) => !agentUi.excludedIds.includes(item.selection_id))
            .map((item) => ({ noteId: item.note_id, start: item.start, end: item.end })), ...agentUi.added]
        : agentUi.selection ? [agentUi.selection] : []
      const same = known.some((item) => item.noteId === selection.noteId && item.start === selection.start && item.end === selection.end)
      if (!same) setAgentUi((previous) => ({ ...previous, candidate: selection }))
    }
    setAgentOpen(true)
  }
  const closeAgentSource = useCallback(() => {
    setAgentSource((current) => {
      if (current) {
        // 대화로 돌아오면 출처를 연 버튼으로 포커스를 돌린다.
        const opener = current.opener
        requestAnimationFrame(() => { if (opener?.isConnected) opener.focus({ preventScroll: true }) })
      }
      return null
    })
  }, [])
  const closeAgent = useCallback(() => {
    setAgentSource(null)
    setAgentOpen(false)
    setAgentWidth(PANEL_WIDTH_DEFAULT)
  }, [])
  // 사이드바의 즐겨찾기(MEG-380). 용어 설명은 노트 용어와 같은 자리에 열고, 패널은 따로 있어 id도 따로 둔다.
  // 설명을 닫을 때 누른 용어가 보이지 않으면 펼침 버튼, 접기 버튼, 본문 순으로 포커스를 준다. 본문이 없거나 숨었으면 안내의 버튼으로 간다.
  const favoritePanelId = useId()
  const favorites = useFavorites({
    onLoginRequired: () => {
      setOpenTerm(null)
      setOpenAi(null)
      closeAgent()
      openLoginPrompt()
    },
    focusFallback: () => [foldRef.current, toggleRef.current, articleRef.current, mainRef.current?.querySelector<HTMLElement>('a[href], button') ?? null],
  })
  const favoritesShown = auth.role !== 'visitor' && !favorites.loginRequired
  const recentShown = useRecentNotesShown()
  // 오른쪽 자리에는 한 번에 하나만 연다(PC 폭에서는 모달이 아니라 다른 것을 연 채로 누를 수 있다). 곧 열 것(keep)만 두고 모두 닫는다.
  function closeOthers(keep?: 'agent' | 'favorite') {
    setOpenTerm(null)
    setOpenAi(null)
    if (keep !== 'agent') closeAgent()
    if (keep !== 'favorite' && favorites.sheet.open) favorites.sheet.onClose()
    if (loginPanelOpen) closeLoginPrompt()
  }
  const openAgentSource = (turnId: string, ref: number, opener: HTMLElement) => {
    if (agentSource === null) noteScroll.current = window.scrollY
    openCount.current += 1
    setAgentSource({ turnId, ref, opener, openId: openCount.current })
  }
  // PC 출처 보기를 닫으면 노트를 읽던 위치로 돌아간다(9절).
  const showingSource = wide && agentOpen && agentSource !== null
  const agentLost = agentAccessLost(agentState)
  useEffect(() => {
    if (!showingSource) window.scrollTo({ top: noteScroll.current })
  }, [showingSource])
  // 세션이 끝나 질문이 401 login_required를 받으면 패널을 닫고 로그인 안내를 연다.
  const onAgentLoginRequired = useCallback(() => {
    closeAgent()
    openLoginPrompt()
  }, [closeAgent, openLoginPrompt])
  const showTerm = (termId: number, link: HTMLElement) => {
    lastTermLink.current = link
    closeOthers()
    openCount.current += 1
    setOpenTerm({ termId, openId: openCount.current })
  }
  // 위키 출처의 '용어 시트 열기'(MEG-254 결정 4): 대화 패널을 닫고(대화와 초안은 이 화면에 남는다) 그 용어 시트를 연다.
  // 시트를 닫으면 포커스는 노트 본문으로 돌아간다(누른 버튼은 패널과 함께 사라진다).
  const openWikiTerm = (termId: number, label: string) => {
    lastTermLink.current = articleRef.current
    closeOthers()
    setWikiAsk({ busy: false, notice: null })
    openCount.current += 1
    setOpenTerm({ termId, openId: openCount.current, wikiLabel: label })
  }
  // 위키 출처에서 연 시트의 'AI에게 질문'(MEG-254 결정 1): E27 origin wiki로 새 대화를 만들고 패널을 연다. 모델은 부르지 않는다(첫 질문은 E29).
  // E27이 성공해야 지금 대화가 새 대화로 바뀐다(헤더의 '새 대화'와 같다). 실패하면 지금 대화는 그대로 남는다. 생성 중에는 버튼을 두지 않는다(결정 11과 같은 잠금).
  // 응답이 오기 전에 시트를 닫거나 다른 용어를 열었으면(openId가 바뀜) 결과를 화면에 쓰지 않는다. 대화는 서버에만 생기고 열리지 않는다.
  const currentOpenId = useRef(0)
  const shownOpenId = openTerm?.openId ?? 0
  useEffect(() => {
    currentOpenId.current = shownOpenId
  }, [shownOpenId])
  const askFromWiki = async () => {
    if (!openTerm || openTerm.wikiLabel === undefined || wikiAsk.busy) return
    if (auth.role === 'visitor') {
      setOpenTerm(null)
      return openLoginPrompt()
    }
    const { termId, openId } = openTerm
    const stillOpen = () => currentOpenId.current === openId
    setWikiAsk({ busy: true, notice: null })
    let failure: string | null = null
    try {
      const created = await agent.replaceConversation({ origin: 'wiki', wiki_ref: wikiRef(termId) })
      if (!stillOpen()) return
      if (created) {
        setWikiAsk({ busy: false, notice: null })
        setAgentUi((previous) => ({ ...previous, ...FRESH_CONTEXT, selection: null }))
        setOpenTerm(null)
        setAgentOpen(true)
        return
      }
      // 그 사이 다른 질문이 시작됐다. 아무것도 바꾸지 않고 버튼만 다시 쓸 수 있게 둔다.
      setWikiAsk({ busy: false, notice: null })
      return
    } catch (error) {
      failure = isApiError(error) ? error.code : 'network'
    }
    if (failure === 'service_unavailable') closeAgentEntry()
    if (!stillOpen()) return
    if (failure === 'login_required') {
      // 세션이 끝났다. 시트를 닫고 로그인 안내를 연다(질문 401과 같은 처리).
      setWikiAsk({ busy: false, notice: null })
      setOpenTerm(null)
      return openLoginPrompt()
    }
    // 422(화면 플래그만 켜진 배포)·503(노출 중단)이면 이 탭의 위키 질문 입구를 닫는다. 404는 그 용어로 지금 질문할 수 없다는 뜻이다(다시 등록될 수 있어 닫지 않는다).
    const closes = failure === 'validation_failed' || failure === 'bad_request' || failure === 'service_unavailable'
    if (closes) closeWikiEntry()
    const unavailable = closes || failure === 'not_found'
    setWikiAsk({ busy: false, notice: { text: unavailable ? AGENT_MESSAGES.wikiAskUnavailable : AGENT_MESSAGES.wikiAskFailed, unavailable } })
  }
  // 버튼은 위키 출처에서 연 시트이고 입구가 열려 있을 때만 둔다. 열지 못한 안내(notice)는 입구가 닫힌 뒤에도(503 포함) 같은 시트에 남긴다.
  const wikiSheetAsk: TermSheetAsk | undefined =
    openTerm?.wikiLabel === undefined ? undefined
      : wikiAsk.notice !== null || wikiAsk.busy
        ? { label: AGENT_MESSAGES.wikiAsk, onAsk: () => { void askFromWiki() }, busy: wikiAsk.busy, busyLabel: AGENT_MESSAGES.wikiAskBusy, notice: wikiAsk.notice }
        : !AGENT_DISABLED_BY_BUILD && !agentClosed && wikiOpen && agentState.pending === null
          ? { label: AGENT_MESSAGES.wikiAsk, onAsk: () => { void askFromWiki() }, busy: false, busyLabel: AGENT_MESSAGES.wikiAskBusy, notice: null }
          : undefined
  // 패널이 열려 있으면 본문 오른쪽 480px를 비워 패널이 본문을 가리지 않게 한다(PC 폭에서만).
  // 떠 있는 창이면 창 폭만큼 비운다(F6-3f). 전체 화면은 패널과 같은 배치를 둔 채 노트를 가려서, 패널로 돌아오면 읽던 위치가 그대로다(결정 43).
  const panelReserved = wide && (termOpen || favorites.sheet.open || openAi !== null || loginPanelOpen || (agentOpen && agentShown !== 'floating'))
  const side = useSidebar({
    toggleRef, shown: wide, compact: !roomy, rightOpen: panelReserved || agentShown === 'floating', closeRight: () => closeOthers(),
    closed: sidebarClosed, toggleClosed, disabled: agentShown === 'fullscreen',
  })
  // 과목은 사이드바가 보일 때만 부른다.
  const subjects = useSidebarSubjects(wide && (!side.collapsed || side.peeking))
  // 접고 펴면 본문 자리가 바뀌므로 고른 글 옆의 버튼을 지운다.
  const [pickedWhile, setPickedWhile] = useState(side.collapsed)
  if (pickedWhile !== side.collapsed) {
    setPickedWhile(side.collapsed)
    setPick(null)
  }
  // 전체 화면 동안에는 가린 노트가 굴러가지 않게 문서 스크롤을 잠근다. 잠근 동안 위치는 그대로라 패널로 돌아오면 읽던 위치다(결정 43).
  // inert는 포커스와 보조기기만 막고 휠·키보드 스크롤은 막지 않는다. 스크롤 막대가 있던 화면은 막대 자리를 남겨 머리가 옆으로 밀리지 않게 한다.
  // 위치를 따로 되돌리지 않는다. 출처 보기를 닫을 때 noteScroll로 옮기는 스크롤(아래 효과)을 덮어쓰지 않기 위해서다.
  const agentFullscreen = agentShown === 'fullscreen'
  useLayoutEffect(() => {
    if (!agentFullscreen) return
    const root = document.documentElement
    const previous = { overflow: root.style.overflow, gutter: root.style.scrollbarGutter }
    const hadScrollbar = window.innerWidth > root.clientWidth
    root.style.overflow = 'hidden'
    if (hadScrollbar) root.style.scrollbarGutter = 'stable'
    return () => {
      root.style.overflow = previous.overflow
      root.style.scrollbarGutter = previous.gutter
    }
  }, [agentFullscreen])
  // 사전 용어가 있는 노트는 넓은 화면(1200px 이상, CSS)에서 용어 패널 자리를 늘 비워 둔다(MEG-372).
  // 접힌 다이어그램 원문처럼 화면에 없는 용어도 여기에 들어 있어, 실제로 비울지는 CSS가 그려진 용어 링크를 보고 정한다.
  const hasTerms = (note?.glossary_spans.length ?? 0) > 0
  const pageClass = cx(styles.page, panelReserved && styles.panelOpen, agentShown === 'floating' && styles.floatingOpen, hasTerms && styles.reserved)
  // 빈 자리의 안내. 그 자리에 다른 패널이나 떠 있는 창이 열리면 숨긴다.
  const showTermHint = wide && hasTerms && !panelReserved && agentShown === null && !agentLost
  // 패널 보기면 비울 폭을 패널 폭에 맞춘다(F6-21b). 용어·로그인 패널과 다른 보기는 CSS의 기본 480px를 쓴다.
  const pageStyle = agentShown === 'panel' ? { '--agent-panel-width': `${agentWidth}px` } as CSSProperties : undefined

  // 같은 용어가 본문과 즐겨찾기에 모두 있으면 어느 쪽에서 열어도 양쪽에 열린 표시를 하고, aria-controls는 실제로 열린 패널을 가리킨다.
  const favoriteTermId = favorites.openTermId
  const shownTermId = openTerm?.termId ?? favoriteTermId
  const sidebarFavorites = { ...favorites, openTermId: shownTermId, openTerm: (item: Parameters<typeof favorites.openTerm>[0]) => {
    closeOthers('favorite')
    favorites.openTerm(item)
  } }
  const quizRow = <><SidebarIcon name="quiz" /><span className={sidebarStyles.name}>오늘의 퀴즈</span></>
  // 방문자가 '오늘의 퀴즈'를 누르면 로그인 안내를 연다. 용어 설명이 닫히면서 돌려주는 포커스도 이 버튼으로 와야, 안내를 닫았을 때 여기로 돌아온다.
  const askQuizLogin = (button: HTMLElement) => {
    lastTermLink.current = button
    closeOthers()
    side.leavePeek()
    openLoginPrompt({ body: LOGIN_PROMPT_MESSAGES.quizBody })
  }

  // 비로그인이 상단의 별을 누르거나, 저장하다가 로그인이 풀린 것을 알았을 때. 용어 즐겨찾기와 같은 자리에 안내를 연다.
  const askStarLogin = (button: HTMLElement) => {
    lastTermLink.current = button
    closeOthers()
    side.leavePeek()
    openLoginPrompt({ panel: true, returnFocus: () => button })
  }

  // 최근 본 노트를 불러오거나 지우다가 로그인이 풀린 것을 알았을 때
  const askRecentLogin = () => {
    clearNoteFavorites()
    closeOthers()
    side.leavePeek()
    openLoginPrompt()
  }

  return <div className={pageClass} style={pageStyle}>
    <AppHeader title="CS 학습 노트" backTo={userPaths.noteList} backLabel="목록" wide stickyOnWide
      leadAction={wide ? <SidebarToggle {...side.toggleProps} controls={sidebarId} concealed={agentFullscreen} /> : null} actions={
      auth.status === 'loading' ? null : <>
        {note?.can_favorite && !agentLost ? <NoteStar noteId={note.id} visitor={auth.role === 'visitor'} onLoginRequired={askStarLogin} /> : null}
        {auth.role === 'visitor' ? <LinkButton to={userPaths.login} className={styles.login}>로그인</LinkButton> : <AccountMenu />}
      </>
    } />
    <KeepReadingPlace articleRef={articleRef} pressedRef={lastTermLink} layout={`${side.collapsed} ${panelReserved} ${agentShown === 'floating'}`} />
    <div className={cx(styles.layout, side.collapsed && styles.sidebarClosed, side.moving && styles.moving)}>
    {wide ? <NoteListSidebar {...side.sidebarProps} id={sidebarId} subjects={subjects} selected={null} pathname={userPaths.noteList} subjectSearch={subjectSearch} inert={agentFullscreen}
      quiz={auth.role === 'visitor'
        ? <button type="button" className={sidebarStyles.row} onClick={(event) => askQuizLogin(event.currentTarget)}>{quizRow}</button>
        : <Link className={sidebarStyles.row} to={userPaths.quiz}>{quizRow}</Link>}
      favorites={favoritesShown ? <SidebarFavorites favorites={sidebarFavorites} panelId={termOpen ? panelId : favoritePanelId} foldRef={foldRef} currentNoteId={valid ? Number(noteId) : null} /> : null}
      recentNotes={recentShown ? <SidebarRecentNotes currentNoteId={valid ? Number(noteId) : null} onLoginRequired={askRecentLogin} toggleRef={toggleRef} /> : null} /> : null}
    <main ref={mainRef} className={styles.main} aria-busy={valid && !current} inert={agentFullscreen}>
      {!valid || (current && 'error' in current && current.error === 'not_found')
        ? <StateMessage kind="empty" title={MESSAGES.notFound} headingLevel={2}
            action={<Link className={styles.link} to={userPaths.noteList}>{MESSAGES.notFoundAction}</Link>} />
        : !current ? <StateMessage kind="loading" title={MESSAGES.loading} headingLevel={2} />
        : 'error' in current ? <StateMessage kind="error" headingLevel={2}
            title={current.error === 'rate_limited' ? MESSAGES.rateLimited : MESSAGES.failed}
            action={<Button onClick={() => setAttempt((value) => value + 1)}>{MESSAGES.retry}</Button>} />
        : <>
          {showingSource && agentSourceState ? <AgentSourceDocument state={agentSourceState} ref_={agentSource.ref} onOpenTerm={openWikiTerm} /> : null}
          {/* 노트 접근 변경(F6-15, MEG-260): 노트를 더 볼 수 없으면 본문을 숨기고 안내만 둔다. */}
          {agentLost ? <AgentAccessLostDocument /> : null}
          {/* 본문보다 앞에 둔다. 뒤에 두면 마지막 문단을 세 번 눌러 고를 때 선택 끝이 안내로 넘어가 AI 버튼이 나오지 않는다. */}
          {showTermHint ? <p className={styles.termHint}>{MESSAGES.termHint}</p> : null}
          <article ref={articleRef} className={styles.article} tabIndex={-1} hidden={showingSource || agentLost}>
            <h1 className={styles.title}>{current.data.title}</h1>
            <p className={styles.meta}>{[...current.data.subjects.map((item) => item.name), ...(current.data.studied_on ? [current.data.studied_on] : [])].join(' · ')}</p>
            <NoteBody body={current.data.body_markdown} spans={current.data.glossary_spans} images={current.data.images}
              brokenImages={brokenImages} onTerm={showTerm} onImageError={onImageError}
              panelId={wide ? favoriteTermId === null ? panelId : favoritePanelId : undefined} expandedTermId={wide ? shownTermId : undefined} />
            {pick
              ? <SelectionAction top={pick.top} left={pick.left}
                  onPointerDown={(event) => { pressing.current = true; event.preventDefault() }}
                  onPointerCancel={() => { pressing.current = false }}
                  onPointerLeave={() => { pressing.current = false }}
                  onClick={askAi}>{agentClosed ? 'AI 설명' : AGENT_MESSAGES.title}</SelectionAction>
              : null}
          </article>
        </>}
    </main>
    </div>
    {/* 노출 중단 플래그를 켠 빌드에서는 패널을 그리지 않는다(닫힌 dialog의 제목 'AI에게 질문'도 문서에 남기지 않는다). */}
    {AGENT_DISABLED_BY_BUILD ? null : <AgentPanel open={agentOpen} wide={wide} view={agentView} onView={setAgentView} state={agentState} controller={agent} ui={agentUi} onUi={onAgentUi}
      source={agentSource} sourceState={agentSourceState} onOpenSource={openAgentSource} onCloseSource={closeAgentSource}
      onClose={closeAgent} onLoginRequired={onAgentLoginRequired} returnFocus={() => articleRef.current} closed={agentClosed} onOpenTerm={openWikiTerm}
      width={agentWidth} onWidth={setAgentWidth} leftWidth={sidebarWidth} />}
    <AiExplainSheet open={openAi !== null} onClose={() => setOpenAi(null)} openId={openAi?.openId ?? 0} target={openAi?.target ?? null} text={openAi?.text ?? ''} onLoginRequired={onAiLoginRequired} onReloadNote={onReloadNote} returnFocus={() => articleRef.current} />
    {/* 용어를 누르면 열리는 시트(F1-3). 시트 안 즐겨찾기 버튼(MEG-90)과 로그인 안내 연결(MEG-77)이 이 안에 있다. */}
    <TermSheet open={termOpen} onClose={() => setOpenTerm(null)} openId={openTerm?.openId ?? 0} termId={openTerm?.termId ?? null} label={termLabel} onLoginRequired={onFavoriteLoginRequired}
      panelId={panelId} returnFocus={() => lastTermLink.current} ask={wikiSheetAsk} />
    {/* 사이드바의 즐겨찾기에서 연 설명. 위 시트보다 뒤에 두어, 노트 용어로 바뀔 때 먼저 열린 시트의 포커스를 빼앗지 않는다. */}
    <TermSheet {...favorites.sheet} panelId={favoritePanelId} />
  </div>
}
