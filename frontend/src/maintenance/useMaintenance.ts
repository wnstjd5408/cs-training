import { useContext } from 'react'
import { MaintenanceContext } from './maintenanceContext.ts'
import type { MaintenanceContextValue } from './maintenanceContext.ts'

export function useMaintenance(): MaintenanceContextValue {
  const value = useContext(MaintenanceContext)
  if (!value) throw new Error('useMaintenance는 MaintenanceProvider 안에서만 쓸 수 있다')
  return value
}
