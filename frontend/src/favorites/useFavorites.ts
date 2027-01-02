// 즐겨찾기 목록(용어 E33, 노트 E35), 목록에서 해제하기, 목록에서 연 용어 설명의 상태 (MEG-380·MEG-421).
// PC 사이드바와 전체 목록 화면이 함께 쓴다.
//  - 목록과 열린 용어는 받은 때의 세션 번호와 함께 둔다. 로그아웃하거나 계정이 바뀌면 바로 비고, 늦게 온 응답은 버린다.
//  - 두 목록은 함께 부르고, 하나라도 받지 못하면 실패로 본다.
//  - 가장 나중에 시작한 요청의 응답만 쓴다. 저장(E08·E36)이 끝나면 진행 중이던 요청을 버리고 다시 부른다.
import { useCallback, useEffect, useRef, useState } from 'react'
import { apiFetch, isApiError } from '../api/client.ts'
import type { FavoriteListResponse, NoteFavoriteListResponse } from '../api/types.ts'
import { createLatestRequest } from '../auth/latestRequest.ts'
import { currentSession } from '../auth/sessionGeneration.ts'
import { useSession } from '../auth/useSession.ts'
import { isLoginRequired } from '../loginPrompt/isLoginRequired.ts'
import { useMaintenance } from '../maintenance/useMaintenance.ts'
import { subscribeFavorite } from './favoriteEvents.ts'
import { beginNoteRead, clearNoteFavorites, readNoteFavoriteList, saveNoteFavorite, usePendingNotes } from './noteFavorites.ts'
import type { NoteFavoriteResult } from './noteFavorites.ts'
import { isTermPending, requestTermFavorite, usePendingTerms } from './termFavorites.ts'

export type FavoriteItem = FavoriteListResponse['favorites'][number]
export type FavoriteNote = NoteFavoriteListResponse['notes'][number]
export type FavoriteFailure = 'rate_limited' | 'failed'

type Loaded = {
  session: number
  // null이면 아직 받지 못했다. 용어와 노트는 함께 받는다.
  items: FavoriteItem[] | null
  notes: FavoriteNote[] | null
  failure: FavoriteFailure | null
  loginRequired: boolean
}

// 목록에서 해제하지 못한 줄. count는 해제한 횟수로, 스크린 리더에 알릴 때 쓴다.
type Removal = { session: number; failed: ReadonlySet<string>; count: number }
const noRemoval = (session: number): Removal => ({ session, failed: new Set(), count: 0 })
const without = (keys: ReadonlySet<string>, key: string) => new Set([...keys].filter((each) => each !== key))

export const noteKey = (id: number) => `note-${id}`
export const termKey = (id: number) => `term-${id}`

type OpenTerm = { session: number; id: number; label: string; openId: number }

type Options = {
  // 이 목록이 화면의 본문인지. 본문을 처음 받을 때만 점검 안내로 화면을 바꾼다. 이미 보던 내용이 있으면 목록 자리에 오류만 보인다.
  ownScreen?: boolean
  // 로그인이 풀린 것을 알았을 때 부른다. 목록과 설명은 이미 비운 뒤다.
  // inList: 포커스가 곧 사라질 목록 안에 있었다.
  onLoginRequired: (inList: boolean) => void
  // 설명을 닫을 때 돌아갈 용어가 목록에 하나도 없으면 포커스를 받을 요소. 앞에서부터 보이는 것을 고른다.
  focusFallback: () => (HTMLElement | null)[]
}

// 접힌 사이드바는 자리에 남아 있고 inert다(MEG-398).
const isVisible = (element: HTMLElement | null): element is HTMLElement => element !== null && element.getClientRects().length > 0 && element.closest('[inert]') === null

export function useFavorites({ ownScreen = false, onLoginRequired, focusFallback }: Options) {
  const session = useSession()
  const { handleMaintenance } = useMaintenance()
  const [loaded, setLoaded] = useState<Loaded>({ session, items: null, notes: null, failure: null, loginRequired: false })
  const [removal, setRemoval] = useState(() => noRemoval(session))
  const pendingNotes = usePendingNotes()
  const pendingTerms = usePendingTerms()
  const [opened, setOpened] = useState<OpenTerm | null>(null)
  const requests = useRef(createLatestRequest())
  // 목록을 부른 적이 있는 세션. 펼치지 않은 목록은 저장이 끝나도 부르지 않는다.
  const wanted = useRef<number | null>(null)
  // 목록을 받은 적이 있는 세션
  const received = useRef<number | null>(null)
  const latest = useRef({ onLoginRequired, focusFallback })
  // 용어 줄이 들어 있는 요소. 줄에는 data-favorite-term이 있다.
  const rows = useRef<HTMLElement | null>(null)
  useEffect(() => { latest.current = { onLoginRequired, focusFallback } })

  const loseLogin = useCallback(() => {
    requests.current.begin()
    wanted.current = null
    clearNoteFavorites()
    setLoaded({ session: currentSession(), items: null, notes: null, failure: null, loginRequired: true })
    setOpened(null)
    latest.current.onLoginRequired(rows.current?.contains(document.activeElement) ?? false)
  }, [])

  // quiet: 실패해도 보던 목록을 그대로 둔다.
  const load = useCallback((quiet = false) => {
    const id = requests.current.begin()
    const startedIn = currentSession()
    wanted.current = startedIn
    const stale = () => !requests.current.isLatest(id) || currentSession() !== startedIn
    const read = beginNoteRead()
    void Promise.allSettled([
      apiFetch<FavoriteListResponse>('/api/favorites'),
      apiFetch<NoteFavoriteListResponse>('/api/note-favorites'),
    ]).then(([terms, notes]) => {
      if (stale()) return
      if (notes.status === 'fulfilled') readNoteFavoriteList(read, notes.value)
      if (terms.status === 'fulfilled' && notes.status === 'fulfilled') {
        received.current = startedIn
        const listed = new Set([...terms.value.favorites.map((item) => termKey(item.term.id)), ...notes.value.notes.map((item) => noteKey(item.note.id))])
        setRemoval((previous) => ({ ...previous, failed: new Set([...previous.failed].filter((key) => listed.has(key))) }))
        setLoaded({ session: startedIn, items: terms.value.favorites, notes: notes.value.notes, failure: null, loginRequired: false })
        return
      }
      const errors = [terms, notes].flatMap((result): unknown[] => result.status === 'rejected' ? [result.reason] : [])
      if (errors.some(isLoginRequired)) return loseLogin()
      if (ownScreen && received.current !== startedIn && errors.some(handleMaintenance)) return
      const failure = errors.some((error) => isApiError(error, 'rate_limited')) ? 'rate_limited' : 'failed'
      setLoaded((previous) => {
        const kept = previous.session === startedIn ? previous : { items: null, notes: null, failure: null }
        return { session: startedIn, items: kept.items, notes: kept.notes, failure: quiet && kept.items ? kept.failure : failure, loginRequired: false }
      })
    })
  }, [ownScreen, handleMaintenance, loseLogin])

  // 화면을 떠나면 진행 중이던 요청의 응답을 쓰지 않는다.
  useEffect(() => {
    const gate = requests.current
    return () => { gate.begin() }
  }, [])

  const drop = useCallback((termId: number) => {
    setLoaded((previous) => previous.items ? { ...previous, items: previous.items.filter((item) => item.term.id !== termId) } : previous)
  }, [])

  const dropNote = useCallback((noteId: number) => {
    setLoaded((previous) => previous.notes ? { ...previous, notes: previous.notes.filter((item) => item.note.id !== noteId) } : previous)
  }, [])

  useEffect(() => subscribeFavorite((event) => {
    if (wanted.current !== currentSession()) return
    if (event.kind === 'login_required') return loseLogin()
    if (event.kind === 'saved' || event.kind === 'note_saved') {
      const key = event.kind === 'saved' ? termKey(event.termId) : noteKey(event.noteId)
      // 앞서 해제하지 못했다는 안내를 거둔다. 다시 저장해 돌아온 줄에 붙어 있으면 안 된다.
      setRemoval((previous) => previous.failed.has(key) ? { ...previous, failed: without(previous.failed, key) } : previous)
    }
    if (event.kind === 'saved' && !event.favorited) drop(event.termId)
    if (event.kind === 'note_saved' && !event.favorited) dropNote(event.noteId)
    load(event.kind === 'uncertain')
    return 'reloading'
  }), [drop, dropNote, load, loseLogin])

  const reload = useCallback(() => {
    setLoaded((previous) => ({ ...previous, failure: null }))
    setRemoval((previous) => ({ ...previous, failed: new Set() }))
    load()
  }, [load])

  // 목록의 별로 해제한다(PRD AC-10). 결과는 favoriteEvents가 목록에 반영하고, 여기서는 줄의 상태만 맞춘다.
  const remove = (key: string, send: () => Promise<NoteFavoriteResult>) => {
    const startedIn = currentSession()
    const patch = (change: (previous: Removal) => Partial<Removal>) => setRemoval((previous) => {
      const base = previous.session === startedIn ? previous : noRemoval(startedIn)
      return { ...base, ...change(base) }
    })
    patch(({ failed }) => ({ failed: without(failed, key) }))
    void send().then((result) => {
      if (currentSession() !== startedIn) return
      patch(({ failed, count }) => ({
        failed: result === 'failed' ? new Set(failed).add(key) : failed,
        count: result === 'saved' ? count + 1 : count,
      }))
    })
  }
  const removeNote = (noteId: number) => {
    if (!pendingNotes.has(noteId)) remove(noteKey(noteId), () => saveNoteFavorite(noteId, false))
  }
  const removeTerm = (termId: number) => {
    const startedIn = currentSession()
    if (isTermPending(pendingTerms, startedIn, termId)) return
    remove(termKey(termId), () => requestTermFavorite(startedIn, termId, false).then(() => 'saved' as const, (error: unknown) => isLoginRequired(error) ? 'login_required' as const : 'failed' as const))
  }

  const current = loaded.session === session ? loaded : null
  const removing = removal.session === session ? removal : noRemoval(session)
  const term = opened?.session === session ? opened : null

  const attachRows = useCallback((element: HTMLElement | null) => { rows.current = element }, [])
  const openCount = useRef(0)
  // 마지막으로 설명을 연 세션. 로그아웃으로 닫힐 때는 포커스를 계정 메뉴에 그대로 둔다.
  const openedIn = useRef<number | null>(null)
  // 설명을 닫을 때 포커스를 줄 순서: 누른 용어, 그다음 용어들, 앞 용어들
  const focusOrder = useRef<number[]>([])
  // 설명이 삭제된 용어. 닫을 때 목록에서 뺀다.
  const missing = useRef<number | null>(null)

  // 설명이 삭제된 것으로 확인된 용어를 목록에서 뺀다.
  const forgetMissing = () => {
    if (missing.current === null) return
    drop(missing.current)
    missing.current = null
    load()
  }

  const openTerm = (item: FavoriteItem) => {
    // 삭제 안내를 닫지 않고 바로 다른 용어를 누른 경우
    if (missing.current !== item.term.id) forgetMissing()
    const ids = (current?.items ?? []).map((each) => each.term.id)
    const at = ids.indexOf(item.term.id)
    focusOrder.current = [item.term.id, ...ids.slice(at + 1), ...ids.slice(0, Math.max(at, 0)).reverse()]
    openedIn.current = session
    openCount.current += 1
    setOpened({ session, id: item.term.id, label: item.term.label, openId: openCount.current })
  }

  const closeTerm = () => {
    setOpened(null)
    forgetMissing()
  }

  const focusTarget = useCallback(() => {
    if (openedIn.current !== currentSession()) return null
    for (const id of focusOrder.current) {
      const row = rows.current?.querySelector<HTMLElement>(`[data-favorite-term="${id}"]`) ?? null
      if (isVisible(row)) return row
    }
    return latest.current.focusFallback().find(isVisible) ?? null
  }, [])

  // PC 패널은 returnFocus로 돌아간다. 바텀시트는 연 요소로만 돌아가 그 줄이 사라졌으면 포커스가 갈 곳을 잃으므로, 닫힌 뒤 여기서 한 번 더 맞춘다.
  // 다른 시트가 이미 열려 포커스를 가졌으면 빼앗지 않는다.
  const isOpen = term !== null
  const wasOpen = useRef(false)
  const returned = useRef<HTMLElement | null>(null)
  const giveFocus = useCallback(() => {
    returned.current = focusTarget()
    returned.current?.focus({ preventScroll: true })
  }, [focusTarget])
  useEffect(() => {
    if (wasOpen.current && !isOpen && !document.activeElement?.closest('dialog[open]')) giveFocus()
    if (isOpen) returned.current = null
    wasOpen.current = isOpen
  }, [isOpen, giveFocus])
  // 해제하자마자 닫으면 아직 남아 있던 줄로 돌아갔다가 저장이 끝난 뒤 그 줄이 사라진다. 그때 다음 자리로 옮긴다.
  const items = current?.items ?? null
  useEffect(() => {
    if (returned.current && !returned.current.isConnected && document.activeElement === document.body) giveFocus()
  }, [items, giveFocus])

  return {
    session,
    items,
    notes: current?.notes ?? null,
    removeNote,
    removeTerm,
    // 줄(noteKey·termKey)의 해제 상태. 상단의 별이나 용어 설명에서 바꾸는 중인 것도 기다리는 줄로 본다.
    isBusy: (key: string) => [...pendingNotes].some((id) => noteKey(id) === key) || (items ?? []).some(({ term: { id } }) => termKey(id) === key && isTermPending(pendingTerms, session, id)),
    removeFailed: (key: string) => removing.failed.has(key),
    removedCount: removing.count,
    failure: current?.failure ?? null,
    loginRequired: current?.loginRequired ?? false,
    load,
    reload,
    attachRows,
    openTermId: term?.id ?? null,
    openTerm,
    // TermSheet에 그대로 넘긴다. 로그인이 풀린 저장 실패는 favoriteEvents로 이미 처리했다.
    sheet: {
      open: isOpen,
      onClose: closeTerm,
      openId: term?.openId ?? 0,
      termId: term?.id ?? null,
      label: term?.label ?? '',
      onLoginRequired: isLoginRequired,
      onMissing: () => { missing.current = term?.id ?? null },
      returnFocus: focusTarget,
    },
  }
}

export type Favorites = ReturnType<typeof useFavorites>
