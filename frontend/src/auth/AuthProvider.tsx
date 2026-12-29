import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { AuthContext } from './authContext.ts'
import type { AuthContextValue, AuthState } from './authContext.ts'
import { createLatestRequest } from './latestRequest.ts'
import { LOADING, loadAuthState } from './loadAuthState.ts'
import { useMaintenance } from '../maintenance/useMaintenance.ts'

// 앱 전체에서 로그인 상태를 한곳에 둔다. 시작할 때 한 번 읽고, 로그인·로그아웃 뒤에는 refresh로 다시 읽는다.
// 시작 조회와 refresh가 겹쳐도 가장 나중에 시작한 요청의 결과만 반영한다.
export function AuthProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<AuthState>(LOADING)
  const requests = useRef(createLatestRequest())
  // 상태를 한 번이라도 알았는지. 점검 응답이 이미 아는 상태를 덮지 않게 한다.
  const known = useRef(false)
  const { startMaintenance } = useMaintenance()

  const settle = useCallback((next: AuthState) => {
    if (next.failure === 'maintenance') {
      // 아는 상태가 있으면 그대로 둔다. 방문자로 바꾸면 운영자가 편집하던 화면이 닫힌다(RequireOperator).
      if (known.current) return
      startMaintenance()
    }
    known.current = next.status === 'ready'
    setState(next)
  }, [startMaintenance])

  const refresh = useCallback(async () => {
    const id = requests.current.begin()
    const next = await loadAuthState()
    if (requests.current.isLatest(id)) settle(next)
    // 호출한 쪽이 방금 읽은 상태를 확인할 수 있게 돌려준다(예: 로그인 뒤 상태를 확인하고 이동).
    return next
  }, [settle])

  const apply = useCallback((next: AuthState) => {
    // 이 시점 이후 도착하는 오래된 조회 결과가 확인된 상태를 덮어쓰지 못하게 한다.
    requests.current.begin()
    settle(next)
  }, [settle])

  useEffect(() => {
    const gate = requests.current
    const id = gate.begin()
    void loadAuthState().then((next) => {
      if (gate.isLatest(id)) settle(next)
    })
    return () => {
      // 이 효과가 정리되면(StrictMode 재실행·언마운트) 이 조회 결과는 오래된 것이 된다.
      gate.begin()
    }
  }, [settle])

  const value = useMemo<AuthContextValue>(() => ({ ...state, refresh, apply }), [state, refresh, apply])
  return <AuthContext value={value}>{children}</AuthContext>
}
