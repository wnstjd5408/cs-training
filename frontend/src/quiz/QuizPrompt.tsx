// 오늘의 퀴즈를 지금 풀지 묻는 모달(승인된 시안 QR1-2, MEG-438). 앱 위쪽에 하나 둔다.
// 로그인한 상태로 사이트를 열거나, 로그인하거나, 열어 둔 창으로 돌아왔을 때 서버(E40)에 띄울지 묻는다.
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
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

// askedOn은 물을 때의 퀴즈 날짜(이 PC의 시계)다. 모달을 열어 둔 채 08:30이 지났는지 알아보는 데만 쓴다.
type Prompt = { quizDate: string; kind: 'new' | 'review'; askedOn: string }
type Choice = 'start' | 'later'

// 열려 있으면 모달을 띄우지 않고 기다릴 것: 다른 창과 패널(모두 dialog), 계정 메뉴
const BLOCKERS = 'dialog[open]:not([data-quiz-prompt]), [role="menu"]'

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
  const { pathname } = useLocation()
  const [prompt, setPrompt] = useState<Prompt | null>(null)

  // 모달을 연 채 뒤로 가면 닫는다. 고른 것은 아니라서 창으로 돌아오면 다시 묻는다(로그인 안내와 같은 방식).
  const [shownAt, setShownAt] = useState(pathname)
  if (shownAt !== pathname) {
    setShownAt(pathname)
    setPrompt(null)
  }

  useEffect(() => {
    let active = true
    let timer: number | undefined
    // 가리던 창이 닫히면 서버에 다시 묻는다. 기다리는 동안 다른 기기에서 풀었거나 날짜가 바뀌었을 수 있다.
    // 닫히는 창이 포커스를 돌려준 다음에 띄워야, 이 모달을 닫았을 때도 그 자리로 돌아간다.
    const unblocked = new MutationObserver(() => {
      window.clearTimeout(timer)
      timer = window.setTimeout(() => {
        if (document.querySelector(BLOCKERS)) return
        unblocked.disconnect()
        check()
      })
    })
    const check = () => {
      if (document.visibilityState !== 'visible' || isPromptSettled(session)) return
      const askedOn = currentQuizDate()
      requestQuizPrompt(session).then((response: QuizPromptResponse) => {
        // 기다리는 동안 이미 골랐으면 늦게 온 답으로 다시 띄우지 않는다.
        if (!active || isPromptSettled(session, response.quiz_date)) return
        if (response.show) {
          if (document.querySelector(BLOCKERS)) {
            unblocked.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['open'] })
            return
          }
          setPrompt({ quizDate: response.quiz_date, kind: response.kind, askedOn })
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
      window.clearTimeout(timer)
      unblocked.disconnect()
      document.removeEventListener('visibilitychange', check)
      window.removeEventListener('focus', check)
    }
  }, [session])

  if (prompt === null) return null
  const choose = (choice: Choice) => {
    // 밤새 열어 둔 모달에서 골랐으면 오늘 고른 것으로 남긴다. 지난 날짜로는 저장되지 않아 바로 다시 뜬다.
    const today = currentQuizDate()
    const quizDate = today === prompt.askedOn ? prompt.quizDate : today
    settlePrompt(session, quizDate)
    saveQuizPrompt(quizDate, choice)
    setPrompt(null)
    if (choice === 'start') navigate(userPaths.quiz)
  }
  return <PromptDialog kind={prompt.kind} onChoose={choose} />
}

function PromptDialog({ kind, onChoose }: { kind: Prompt['kind']; onChoose: (choice: Choice) => void }) {
  const ref = useRef<HTMLDialogElement>(null)
  const titleRef = useRef<HTMLHeadingElement>(null)
  const chosen = useRef(false)
  const pressedBackdrop = useRef(false)
  const titleId = useId()
  const bodyId = useId()
  const wide = useWideLayout()

  // dialog가 화면에서 빠지기 전에 닫아야 브라우저가 포커스를 돌려주므로 layout effect로 정리한다.
  useLayoutEffect(() => {
    const dialog = ref.current
    if (!dialog) return
    dialog.showModal()
    titleRef.current?.focus({ preventScroll: true })
    return () => dialog.close()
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
      data-quiz-prompt
      className={styles.dialog}
      aria-labelledby={titleId}
      aria-describedby={bodyId}
      onCancel={(event) => {
        event.preventDefault()
        choose('later')
      }}
      onPointerDown={(event) => {
        pressedBackdrop.current = event.target === ref.current
      }}
      onClick={(event) => {
        // 창 바깥(배경)을 누르면 target이 dialog 자신이다. 안에서 글자를 끌다 바깥에서 놓은 것은 세지 않는다.
        if (event.target === ref.current && pressedBackdrop.current) choose('later')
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
