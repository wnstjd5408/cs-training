import { useSyncExternalStore } from 'react'
import { currentSession, subscribeSession } from './sessionGeneration.ts'

// 지금 로그인 세션 번호. 로그인·로그아웃이 성공하면 바로 다시 그린다.
export function useSession(): number {
  return useSyncExternalStore(subscribeSession, currentSession)
}
