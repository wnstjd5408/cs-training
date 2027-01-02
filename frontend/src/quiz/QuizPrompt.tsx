// 오늘의 퀴즈를 지금 풀지 묻는 모달(승인된 시안 QR1-2, MEG-438). 앱 위쪽에 하나 둔다.
// 로그인한 상태로 사이트를 열거나, 로그인하거나, 열어 둔 창으로 돌아왔을 때 서버(E40)에 띄울지 묻는다.
import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { matchPath, useLocation, useNavigate } from 'react-router'
import type { QuizPromptResponse } from '../api/types.ts'
import { useAuth } from '../auth/useAuth.ts'
import { useSession } from '../auth/useSession.ts'
import { Button } from '../components/index.ts'
import { useWideLayout } from '../components/useWideLayout.ts'
import { userPaths } from '../routes/paths.ts'
import { currentQuizDate, isPromptSettled, requestQuizPrompt, saveQuizPrompt, settlePrompt } from './quizPrompt.ts'
import styles from './QuizPrompt.module.css'

const MESSAGES = {
  new: { title: '어제 본 용어, 떠올려 볼까요?', body: '답을 쓰지 않고 떠올려만 봐도 돼요.' },
  review: { title: '다시 볼 문제가 있어요', body: '지난번에 헷갈렸던 문제를 다시 떠올려 볼 수 있어요.' },
  laterWide: "나중에 왼쪽 메뉴의 '오늘의 퀴즈'에서 풀 수도 있어요.",
  laterNarrow: "나중에 노트 목록의 '오늘의 퀴즈'에서 풀 수도 있어요.",
  later: '나중에',
  start: '풀기',
} as const

// 모달을 띄우는 화면. 퀴즈, 운영자, 내 정보, 로그인 화면에서는 띄우지 않는다(시안 메모).
const SCREENS = [userPaths.noteList, userPaths.noteRead, userPaths.favorites, userPaths.guide]

type Prompt = { quizDate: string; kind: 'new' | 'review' }
type Choice = 'start' | 'later'

export function QuizPrompt() {
  const { status, role } = useAuth()
  const session = useSession()
  const { pathname, search } = useLocation()
  const member = status === 'ready' && role !== 'visitor'
  // 오늘의 퀴즈를 직접 열었으면 이 창에서는 그날 묻지 않는다. "다시 볼 문제" 탭은 오늘의 퀴즈를 연 것이 아니다.
  const openedQuiz = member && matchPath(userPaths.quiz, pathname) !== null && new URLSearchParams(search).get('tab') !== 'review'
  useEffect(() => {
    if (openedQuiz) settlePrompt(session, currentQuizDate())
  }, [openedQuiz, session])

  if (!member || !SCREENS.some((path) => matchPath(path, pathname))) return null
  return <PromptGate key={session} session={session} />
}

function PromptGate({ session }: { session: number }) {
  const navigate = useNavigate()
  const [prompt, setPrompt] = useState<Prompt | null>(null)

  useEffect(() => {
    let active = true
    const check = () => {
      if (document.visibilityState !== 'visible' || isPromptSettled(session)) return
      requestQuizPrompt(session).then((response: QuizPromptResponse) => {
        // 기다리는 동안 이미 골랐으면 늦게 온 답으로 다시 띄우지 않는다.
        if (!active || isPromptSettled(session, response.quiz_date)) return
        if (response.show) {
          setPrompt({ quizDate: response.quiz_date, kind: response.kind })
          return
        }
        settlePrompt(session, response.quiz_date)
        setPrompt(null)
      }).catch(() => {
        // 401, 오류, 점검이면 띄우지 않는다. 창으로 돌아오면 다시 묻는다.
      })
    }
    check()
    document.addEventListener('visibilitychange', check)
    window.addEventListener('focus', check)
    return () => {
      active = false
      document.removeEventListener('visibilitychange', check)
      window.removeEventListener('focus', check)
    }
  }, [session])

  if (prompt === null) return null
  const choose = (choice: Choice) => {
    settlePrompt(session, prompt.quizDate)
    saveQuizPrompt(prompt.quizDate, choice)
    setPrompt(null)
    if (choice === 'start') navigate(userPaths.quiz)
  }
  return <PromptDialog kind={prompt.kind} onChoose={choose} />
}

function PromptDialog({ kind, onChoose }: { kind: Prompt['kind']; onChoose: (choice: Choice) => void }) {
  const ref = useRef<HTMLDialogElement>(null)
  const titleRef = useRef<HTMLHeadingElement>(null)
  const chosen = useRef(false)
  const titleId = useId()
  const bodyId = useId()
  const wide = useWideLayout()

  // 다른 창이나 패널(모두 dialog다)이 열려 있으면 닫힌 뒤에 연다.
  useEffect(() => {
    const dialog = ref.current
    if (!dialog) return
    let timer: number | undefined
    const open = () => {
      if (dialog.open || document.querySelector('dialog[open]')) return
      observer.disconnect()
      dialog.showModal()
      titleRef.current?.focus({ preventScroll: true })
    }
    // 닫히는 창이 포커스를 돌려준 다음에 열어야, 이 모달을 닫았을 때도 그 자리로 돌아간다.
    const observer = new MutationObserver(() => {
      window.clearTimeout(timer)
      timer = window.setTimeout(open)
    })
    observer.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['open'] })
    open()
    return () => {
      window.clearTimeout(timer)
      observer.disconnect()
      if (dialog.open) dialog.close()
    }
  }, [])

  const choose = useCallback((choice: Choice) => {
    if (chosen.current) return
    chosen.current = true
    // 먼저 닫아야 브라우저가 포커스를 보던 자리로 돌려준다.
    ref.current?.close()
    onChoose(choice)
  }, [onChoose])

  return (
    <dialog
      ref={ref}
      className={styles.dialog}
      aria-labelledby={titleId}
      aria-describedby={bodyId}
      onCancel={(event) => {
        event.preventDefault()
        choose('later')
      }}
      onClick={(event) => {
        // 창 바깥(배경)을 누르면 target이 dialog 자신이다.
        if (event.target === ref.current) choose('later')
      }}
    >
      <div className={styles.inner}>
        <h2 id={titleId} ref={titleRef} tabIndex={-1} className={styles.title}>{MESSAGES[kind].title}</h2>
        <div id={bodyId}>
          <p className={styles.body}>{MESSAGES[kind].body}</p>
          <p className={styles.later}>{wide ? MESSAGES.laterWide : MESSAGES.laterNarrow}</p>
        </div>
        <div className={styles.actions}>
          <Button onClick={() => choose('later')}>{MESSAGES.later}</Button>
          <Button variant="primary" onClick={() => choose('start')}>{MESSAGES.start}</Button>
        </div>
      </div>
    </dialog>
  )
}
