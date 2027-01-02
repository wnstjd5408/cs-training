// 용어 즐겨찾기 저장·해제(E08). 용어 설명 시트와 즐겨찾기 목록이 함께 쓴다.
import { useSyncExternalStore } from 'react'
import { apiFetch } from '../api/client.ts'
import type { FavoriteResponse } from '../api/types.ts'
import { currentSession } from '../auth/sessionGeneration.ts'
import { isLoginRequired } from '../loginPrompt/isLoginRequired.ts'
import { isUncertainFailure, notifyFavorite } from './favoriteEvents.ts'

// 진행 중인 즐겨찾기 요청(로그인 세션·용어별). 시트를 닫았다 다시 열어도 같은 세션이면 같은 요청을 이어서 보게 한다.
// 서버는 요청을 이미 받았을 수 있어(닫는다고 저장이 취소되지 않는다), 다시 연 시트는 그 결과로 버튼을 맞춰야 한다.
// 세션 번호(auth/sessionGeneration)가 키에 들어가므로 로그아웃·다른 계정 로그인 뒤에 연 시트는 이전 세션의 요청을 이어받지 않는다(MEG-166).
let requests: ReadonlyMap<string, Promise<FavoriteResponse>> = new Map()
const listeners = new Set<() => void>()

function update(next: typeof requests): void {
  requests = next
  for (const listener of [...listeners]) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

const requestKey = (session: number, termId: number) => `${session}:${termId}`

export function pendingTermFavorite(session: number, termId: number): Promise<FavoriteResponse> | undefined {
  return requests.get(requestKey(session, termId))
}

// 설명 시트와 목록의 별은 같은 용어의 요청이 끝날 때까지 함께 기다린다.
export const usePendingTerms = () => useSyncExternalStore(subscribe, () => requests)
export const isTermPending = (pending: typeof requests, session: number, termId: number) => pending.has(requestKey(session, termId))

export function requestTermFavorite(session: number, termId: number, favorited: boolean): Promise<FavoriteResponse> {
  const key = requestKey(session, termId)
  const request = apiFetch<FavoriteResponse>(`/api/favorites/${termId}`, { method: 'PUT', body: { favorited } })
  update(new Map(requests).set(key, request))
  const clear = () => {
    if (requests.get(key) === request) update(new Map([...requests].filter(([each]) => each !== key)))
  }
  request.then(clear, clear)
  // 누른 화면이 이미 닫혔어도 같은 세션이면 즐겨찾기 목록에 결과를 알린다(MEG-380).
  request.then((response) => {
    if (currentSession() === session) notifyFavorite({ kind: 'saved', termId, favorited: response.is_favorite })
  }, (error: unknown) => {
    if (currentSession() !== session) return
    if (isLoginRequired(error)) notifyFavorite({ kind: 'login_required' })
    else if (isUncertainFailure(error)) notifyFavorite({ kind: 'uncertain' })
  })
  return request
}
