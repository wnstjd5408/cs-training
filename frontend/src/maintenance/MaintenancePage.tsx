// M-1 점검 안내(MEG-356). 디자인 승인 2026-12-28. 주소는 바꾸지 않아, 점검이 끝나면 보려던 화면이 그대로 열린다.
import { useEffect, useRef, useState } from 'react'
import { useAuth } from '../auth/useAuth.ts'
import { AppHeader, Button, StateMessage } from '../components/index.ts'
import styles from './MaintenancePage.module.css'
import { useMaintenance } from './useMaintenance.ts'

const MESSAGES = {
  documentTitle: '점검 중 · CS 학습 노트',
  title: '지금은 점검 중이에요',
  description: '점검하는 동안에는 노트와 퀴즈를 쓸 수 없어요. 잠시 뒤에 다시 확인해 주세요.',
  recheck: '다시 확인',
  still: '아직 점검 중이에요.',
  // 서버에 닿지 못해 점검이 끝났는지 모를 때. 승인 문구에 없는 경우라 다른 화면에서 쓰는 문장을 그대로 쓴다.
  unreachable: '잠시 뒤에 다시 시도해 주세요.',
} as const

export default function MaintenancePage() {
  const { refresh } = useAuth()
  const { endMaintenance } = useMaintenance()
  const titleRef = useRef<HTMLHeadingElement>(null)
  // 다시 그려지기 전에 또 눌러도 요청은 하나만 보낸다.
  const inFlight = useRef(false)
  const [checking, setChecking] = useState(false)
  const [notice, setNotice] = useState<{ count: number; text: string } | null>(null)

  useEffect(() => {
    const previous = document.title
    document.title = MESSAGES.documentTitle
    titleRef.current?.focus()
    return () => {
      document.title = previous
    }
  }, [])

  async function recheck() {
    if (inFlight.current) return
    inFlight.current = true
    setChecking(true)
    const { failure } = await refresh()
    inFlight.current = false
    setChecking(false)
    // 그 밖의 오류는 점검이 끝난 뒤의 장애다. 화면을 열어 원래 있는 오류 안내가 보이게 한다.
    if (failure === undefined) return endMaintenance()
    setNotice((previous) => ({ count: (previous?.count ?? 0) + 1, text: failure === 'maintenance' ? MESSAGES.still : MESSAGES.unreachable }))
  }

  return (
    <div className={styles.page}>
      <AppHeader title="CS 학습 노트" wide />
      <main className={styles.main}>
        <StateMessage
          kind="empty"
          headingLevel={2}
          titleRef={titleRef}
          title={MESSAGES.title}
          description={MESSAGES.description}
          action={
            <div>
              <Button variant="primary" aria-disabled={checking ? 'true' : undefined} onClick={() => void recheck()}>
                {MESSAGES.recheck}
              </Button>
              {/* 같은 글이 이어져도 다시 읽히도록 확인할 때마다 글자 요소를 새로 만든다. */}
              <p role="status" className={styles.notice}>
                {notice ? <span key={notice.count}>{notice.text}</span> : null}
              </p>
            </div>
          }
        />
      </main>
    </div>
  )
}
