// PC 노트 목록의 왼쪽 사이드바를 접었는지(MEG-374). 이 브라우저에만 남기는 화면 설정이라 계정과 관계없다.
// 저장소가 막혀 있으면 이 탭에서만 기억하고, 읽지 못하면 펼친다.
import { useCallback, useState } from 'react'

export const SIDEBAR_STORAGE_KEY = 'note-list.sidebar'

let remembered: boolean | null = null

function readClosed(): boolean {
  if (remembered !== null) return remembered
  try {
    return window.localStorage.getItem(SIDEBAR_STORAGE_KEY) === 'closed'
  } catch {
    return false
  }
}

function storeClosed(closed: boolean) {
  remembered = closed
  try {
    window.localStorage.setItem(SIDEBAR_STORAGE_KEY, closed ? 'closed' : 'open')
  } catch {
    // 저장하지 못해도 접고 펴는 동작은 그대로 된다.
  }
}

export function useSidebarClosed(): [closed: boolean, toggle: () => void] {
  const [closed, setClosed] = useState(readClosed)
  const toggle = useCallback(() => {
    storeClosed(!closed)
    setClosed(!closed)
  }, [closed])
  return [closed, toggle]
}
