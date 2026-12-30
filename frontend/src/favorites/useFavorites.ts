// 즐겨찾기 목록(E33)과 그 목록에서 연 용어 설명의 상태 (MEG-380, API spec v0.2 6절).
// PC 사이드바와 전체 목록 화면이 함께 쓴다.
//  - 목록과 열린 용어는 받은 때의 세션 번호와 함께 둔다. 로그아웃하거나 계정이 바뀌면 바로 비고, 늦게 온 응답은 버린다.
//  - 가장 나중에 시작한 요청의 응답만 쓴다. 저장(E08)이 끝나면 진행 중이던 요청을 버리고 다시 부른다.
import { useCallback, useEffect, useRef, useState } from 'react'
import { apiFetch, isApiError } from '../api/client.ts'
import type { FavoriteListResponse } from '../api/types.ts'
import { createLatestRequest } from '../auth/latestRequest.ts'
import { currentSession } from '../auth/sessionGeneration.ts'
import { useSession } from '../auth/useSession.ts'
import { isLoginRequired } from '../loginPrompt/isLoginRequired.ts'
import { useMaintenance } from '../maintenance/useMaintenance.ts'
import { subscribeFavorite } from './favoriteEvents.ts'

export type FavoriteItem = FavoriteListResponse['favorites'][number]
export type FavoriteFailure = 'rate_limited' | 'failed'

type Loaded = {
  session: number
  // null이면 아직 받지 못했다
  items: FavoriteItem[] | null
  failure: FavoriteFailure | null
  loginRequired: boolean
}

type OpenTerm = { session: number; id: number; label: string; openId: number }

type Options = {
  // 로그인이 풀린 것을 알았을 때 부른다. 목록과 설명은 이미 비운 뒤다.
  onLoginRequired: () => void
  // 설명을 닫을 때 돌아갈 용어가 목록에 하나도 없으면 포커스를 받을 요소. 앞에서부터 보이는 것을 고른다.
  focusFallback: () => (HTMLElement | null)[]
}

const isVisible = (element: HTMLElement | null): element is HTMLElement => element !== null && element.getClientRects().length > 0

export function useFavorites({ onLoginRequired, focusFallback }: Options) {
  const session = useSession()
  const { handleMaintenance } = useMaintenance()
  const [loaded, setLoaded] = useState<Loaded>({ session, items: null, failure: null, loginRequired: false })
  const [opened, setOpened] = useState<OpenTerm | null>(null)
  const requests = useRef(createLatestRequest())
  // 목록을 부른 적이 있는 세션. 펼치지 않은 목록은 저장이 끝나도 부르지 않는다.
  const wanted = useRef<number | null>(null)
  const latest = useRef({ onLoginRequired, focusFallback })
  useEffect(() => { latest.current = { onLoginRequired, focusFallback } })

  const loseLogin = useCallback(() => {
    requests.current.begin()
    wanted.current = null
    setLoaded({ session: currentSession(), items: null, failure: null, loginRequired: true })
    setOpened(null)
    latest.current.onLoginRequired()
  }, [])

  // quiet: 실패해도 보던 목록을 그대로 둔다.
  const load = useCallback((quiet = false) => {
    const id = requests.current.begin()
    const startedIn = currentSession()
    wanted.current = startedIn
    const stale = () => !requests.current.isLatest(id) || currentSession() !== startedIn
    apiFetch<FavoriteListResponse>('/api/favorites').then((data) => {
      if (!stale()) setLoaded({ session: startedIn, items: data.favorites, failure: null, loginRequired: false })
    }, (error: unknown) => {
      if (stale()) return
      if (isLoginRequired(error)) return loseLogin()
      if (!quiet) handleMaintenance(error)
      const failure = isApiError(error, 'rate_limited') ? 'rate_limited' : 'failed'
      setLoaded((previous) => {
        const items = previous.session === startedIn ? previous.items : null
        return { session: startedIn, items, failure: quiet && items ? previous.failure : failure, loginRequired: false }
      })
    })
  }, [handleMaintenance, loseLogin])

  // 화면을 떠나면 진행 중이던 요청의 응답을 쓰지 않는다.
  useEffect(() => {
    const gate = requests.current
    return () => { gate.begin() }
  }, [])

  const drop = useCallback((termId: number) => {
    setLoaded((previous) => previous.items ? { ...previous, items: previous.items.filter((item) => item.term.id !== termId) } : previous)
  }, [])

  useEffect(() => subscribeFavorite((event) => {
    if (wanted.current !== currentSession()) return
    if (event.kind === 'login_required') return loseLogin()
    if (event.kind === 'saved' && !event.favorited) drop(event.termId)
    load(event.kind === 'uncertain')
  }), [drop, load, loseLogin])

  const reload = useCallback(() => {
    setLoaded((previous) => ({ ...previous, failure: null }))
    load()
  }, [load])

  const current = loaded.session === session ? loaded : null
  const term = opened?.session === session ? opened : null

  // 용어 줄이 들어 있는 요소. 줄에는 data-favorite-term이 있다.
  const rows = useRef<HTMLElement | null>(null)
  const attachRows = useCallback((element: HTMLElement | null) => { rows.current = element }, [])
  const openCount = useRef(0)
  // 설명을 닫을 때 포커스를 줄 순서: 누른 용어, 그다음 용어들, 앞 용어들
  const focusOrder = useRef<number[]>([])
  // 설명이 삭제된 용어. 닫을 때 목록에서 뺀다.
  const missing = useRef<number | null>(null)

  const openTerm = (item: FavoriteItem) => {
    const ids = (current?.items ?? []).map((each) => each.term.id)
    const at = ids.indexOf(item.term.id)
    focusOrder.current = [item.term.id, ...ids.slice(at + 1), ...ids.slice(0, Math.max(at, 0)).reverse()]
    missing.current = null
    openCount.current += 1
    setOpened({ session, id: item.term.id, label: item.term.label, openId: openCount.current })
  }

  const closeTerm = () => {
    setOpened(null)
    if (term && missing.current === term.id) {
      drop(term.id)
      load()
    }
  }

  const focusTarget = useCallback(() => {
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
  useEffect(() => {
    if (wasOpen.current && !isOpen && !document.activeElement?.closest('dialog[open]')) focusTarget()?.focus({ preventScroll: true })
    wasOpen.current = isOpen
  }, [isOpen, focusTarget])

  return {
    session,
    items: current?.items ?? null,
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
