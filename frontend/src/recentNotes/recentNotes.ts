// 최근 본 노트의 목록(E37), 기록(E38), 지우기(E39)와 그 상태 (MEG-416, API spec v0.2 4절).
// 노트를 옮기면 읽기 화면이 새로 만들어지므로 상태를 화면 밖에 둔다. 보낸 요청은 화면을 떠나도 취소하지 않는다.
//  - 모든 상태는 받은 때의 세션 번호와 함께 둔다. 로그아웃하거나 계정이 바뀌면 바로 비고, 늦게 온 응답은 성공이든 실패든 버린다.
//  - 목록은 가장 나중에 시작한 요청의 응답만 쓴다.
import { useSyncExternalStore } from 'react'
import { apiFetch, isApiError } from '../api/client.ts'
import type { RecentNoteListResponse } from '../api/types.ts'
import { createLatestRequest } from '../auth/latestRequest.ts'
import { currentSession } from '../auth/sessionGeneration.ts'
import { useSession } from '../auth/useSession.ts'
import { isLoginRequired } from '../loginPrompt/isLoginRequired.ts'

export type RecentNote = RecentNoteListResponse['notes'][number]
export type RecentFailure = 'rate_limited' | 'failed'

type State = {
  session: number
  // null이면 아직 받지 못했다
  items: RecentNote[] | null
  failure: RecentFailure | null
  // 목록이나 지우기가 401을 받았다
  loginRequired: boolean
  // 지우는 중인 노트와 지우지 못한 노트
  removing: ReadonlySet<number>
  removeFailed: ReadonlySet<number>
  // 이 세션에서 지운 횟수. 스크린 리더에 알릴 때 쓴다.
  removedCount: number
}

// 화면에 있는 목록. 펼쳐져 있을 때만 자동으로 다시 부른다.
export type RecentList = { unfolded: boolean; onLoginRequired: () => void }

const NONE: ReadonlySet<number> = new Set()
const emptyState = (session: number): State => ({ session, items: null, failure: null, loginRequired: false, removing: NONE, removeFailed: NONE, removedCount: 0 })

let state = emptyState(currentSession())
const listeners = new Set<() => void>()
const lists = new Set<RecentList>()
const requests = createLatestRequest()
// 노트마다 응답을 기다리는 마지막 쓰기(기록, 지우기). 같은 노트의 다음 쓰기는 이것이 끝난 뒤에 보내 누른 순서를 지킨다.
const writes = new Map<number, Promise<void>>()
// 기록 응답을 기다리는 시간(ms). 연결이 멈췄을 때 같은 노트의 지우기까지 오래 멈추지 않게 한다.
const RECORD_TIMEOUT = 10_000
// 목록에서 눌러 옮겨 가는 노트. 그 노트 화면은 목록을 펼친 채로 연다.
let carried: { session: number; noteId: number } | null = null

function update(patch: Partial<State>): void {
  const session = currentSession()
  state = { ...(state.session === session ? state : emptyState(session)), ...patch }
  for (const listener of [...listeners]) listener()
}

const withId = (ids: ReadonlySet<number>, id: number) => new Set(ids).add(id)
const withoutId = (ids: ReadonlySet<number>, id: number) => new Set([...ids].filter((each) => each !== id))

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function useRecentNotes(): State {
  const session = useSession()
  const current = useSyncExternalStore(subscribe, () => state)
  return current.session === session ? current : emptyState(session)
}

// 목록이나 지우기에서 로그인이 풀린 것을 알았는지. 이 값만 보는 화면은 목록이 바뀔 때 다시 그리지 않는다.
export function useRecentLoginLost(): boolean {
  const session = useSession()
  return useSyncExternalStore(subscribe, () => state.session === session && state.loginRequired)
}

export function attachRecentList(list: RecentList): () => void {
  lists.add(list)
  return () => { lists.delete(list) }
}

function loseLogin(): void {
  requests.begin()
  // 목록을 비우기 전에 알린다. 비우면 누른 줄이 사라져 포커스를 옮길 수 없다.
  for (const list of [...lists]) list.onLoginRequired()
  update({ ...emptyState(currentSession()), loginRequired: true })
}

// quiet: 실패해도 보던 목록을 그대로 두고 알리지 않는다. fresh: 다른 화면에서 받은 지난 목록을 보이지 않는다.
export function loadRecentNotes({ quiet = false, fresh = false } = {}): void {
  const id = requests.begin()
  const session = currentSession()
  if (!quiet) update({ failure: null, removeFailed: NONE, ...(fresh ? { items: null } : {}) })
  const stale = () => !requests.isLatest(id) || currentSession() !== session
  apiFetch<RecentNoteListResponse>('/api/recent-notes').then((data) => {
    if (!stale()) update({ items: data.notes, failure: null })
  }, (error: unknown) => {
    if (stale()) return
    if (isLoginRequired(error)) return loseLogin()
    if (quiet && state.session === session && state.items) return
    update({ failure: isApiError(error, 'rate_limited') ? 'rate_limited' : 'failed' })
  })
}

// 펼쳐져 있을 때만 다시 부른다.
export function refreshRecentNotes(): void {
  if ([...lists].some((list) => list.unfolded)) loadRecentNotes({ quiet: true })
}

// 앞선 쓰기가 끝나면 보낸다. 기다리는 사이 세션이 바뀌었으면 보내지 않는다. write는 실패를 스스로 처리한다.
function enqueue(noteId: number, write: (isCurrent: () => boolean) => Promise<void>): Promise<void> {
  const session = currentSession()
  const isCurrent = () => currentSession() === session
  const before = writes.get(noteId)
  const settled = (before ? before.then(() => isCurrent() ? write(isCurrent) : undefined) : write(isCurrent)).then(() => {
    if (writes.get(noteId) === settled) writes.delete(noteId)
  })
  writes.set(noteId, settled)
  return settled
}

// 본 노트를 기록한다. 실패는 401을 포함해 알리지 않는다.
export function recordRecentNote(noteId: number): void {
  void enqueue(noteId, (isCurrent) => apiFetch<void>(`/api/recent-notes/${noteId}`, { method: 'PUT', signal: AbortSignal.timeout(RECORD_TIMEOUT) }).then(() => {
    if (isCurrent()) refreshRecentNotes()
  }, () => {}))
}

// 지워졌는지 알 수 없는 실패인지. 서버가 지우기 전에 거절한 응답은 아니다.
const isUncertain = (error: unknown) => !['forbidden', 'origin_not_allowed', 'not_found', 'rate_limited', 'maintenance'].some((code) => isApiError(error, code))

export function removeRecentNote(noteId: number): void {
  if (state.session !== currentSession() || state.removing.has(noteId)) return
  update({ removing: withId(state.removing, noteId), removeFailed: withoutId(state.removeFailed, noteId) })
  void enqueue(noteId, (isCurrent) => sendRemove(noteId, isCurrent))
}

async function sendRemove(noteId: number, isCurrent: () => boolean): Promise<void> {
  try {
    await apiFetch<void>(`/api/recent-notes/${noteId}`, { method: 'DELETE' })
  } catch (error) {
    if (!isCurrent()) return
    if (isLoginRequired(error)) return loseLogin()
    update({ removing: withoutId(state.removing, noteId), removeFailed: withId(state.removeFailed, noteId) })
    if (isUncertain(error)) refreshRecentNotes()
    return
  }
  if (!isCurrent()) return
  // 지우기 전에 보낸 목록 요청의 응답에는 이 노트가 남아 있을 수 있어 버린다.
  requests.begin()
  update({
    items: state.items?.filter((item) => item.id !== noteId) ?? null,
    removing: withoutId(state.removing, noteId),
    removedCount: state.removedCount + 1,
  })
  refreshRecentNotes()
}

// 화면에 새로 들어오면 앞 화면의 로그인 풀림과 지우기 실패 표시를 지운다.
export function resetRecentNotices(): void {
  if (state.loginRequired || state.removeFailed.size > 0) update({ loginRequired: false, removeFailed: NONE })
}

export function carryRecentList(noteId: number): void {
  carried = { session: currentSession(), noteId }
}
export function isCarriedTo(noteId: number | null): boolean {
  return carried !== null && carried.session === currentSession() && carried.noteId === noteId
}
export function dropCarriedList(): void {
  carried = null
}
