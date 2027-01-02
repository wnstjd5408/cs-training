import { useRoutes } from 'react-router'
import MaintenancePage from './maintenance/MaintenancePage.tsx'
import { useMaintenance } from './maintenance/useMaintenance.ts'
import AccessNotice from './operator/AccessNotice.tsx'
import { QuizPrompt } from './quiz/QuizPrompt.tsx'
import { appRoutes } from './routes/index.tsx'

function App() {
  const { active } = useMaintenance()
  // 점검이 끝나면 화면을 새로 그려, 보려던 주소의 조회를 처음부터 다시 한다.
  return active ? <MaintenancePage /> : <Screens />
}

function Screens() {
  const routes = useRoutes(appRoutes)
  return (
    <>
      {routes}
      <AccessNotice />
      <QuizPrompt />
    </>
  )
}

export default App
