import { useCallback, useEffect, useId, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router'
import { AccountMenu } from '../account/AccountMenu.tsx'
import { isApiError } from '../api/client.ts'
import type { QuizItem } from '../api/types.ts'
import { currentSession } from '../auth/sessionGeneration.ts'
import { LoginLink } from '../auth/LoginLink.tsx'
import { useAuth } from '../auth/useAuth.ts'
import { useSession } from '../auth/useSession.ts'
import { AppHeader, Button, LinkButton, StateMessage } from '../components/index.ts'
import { cx } from '../components/cx.ts'
import { TermSheet } from '../glossary/TermSheet.tsx'
import { LOGIN_PROMPT_MESSAGES } from '../loginPrompt/messages.ts'
import { useLoginPrompt } from '../loginPrompt/useLoginPrompt.ts'
import { useMaintenance } from '../maintenance/useMaintenance.ts'
import { createDrafts } from '../quiz/drafts.ts'
import { QuizRun } from '../quiz/QuizRun.tsx'
import type { OpenTerm } from '../quiz/QuizQuestion.tsx'
import { classifyQuizError, pollDelayMs, quizRetryAvailableAt, requestQuizToday } from '../quiz/quizToday.ts'
import type { QuizFailure } from '../quiz/quizToday.ts'
import { ReviewPanel } from '../quiz/ReviewPanel.tsx'
import { useReviews } from '../quiz/useReviews.ts'
import { quizReviewsPath, userPaths } from '../routes/paths.ts'
import quizStyles from '../quiz/quiz.module.css'
import styles from './QuizPage.module.css'

// 화면 문구. 시안(QR 예외)에 있는 것은 시안 그대로이고, AI 사용 한도와 요청 오류는 시안에 없어 전에 쓰던 문구다.
const MESSAGES = {
  title: '퀴즈',
  today: '오늘의 퀴즈',
  reviews: '다시 볼 문제',
  loading: '오늘의 퀴즈를 불러오는 중이에요',
  generating: '퀴즈를 만드는 중이에요',
  generatingDescription: '잠시 뒤에 저절로 다시 확인해요.',
  generatingWithReviews: '잠시 뒤에 저절로 다시 확인해요. 기다리는 동안 다시 볼 문제를 볼 수 있어요.',
  noneTitle: '오늘 풀 퀴즈가 없어요',
  noneDescription: '노트에서 용어를 열어 보면 다음 날 퀴즈가 만들어져요.',
  notOpenTitle: '지금 볼 수 있는 문제가 없어요',
  notOpenDescription: '오늘 문제는 아침 8시 30분부터 볼 수 있어요.',
  failedTitle: '오늘의 퀴즈를 만들지 못했어요',
  failedDescription: '오늘은 더 만들 수 없어요. 노트를 읽고 내일 다시 와 주세요.',
  failedWithReviews: '오늘은 더 만들 수 없어요. 다시 볼 문제는 지금 볼 수 있어요.',
  limitTitle: '지금은 AI 사용 한도가 차서 퀴즈를 만들 수 없어요',
  limitDescription: '잠시 뒤에 다시 확인해 주세요.',
  loginTitle: '오늘의 퀴즈는 로그인한 뒤에 볼 수 있어요',
  errors: {
    rate_limited: '요청이 많아요. 잠시 뒤에 다시 시도해 주세요.',
    ai_unavailable: '퀴즈를 만드는 중 AI에 문제가 생겼어요. 다시 시도해 주세요.',
    failed: '퀴즈를 불러오지 못했어요',
  } satisfies Record<QuizFailure, string>,
  waitBefore: (seconds: number) => `${seconds}초 뒤에 다시 시도할 수 있어요`,
  recheck: '다시 확인',
  retry: '다시 시도',
  toNotes: '노트 보러 가기',
  toReviews: '다시 볼 문제 보기',
}

// 응답이 이보다 오래 걸리면 새 문제를 만드는 중으로 보고 안내를 바꾼다. 서버는 다 만든 뒤에야 첫 응답을 준다.
const SLOW_MS = 2000

// 화면이 보이는 상태. 서버의 여섯 상태(HTTP 200)와 오류, 로그인 필요를 나눠 보인다.
type View =
  | { kind: 'ready'; items: QuizItem[]; carriedOver: boolean; day: string }
  | { kind: 'not_open' }
  | { kind: 'none' }
  | { kind: 'generating' }
  | { kind: 'failed' }
  | { kind: 'ai_limit_reached' }
  | { kind: 'login' }
  | { kind: 'error'; reason: QuizFailure; until: number | null; seconds: number }

// 서버가 약속한 여섯 상태가 아니거나 ready인데 문항 목록이 배열이 아니면 화면을 깨지 않고 불러오지 못한 것으로 안내한다.
const FINAL_STATES = ['not_open', 'none', 'failed', 'ai_limit_reached'] as const
const BAD_RESPONSE: View = { kind: 'error', reason: 'failed', until: null, seconds: 0 }

function isItem(value: unknown): value is QuizItem {
  if (typeof value !== 'object' || value === null) return false
  const item = value as QuizItem
  return typeof item.id === 'number' && typeof item.question === 'string' && typeof item.revealed === 'boolean' && Array.isArray(item.followups)
}

function toView(data: unknown): View {
  const response = (typeof data === 'object' && data !== null ? data : {}) as { status?: unknown; items?: unknown; carried_over?: unknown; quiz_date?: unknown }
  if (response.status === 'ready' && Array.isArray(response.items)) {
    const items = response.items.filter(isItem)
    // 문항이 왔는데 하나도 읽을 수 없으면 비어 있는 것이 아니라 잘못된 응답이다.
    return items.length === 0 && response.items.length > 0 ? BAD_RESPONSE : { kind: 'ready', items, carriedOver: response.carried_over === true, day: String(response.quiz_date) }
  }
  const final = FINAL_STATES.find((state) => state === response.status)
  return final ? { kind: final } : BAD_RESPONSE
}

// 계정이 바뀌면 문제, 목록, 쓰던 글을 모두 버리고 새로 만든다.
export default function QuizPage() {
  const session = useSession()
  const [enteredIn] = useState(session)
  return <QuizScreen key={session} session={session} ended={session !== enteredIn} />
}

// ended: 이 화면에 들어온 뒤 로그아웃했다. 역할 확인(E03)을 기다리지 않고 로그인 안내를 보인다.
function QuizScreen({ session, ended }: { session: number; ended: boolean }) {
  const auth = useAuth()
  const navigate = useNavigate()
  const [params] = useSearchParams()
  const onReviews = params.get('tab') === 'review'
  const openId = onReviews && params.has('item') ? Number(params.get('item')) : null
  const { handleLoginRequired, openLoginPrompt } = useLoginPrompt()
  const { handleMaintenance } = useMaintenance()
  // attempt: 사용자가 "다시 확인"·"다시 시도"를 누른 횟수, poll: generating이라 자동으로 다시 부른 횟수
  const [attempt, setAttempt] = useState(0)
  const [poll, setPoll] = useState(0)
  // version: 이 응답을 받은 때의 표시. 문항을 새로 그릴지 가른다. 다시 불러오다 점검을 만나 전에 받은 문항으로 돌아오면 그대로라 쓴 답이 남는다.
  const [result, setResult] = useState<{ key: number; view: View; version: string } | null>(null)
  const [slow, setSlow] = useState(-1)
  // 서버가 정한 대기 시간이 끝날 때까지 다시 시도 버튼을 막는다(null이면 막지 않는다).
  const [waitingUntil, setWaitingUntil] = useState<number | null>(null)
  const visitor = auth.status !== 'loading' && auth.role === 'visitor'
  const member = auth.status !== 'loading' && !visitor && !ended
  // 다시 볼 문제만 보러 왔으면 오늘의 퀴즈를 열지 않는다. 열면 새 문제를 만들기 때문이다.
  const [wantsToday, setWantsToday] = useState(!onReviews)
  if (!onReviews && !wantsToday) setWantsToday(true)
  const canRequest = member && wantsToday
  const account = String(session)
  const current = result?.key === attempt ? result.view : null
  const waiting = canRequest && current === null
  // 화면에 두는 문항. 다시 불러오는 동안에도 숨긴 채로 두어, 점검 응답이면 쓴 답까지 그대로 되돌린다(MEG-356).
  const quiz = member && result?.view.kind === 'ready' && result.view.items.length > 0 ? { ...result.view, version: result.version } : null
  // 지금 문항을 두고 있는지. 응답을 받는 쪽(아래 효과)이 문항을 되돌릴지 점검 안내를 열지 고를 때 본다.
  const hasQuiz = useRef(false)
  const carriedOver = useRef(false)
  useEffect(() => {
    hasQuiz.current = quiz !== null
    carriedOver.current = quiz?.carriedOver === true
  })
  // 다시 확인·다시 시도를 누르면 눌린 버튼이 사라지므로, 결과 영역을 포커스 자리로 잡아 둔다.
  const bodyRef = useRef<HTMLDivElement>(null)

  // 목록을 못 받은 까닭이 로그인이면 안내를 연다. 본문이 목록일 때만 점검 안내로 바꾼다.
  const [loginRequired, setLoginRequired] = useState(false)
  const reviews = useReviews(session, (error, hasItems) => {
    if (handleLoginRequired(error, { body: LOGIN_PROMPT_MESSAGES.quizBody })) {
      setLoginRequired(true)
      return true
    }
    return onReviews && !hasItems && !hasQuiz.current && handleMaintenance(error)
  })
  const { load: loadReviews } = reviews
  const makingLong = waiting && slow === attempt
  const needsReviews = member && (onReviews || makingLong || (current !== null && ['not_open', 'generating', 'failed', 'ai_limit_reached'].includes(current.kind)))
  useEffect(() => {
    if (needsReviews) loadReviews()
  }, [needsReviews, onReviews, loadReviews])
  const hasReviews = reviews.items !== null && reviews.items.length > 0

  // 방문자는 E11 요청 없이 공통 로그인 안내(퀴즈 문구)를 연다.
  useEffect(() => {
    if (visitor && !ended) openLoginPrompt({ body: LOGIN_PROMPT_MESSAGES.quizBody })
  }, [visitor, ended, openLoginPrompt])

  useEffect(() => {
    if (!canRequest) return
    // 화면을 떠나거나 다시 확인을 눌러 이 요청이 낡았으면 응답을 쓰지 않고 예약한 재조회도 멈춘다.
    let alive = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const slowTimer = setTimeout(() => setSlow(attempt), SLOW_MS)
    const show = (view: View) => setResult({ key: attempt, view, version: `${attempt}:${poll}` })
    requestQuizToday(account).then(
      (data: unknown) => {
        if (!alive || String(currentSession()) !== account) return
        clearTimeout(slowTimer)
        const response = data as { status?: unknown; retry_after_seconds?: unknown } | null
        if (response?.status === 'generating') {
          // 다른 상태로 바뀌기 전까지만 서버가 준 간격으로 다시 부른다. 요청은 응답을 받은 뒤에만 예약해 겹치지 않는다.
          timer = setTimeout(() => setPoll((value) => value + 1), pollDelayMs(response.retry_after_seconds))
          show({ kind: 'generating' })
          return
        }
        // 마친 어제 문제를 두고 다시 확인했는데 아직 8시 30분 전이면 그대로 둔다. 고르지 않은 문제로 돌아갈 수 있어야 한다.
        if (response?.status === 'not_open' && carriedOver.current) {
          setResult((previous) => (previous ? { ...previous, key: attempt } : previous))
          return
        }
        show(toView(data))
      },
      (error: unknown) => {
        if (!alive || String(currentSession()) !== account) return
        clearTimeout(slowTimer)
        // 문항이 보이던 화면에서 다시 부른 것이면 문항, 쓴 답, 실패 문구를 그대로 다시 보인다.
        if (isApiError(error, 'maintenance') && hasQuiz.current) {
          setResult((previous) => (previous ? { ...previous, key: attempt } : previous))
          return
        }
        // 만드는 중(generating)에 저절로 다시 부른 것이면 보던 화면을 바꾸지 않고 아래의 오류 안내를 쓴다.
        if (poll === 0 && handleMaintenance(error)) return
        // HTTP 401 + login_required만 공통 로그인 안내로 처리한다. 다른 오류는 아래의 오류별 안내다.
        if (handleLoginRequired(error, { body: LOGIN_PROMPT_MESSAGES.quizBody })) {
          show({ kind: 'login' })
          return
        }
        const until = quizRetryAvailableAt(account)
        setWaitingUntil(until)
        show({ kind: 'error', reason: classifyQuizError(error), until, seconds: until === null ? 0 : Math.ceil((until - Date.now()) / 1000) })
      },
    )
    return () => {
      alive = false
      clearTimeout(timer)
      clearTimeout(slowTimer)
    }
  }, [canRequest, attempt, poll, handleLoginRequired, handleMaintenance, account])

  useEffect(() => {
    if (waitingUntil === null) return
    // 일찍 풀려도 요청은 quizToday가 서버 기한까지 막는다.
    const timer = setTimeout(() => setWaitingUntil(null), Math.min(Math.max(0, waitingUntil - Date.now()), 2_147_483_647))
    return () => clearTimeout(timer)
  }, [waitingUntil])

  const recheck = () => {
    bodyRef.current?.focus({ preventScroll: true })
    setAttempt((value) => value + 1)
    // 사용자가 직접 다시 부른 것이라 자동 재조회 횟수를 처음부터 센다.
    setPoll(0)
  }

  // 오늘의 퀴즈에 있는 문제 하나를 바꾼다. change가 null이면 "다시 볼 문제"에서 뺀 것이다.
  const clearReviews = reviews.clear
  const patchToday = useCallback((id: number, change: ((item: QuizItem) => QuizItem) | null) => {
    setResult((previous) => {
      if (previous?.view.kind !== 'ready') return previous
      const items = previous.view.items.flatMap((item) => {
        if (item.id !== id) return [item]
        if (change) return [change(item)]
        // 서버도 아직 설명을 보지 않은 다시 보는 문제는 오늘 퀴즈에서 뺀다(E45)
        return item.kind === 'review' && !item.revealed ? [] : [{ ...item, rating: null, next_review_on: null }]
      })
      return { ...previous, view: { ...previous.view, items } }
    })
  }, [])

  // 오늘의 퀴즈에서 처리한 결과는 "다시 볼 문제"도 바꾼다. 보고 있으면 새로 받고, 아니면 다음에 열 때 받는다.
  const reviewsShown = useRef(onReviews)
  useEffect(() => { reviewsShown.current = onReviews })
  const patchRun = useCallback((id: number, change: (item: QuizItem) => QuizItem) => {
    patchToday(id, change)
    if (reviewsShown.current) loadReviews()
    else clearReviews()
  }, [patchToday, loadReviews, clearReviews])
  // 오늘의 퀴즈에서 보던 자리와 쓰던 글. 다시 불러와도 그 문제로 돌아오고 글이 남는다.
  const [drafts] = useState(createDrafts)
  const [place, setPlace] = useState<number | 'end' | null>(null)

  // 용어 설명. 노트에서 여는 것과 같은 설명이 이 화면 위에 열린다.
  const panelId = useId()
  const [term, setTerm] = useState<{ id: number; label: string; openId: number } | null>(null)
  const termButton = useRef<HTMLElement | null>(null)
  const openTerm: OpenTerm = ({ id, label }, from) => {
    termButton.current = from
    setTerm((previous) => ({ id, label, openId: (previous?.openId ?? 0) + 1 }))
  }
  const closeTerm = useCallback(() => setTerm(null), [])

  const loggedOut = visitor || ended || loginRequired || current?.kind === 'login'
  // 8시 30분 전에 어제 문제가 없으면 다시 볼 문제를 보인다
  const showReviews = onReviews || (current?.kind === 'not_open' && (hasReviews || reviews.failure !== null))
  // 8시 30분 전에 마지막 문제를 빼면 목록이 안내로 바뀌며 누른 버튼이 사라진다
  const reviewsWere = useRef(showReviews)
  useEffect(() => {
    if (reviewsWere.current && !showReviews && document.activeElement === document.body) bodyRef.current?.focus({ preventScroll: true })
    reviewsWere.current = showReviews
  }, [showReviews])
  // 어제 문제를 마쳤거나 남은 문제가 없으면 오늘 문제가 열렸는지 다시 확인할 수 있다
  const finished = quiz === null || (quiz.carriedOver && place === 'end' && quiz.items.every((item) => item.revealed))
  const toNotes = (primary = false) => <LinkButton variant={primary ? 'primary' : 'outline'} to={userPaths.noteList}>{MESSAGES.toNotes}</LinkButton>
  const toReviews = hasReviews ? <LinkButton to={quizReviewsPath()}>{MESSAGES.toReviews}</LinkButton> : null
  const none = <Notice title={MESSAGES.noneTitle} description={MESSAGES.noneDescription}>{toNotes()}</Notice>

  let body
  if (auth.status === 'loading' && !ended) {
    body = <StateMessage kind="loading" title={MESSAGES.loading} headingLevel={2} />
  } else if (loggedOut) {
    // 세션이 만료된 로그인 사용자가 안내를 닫아도 로그인으로 갈 길이 있게 한다(방문자는 헤더에 로그인 버튼이 있다).
    body = <StateMessage kind="empty" title={MESSAGES.loginTitle} headingLevel={2}
      action={<div className={styles.actions}>{visitor ? null : <LoginLink>로그인</LoginLink>}{toNotes()}</div>} />
  } else if (showReviews) {
    body = null // 아래 ReviewPanel이 그린다
  } else if (makingLong || current?.kind === 'generating') {
    body = <section className={quizStyles.state}>
      <div role="status">
        <h2>{MESSAGES.generating}</h2>
        <p>{hasReviews ? MESSAGES.generatingWithReviews : MESSAGES.generatingDescription}</p>
      </div>
      <div aria-hidden="true">
        <div className={quizStyles.skeleton} style={{ width: '85%' }} />
        <div className={quizStyles.skeleton} style={{ width: '60%' }} />
      </div>
      {toReviews ? <div className={quizStyles.row}>{toReviews}</div> : null}
    </section>
  } else if (current === null || (current.kind === 'not_open' && reviews.items === null && reviews.failure === null)) {
    body = <StateMessage kind="loading" title={MESSAGES.loading} headingLevel={2} />
  } else if (current.kind === 'ready') {
    body = quiz ? null : none
  } else if (current.kind === 'none') {
    body = none
  } else if (current.kind === 'not_open') {
    body = <Notice title={MESSAGES.notOpenTitle} description={MESSAGES.notOpenDescription}>{toNotes()}</Notice>
  } else if (current.kind === 'failed') {
    body = <Notice failed title={MESSAGES.failedTitle} description={hasReviews ? MESSAGES.failedWithReviews : MESSAGES.failedDescription}>{toReviews}{toNotes()}</Notice>
  } else if (current.kind === 'ai_limit_reached') {
    body = <Notice title={MESSAGES.limitTitle} description={MESSAGES.limitDescription}><Button onClick={recheck}>{MESSAGES.recheck}</Button>{toReviews}{toNotes()}</Notice>
  } else if (current.kind === 'error') {
    body = <StateMessage kind="error" headingLevel={2} title={MESSAGES.errors[current.reason]}
      description={waitingUntil !== null ? MESSAGES.waitBefore(current.seconds) : undefined}
      action={<Button aria-disabled={waitingUntil !== null} onClick={recheck}>{MESSAGES.retry}</Button>} />
  }

  return <div className={cx(styles.page, term !== null && !loggedOut && styles.panelOpen)}>
    <AppHeader title="CS 학습 노트" backTo={userPaths.noteList} backLabel="목록" wide stickyOnWide keepTitle actions={
      auth.status === 'loading' ? null : visitor ? <LoginLink>로그인</LoginLink> : <AccountMenu />
    } />
    <main className={styles.main} aria-busy={waiting && !showReviews}>
      <h1 className={quizStyles.srOnly}>{MESSAGES.title}</h1>
      {member && !loggedOut ? <nav className={styles.tabs} aria-label="퀴즈 종류">
        {/* 오늘 문제가 아직 없던 화면에서 다시 누르면 새로 확인한다(8시 30분이 지났을 수 있다) */}
        <Link className={styles.tab} to={userPaths.quiz} replace={!onReviews} aria-current={showReviews ? undefined : 'page'} onClick={() => {
          closeTerm()
          if (current !== null && (current.kind !== 'ready' || finished) && !(current.kind === 'error' && waitingUntil !== null)) recheck()
        }}>{MESSAGES.today}</Link>
        <Link className={styles.tab} to={quizReviewsPath()} replace={onReviews} aria-current={showReviews ? 'page' : undefined} onClick={closeTerm}>{MESSAGES.reviews}</Link>
      </nav> : null}
      <div ref={bodyRef} tabIndex={-1} className={styles.body}>
        {body}
        {showReviews && !loggedOut && member
          ? <ReviewPanel reviews={reviews} openId={openId} beforeOpen={current?.kind === 'not_open'} session={session} patchToday={patchToday} openTerm={openTerm}
            toList={() => { closeTerm(); navigate(quizReviewsPath(), { replace: true }) }} />
          : null}
        {quiz && !loggedOut ? <div key={quiz.version} hidden={current === null || showReviews}>
          <QuizRun items={quiz.items} carriedOver={quiz.carriedOver} session={session} patch={patchRun} reload={recheck} openTerm={openTerm} drafts={drafts} day={quiz.day}
            start={place} visible={current !== null && !showReviews} onPlace={setPlace} onMove={closeTerm} />
        </div> : null}
      </div>
    </main>
    {/* 다른 문제로 옮겨 가려진 버튼으로는 포커스를 돌려주지 않는다 */}
    <TermSheet open={term !== null && !loggedOut} onClose={closeTerm} openId={term?.openId ?? 0} termId={term?.id ?? null} label={term?.label ?? ''} panelId={panelId}
      onLoginRequired={(error) => handleLoginRequired(error)} returnFocus={() => termButton.current?.getClientRects().length ? termButton.current : null} />
  </div>
}

function Notice({ title, description, failed = false, children }: { title: string; description: string; failed?: boolean; children: ReactNode }) {
  return <section className={cx(quizStyles.state, failed && quizStyles.failed)} role={failed ? 'alert' : undefined}>
    <h2>{failed ? '오류: ' : ''}{title}</h2>
    <p>{description}</p>
    <div className={quizStyles.row}>{children}</div>
  </section>
}
