import { AccountMenu } from '../account/AccountMenu.tsx'
import { useAuth } from '../auth/useAuth.ts'
import { AppHeader } from '../components/index.ts'
import { userPaths } from '../routes/paths.ts'

// 볼 수 없거나 불러오지 못한 가이드의 헤더. 로그인한 사용자에게만 계정 메뉴를 두고, 방문자의 헤더는 바꾸지 않는다(MEG-400).
export function GuideFallbackHeader() {
  const { status, role } = useAuth()
  const signedIn = status === 'ready' && role !== 'visitor'
  return <AppHeader backTo={userPaths.noteList} wide={signedIn} actions={signedIn ? <AccountMenu /> : null} />
}
