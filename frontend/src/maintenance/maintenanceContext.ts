import { createContext } from 'react'

export type MaintenanceContextValue = {
  // true면 App이 화면 대신 점검 안내(M-1)를 그린다.
  active: boolean
  // 점검 안내를 연다. 지금 화면이 사라지므로, 보던 내용이나 입력이 없는 곳에서만 부른다.
  startMaintenance: () => void
  endMaintenance: () => void
  // 화면을 여는 조회가 실패했을 때 부른다. 점검 응답이면 안내를 열고 true를 돌려준다. 아니면 false다(화면이 직접 다룬다).
  // 저장·제출·백그라운드 재조회에는 쓰지 않는다. 점검이 시작돼도 보던 화면과 입력을 남겨야 한다(MEG-356).
  handleMaintenance: (error: unknown) => boolean
}

export const MaintenanceContext = createContext<MaintenanceContextValue | null>(null)
