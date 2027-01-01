import { useEffect } from 'react'
import { useAuth } from '../auth/useAuth.ts'
import { resetRecentNotices, useRecentLoginLost } from './recentNotes.ts'

// 사이드바에 최근 본 노트를 둘지. 비로그인이거나 이 화면에서 로그인이 풀린 것을 알았으면 두지 않는다.
export function useRecentNotesShown(): boolean {
  const { role } = useAuth()
  const loginRequired = useRecentLoginLost()
  useEffect(resetRecentNotices, [])
  return role !== 'visitor' && !loginRequired
}
