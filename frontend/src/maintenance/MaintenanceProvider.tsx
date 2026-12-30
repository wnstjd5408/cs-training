import { useCallback, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import { isApiError } from '../api/client.ts'
import { MaintenanceContext } from './maintenanceContext.ts'
import type { MaintenanceContextValue } from './maintenanceContext.ts'

// 점검 안내를 보여 줄지 앱 전체에서 한곳에 둔다. 로그인 상태(AuthProvider)도 이 값을 쓰므로 그 바깥에 놓는다.
export function MaintenanceProvider({ children }: { children: ReactNode }) {
  const [active, setActive] = useState(false)
  const startMaintenance = useCallback(() => setActive(true), [])
  const endMaintenance = useCallback(() => setActive(false), [])
  const handleMaintenance = useCallback((error: unknown) => {
    // 상태 503이나 service_unavailable로 판단하지 않는다. 그 응답은 일시 장애와 'AI 질문만 닫힘'에도 온다.
    if (!isApiError(error, 'maintenance')) return false
    setActive(true)
    return true
  }, [])
  const value = useMemo<MaintenanceContextValue>(
    () => ({ active, startMaintenance, endMaintenance, handleMaintenance }),
    [active, startMaintenance, endMaintenance, handleMaintenance],
  )
  return <MaintenanceContext value={value}>{children}</MaintenanceContext>
}
