import { useSyncExternalStore } from 'react'

// PC 배치 기준 폭. 1024px 이상이면 PC 배치(왼쪽 사이드바, 오른쪽 사이드 패널 등), 미만이면 기존 모바일 배치와 바텀시트다.
// CSS 미디어 쿼리(@media (min-width: 1024px))와 같은 값이어야 하므로 이 한 곳에서만 정한다.
export const WIDE_QUERY = '(min-width: 1024px)'

// 오른쪽에 설명을 열어도 왼쪽 사이드바를 함께 두는 폭(MEG-398). 이보다 좁으면 설명을 연 동안 사이드바를 잠시 접는다.
// 노트 목록은 NoteListPage CSS의 1200px, 노트 읽기는 NoteReadPage CSS의 1360px와 같은 값이어야 한다.
const ROOMY_LIST_QUERY = '(min-width: 1200px)'
const ROOMY_READ_QUERY = '(min-width: 1360px)'

const subscribeTo = (media: string) => (callback: () => void) => {
  const query = window.matchMedia(media)
  query.addEventListener('change', callback)
  return () => query.removeEventListener('change', callback)
}
const subscribe = subscribeTo(WIDE_QUERY)
const subscribeRoomyList = subscribeTo(ROOMY_LIST_QUERY)
const subscribeRoomyRead = subscribeTo(ROOMY_READ_QUERY)

// 지금 화면이 PC 폭인지 알려 준다. 창 크기를 바꾸면 바로 다시 그려진다.
export function useWideLayout(): boolean {
  return useSyncExternalStore(subscribe, () => window.matchMedia(WIDE_QUERY).matches, () => false)
}

export function useRoomyListLayout(): boolean {
  return useSyncExternalStore(subscribeRoomyList, () => window.matchMedia(ROOMY_LIST_QUERY).matches, () => false)
}

// 지금 창 폭으로 바로 답한다. resize는 위 훅이 다시 그리기 전에 오므로, 그 안에서 폭을 계산할 때 쓴다.
export const isRoomyReadWidth = () => window.matchMedia(ROOMY_READ_QUERY).matches

export function useRoomyReadLayout(): boolean {
  return useSyncExternalStore(subscribeRoomyRead, isRoomyReadWidth, () => false)
}
