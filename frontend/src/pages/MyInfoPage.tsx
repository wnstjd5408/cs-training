// F4-5 내 정보(MEG-65). 로그인한 사용자의 표시 이름과 역할만 읽기 전용으로 보여 준다. 이메일은 MVP에서 뺐다.
import { useEffect, useRef, useState } from 'react'
import type { MouseEvent } from 'react'
import { Navigate, useLocation, useNavigate } from 'react-router'
import { AppHeader, Button, StateMessage } from '../components/index.ts'
import { clearExplicitLogout, isExplicitLogout } from '../auth/logoutIntent.ts'
import { useAuth } from '../auth/useAuth.ts'
import { SignedInAccountMenu } from '../account/AccountMenu.tsx'
import { ROLE_LABEL } from '../account/roleLabel.ts'
import { isPlainClick } from '../components/isPlainClick.ts'
import { readFromPath } from '../routes/fromPath.ts'
import { userPaths } from '../routes/paths.ts'
import styles from './MyInfoPage.module.css'

// 계정 메뉴가 넘겨 준 "어디서 열었는지". 없거나 앱 안 경로가 아니면 과목·노트 목록으로 돌아간다.
function backPath(state: unknown): string {
  return readFromPath(state) ?? userPaths.noteList
}

export default function MyInfoPage() {
  const location = useLocation()
  const { status, role, displayName, refresh } = useAuth()
  const navigate = useNavigate()
  const back = backPath(location.state)

  // 이 화면을 로그인한 상태로 본 적이 있는지. 보던 중에 직접 로그아웃한 경우를 가른다.
  const signedIn = status === 'ready' && role !== 'visitor'
  const [wasSignedIn, setWasSignedIn] = useState(false)
  if (signedIn && !wasSignedIn) setWasSignedIn(true)
  // 다시 로그인했으면 이전 로그아웃 표시는 필요 없다.
  useEffect(() => {
    if (signedIn) clearExplicitLogout()
  }, [signedIn])

  // 계정 메뉴로 들어왔으면 브라우저 기록에서 한 칸 돌아간다. 연 화면이 자기 상태(가이드의 닫기 목적지, 목록의 과목·위치)를 그대로 되찾는다.
  // 화면이 바뀌기 전에 한 번 더 눌러도 두 칸 돌아가지 않게 한 번만 이동한다.
  const leaving = useRef(false)
  function goBack(event: MouseEvent) {
    const historyIndex = (window.history.state as { idx?: number } | null)?.idx ?? 0
    const fromMenu = Boolean((location.state as { from?: unknown } | null)?.from)
    if (!fromMenu || !(historyIndex > 0) || !isPlainClick(event)) return
    event.preventDefault()
    if (leaving.current) return
    leaving.current = true
    void navigate(-1)
  }

  // 상태를 읽는 중이거나 읽지 못했으면 계정 아이콘 없이 "돌아가기"만 둔다.
  const header = <AppHeader title="CS 학습 노트" backTo={back} backLabel="돌아가기" onBack={goBack} wide actions={<SignedInAccountMenu />} />

  // 상태를 읽는 동안과 읽지 못했을 때는 방문자로 오해해 로그인 화면으로 보내지 않는다.
  if (status === 'loading') {
    return (
      <div className={styles.page}>
        {header}
        <main className={styles.main}>
          <StateMessage kind="loading" title="내 정보를 불러오는 중이에요" />
        </main>
      </div>
    )
  }
  if (status === 'error') {
    return (
      <div className={styles.page}>
        {header}
        <main className={styles.main}>
          <StateMessage
            kind="error"
            title="내 정보를 불러오지 못했어요"
            description="잠시 뒤에 다시 시도해 주세요."
            action={<Button onClick={() => void refresh()}>다시 시도</Button>}
          />
        </main>
      </div>
    )
  }
  // 로그인하지 않았으면 내 정보가 없다. 이 화면에서 직접 로그아웃했으면 다른 화면처럼 노트 목록으로 보낸다.
  // 아니면 로그인 화면으로 보내고, 로그인하면 내 정보로 돌아온다.
  if (role === 'visitor') {
    return wasSignedIn && isExplicitLogout()
      ? <Navigate to={userPaths.noteList} replace />
      : <Navigate to={userPaths.login} replace state={{ from: location.pathname }} />
  }

  return (
    <div className={styles.page}>
      {header}
      <main className={styles.main}>
        <h1 className={styles.title}>내 정보</h1>
        <section aria-labelledby="my-info-account" className={styles.box}>
          <h2 id="my-info-account" className={styles.boxTitle}>
            계정
          </h2>
          <dl className={styles.details}>
            <dt>표시 이름</dt>
            <dd>{displayName ?? '-'}</dd>
            <dt>역할</dt>
            <dd>{ROLE_LABEL[role]}</dd>
          </dl>
        </section>
        <p className={styles.note}>운영자가 만든 계정 정보예요. 이 화면에서는 볼 수만 있어요.</p>
      </main>
    </div>
  )
}
