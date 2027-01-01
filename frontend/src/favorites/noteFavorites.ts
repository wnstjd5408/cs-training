// 노트 즐겨찾기(E35·E36)의 상태 (MEG-421, API spec v0.2 4절).
// 노트 읽기 상단의 별과 즐겨찾기 목록이 같은 값을 보도록 화면 밖에 둔다.
//  - 값은 받은 때의 세션 번호와 함께 둔다. 로그아웃하거나 계정이 바뀌면 바로 비고, 늦게 온 응답은 버린다.
//  - 저장이나 해제보다 먼저 보낸 읽기(E05·E35)의 응답으로는 별을 되돌리지 않는다. 보낸 차례(at)를 비교해 가른다.
import { useSyncExternalStore } from 'react'
import { apiFetch } from '../api/client.ts'
import type { NoteFavoriteListResponse, NoteFavoriteResponse } from '../api/types.ts'
import { currentSession } from '../auth/sessionGeneration.ts'
import { useSession } from '../auth/useSession.ts'
import { isLoginRequired } from '../loginPrompt/isLoginRequired.ts'
import { isUncertainFailure, notifyFavorite, subscribeFavorite } from './favoriteEvents.ts'

type State = { session: number; saved: ReadonlyMap<number, boolean>; pending: ReadonlySet<number> }

const emptyState = (session: number): State => ({ session, saved: new Map(), pending: new Set() })
let state = emptyState(currentSession())
const listeners = new Set<() => void>()

let clock = 0
// 노트마다 마지막 저장·해제가 시작하거나 끝난 차례
const writtenAt = new Map<number, number>()
// 로그인이 풀려 모두 비운 차례
let clearedAt = 0

// 읽기 요청을 보내기 직전에 받아 두는 표
export type NoteRead = { session: number; at: number }
export const beginNoteRead = (): NoteRead => ({ session: currentSession(), at: ++clock })

const live = () => state.session === currentSession() ? state : emptyState(currentSession())

function update(patch: Partial<State>): void {
  state = { ...live(), ...patch }
  for (const listener of [...listeners]) listener()
}

function isOutdated(read: NoteRead, noteId: number): boolean {
  return read.session !== currentSession() || read.at < clearedAt || read.at < (writtenAt.get(noteId) ?? 0) || live().pending.has(noteId)
}

// 노트 읽기(E05)가 알려 준 저장 여부
export function readNoteFavorite(read: NoteRead, noteId: number, favorited: boolean): void {
  if (!isOutdated(read, noteId)) update({ saved: new Map(live().saved).set(noteId, favorited) })
}

// 목록(E35)에 맞춰, 이미 아는 노트의 저장 여부를 고친다.
export function readNoteFavoriteList(read: NoteRead, data: NoteFavoriteListResponse): void {
  const ids = new Set(data.notes.map((item) => item.note.id))
  const known = [...live().saved].filter(([id, favorited]) => favorited !== ids.has(id) && !isOutdated(read, id))
  if (known.length > 0) update({ saved: new Map([...live().saved, ...known.map(([id]) => [id, ids.has(id)] as const)]) })
}

export function clearNoteFavorites(): void {
  clearedAt = ++clock
  update(emptyState(currentSession()))
}
// 용어 쪽에서 로그인이 풀린 것을 알았을 때도 별을 비운다.
subscribeFavorite((event) => { if (event.kind === 'login_required') clearNoteFavorites() })

// ignored: 같은 노트의 요청이 이미 진행 중이거나, 응답이 오기 전에 세션이 바뀌었다.
export type NoteFavoriteResult = 'saved' | 'failed' | 'login_required' | 'ignored'

export async function saveNoteFavorite(noteId: number, favorited: boolean): Promise<NoteFavoriteResult> {
  const session = currentSession()
  if (live().pending.has(noteId)) return 'ignored'
  writtenAt.set(noteId, ++clock)
  // 누르기 전 상태를 남긴다. 목록에서 해제하는 노트는 아직 연 적이 없어 모를 수 있고, 실패하면 이 상태로 돌아간다.
  update({ pending: new Set(live().pending).add(noteId), saved: new Map(live().saved).set(noteId, !favorited) })
  const settled = () => {
    writtenAt.set(noteId, ++clock)
    return new Set([...live().pending].filter((id) => id !== noteId))
  }
  try {
    const response = await apiFetch<NoteFavoriteResponse>(`/api/note-favorites/${noteId}`, { method: 'PUT', body: { favorited } })
    if (currentSession() !== session) return 'ignored'
    update({ pending: settled(), saved: new Map(live().saved).set(noteId, response.is_favorite) })
    notifyFavorite({ kind: 'note_saved', noteId, favorited: response.is_favorite })
    return 'saved'
  } catch (error) {
    if (currentSession() !== session) return 'ignored'
    if (isLoginRequired(error)) {
      notifyFavorite({ kind: 'login_required' })
      return 'login_required'
    }
    update({ pending: settled() })
    // 목록을 다시 부르면 그 응답이 별도 맞춘다. 부른 목록이 없으면 여기서 부른다.
    if (isUncertainFailure(error) && !notifyFavorite({ kind: 'uncertain' })) matchServer()
    return 'failed'
  }
}

// 저장됐는지 알 수 없는 실패 뒤에 별을 서버 상태에 맞춘다. 목록을 펼치지 않은 화면에서도 별은 맞아야 한다.
function matchServer(): void {
  const read = beginNoteRead()
  apiFetch<NoteFavoriteListResponse>('/api/note-favorites').then((data) => readNoteFavoriteList(read, data), () => {})
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

const NONE: ReadonlySet<number> = new Set()

export function useNoteFavorite(noteId: number): { favorited: boolean; pending: boolean } {
  const session = useSession()
  const current = useSyncExternalStore(subscribe, () => state)
  const mine = current.session === session
  return { favorited: mine && (current.saved.get(noteId) ?? false), pending: mine && current.pending.has(noteId) }
}

// 저장이나 해제를 기다리는 노트
export function usePendingNotes(): ReadonlySet<number> {
  const session = useSession()
  const current = useSyncExternalStore(subscribe, () => state)
  return current.session === session ? current.pending : NONE
}
