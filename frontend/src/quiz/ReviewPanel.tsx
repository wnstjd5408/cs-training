import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router'
import type { QuizItem, QuizReview } from '../api/types.ts'
import { currentSession } from '../auth/sessionGeneration.ts'
import { Button, LinkButton, StateMessage } from '../components/index.ts'
import { ChevronIcon } from '../components/icons.tsx'
import { useLoginPrompt } from '../loginPrompt/useLoginPrompt.ts'
import { quizReviewsPath } from '../routes/paths.ts'
import { ignoreRepeat } from './ignoreRepeat.ts'
import { failureReason, removeReview } from './quizActions.ts'
import { QuizQuestion } from './QuizQuestion.tsx'
import type { OpenTerm } from './QuizQuestion.tsx'
import { reviewLine } from './rating.ts'
import type { Reviews } from './useReviews.ts'
import styles from './quiz.module.css'

type Props = {
  reviews: Reviews
  // 목록에서 연 문제의 id. 없으면 목록을 보인다.
  openId: number | null
  // 8시 30분 전이라 오늘 문제가 아직 없음을 함께 알릴지
  beforeOpen: boolean
  session: number
  // 오늘의 퀴즈에도 있는 문제면 그쪽도 맞춘다. null이면 목록에서 뺀 것이다.
  patchToday: (id: number, change: ((item: QuizItem) => QuizItem) | null) => void
  openTerm: OpenTerm
  // 목록으로 돌아간다
  toList: () => void
}

// "다시 볼 문제" 목록(QR4-3)과 거기서 연 문제(QR4-2)
export function ReviewPanel({ reviews, openId, beforeOpen, session, patchToday, openTerm, toList }: Props) {
  const { items, failure, load } = reviews
  const root = useRef<HTMLDivElement>(null)
  const opened = openId === null ? undefined : items?.find((item) => item.id === openId)
  const shown = opened?.id ?? null
  const previous = useRef(shown)
  useEffect(() => {
    if (previous.current === shown) return
    previous.current = shown
    window.scrollTo(0, 0)
    root.current?.querySelector<HTMLElement>('[data-question]')?.focus({ preventScroll: true })
    // 설명만 보고 돌아왔으면 "고르지 않고 넘겼어요"로 바뀌었을 수 있다
    if (shown === null) load()
  }, [shown, load])

  // 뺀 줄의 버튼이 사라지므로 포커스를 목록 제목으로 옮긴다. 응답을 기다리다 다른 곳으로 갔으면 그 자리에 둔다.
  const removed = useRef(false)
  useEffect(() => {
    if (!removed.current) return
    removed.current = false
    if (previous.current !== null || document.activeElement !== document.body) return
    root.current?.querySelector<HTMLElement>('[data-question]')?.focus()
  }, [items])

  const retry = () => {
    root.current?.focus({ preventScroll: true }) // 누른 버튼이 사라진다
    reviews.retry()
  }
  const failed = failure
    ? <StateMessage kind="error" headingLevel={2} title={failure === 'rate_limited' ? '요청이 많아요. 잠시 뒤에 다시 시도해 주세요.' : '다시 볼 문제를 불러오지 못했어요'} action={<Button onClick={retry}>다시 시도</Button>} />
    : null
  const today = beforeOpen ? <p className={styles.sub}>오늘 문제는 아침 8시 30분부터 볼 수 있어요.</p> : null
  let body
  if (items === null) {
    body = failed
      ? <>{today}{failed}</>
      : <StateMessage kind="loading" headingLevel={2} title="다시 볼 문제를 불러오는 중이에요" />
  } else if (opened) {
    body = <>
      <Link className={styles.link} to={quizReviewsPath()}><ChevronIcon to="left" />다시 볼 문제 목록</Link>
      <div className={styles.openedCard}>
        <OpenedReview key={opened.id} review={opened} session={session} openTerm={openTerm} toList={toList}
          patch={(id, change) => {
            patchToday(id, change)
            // 고른 결과와 날짜를 목록에도 바로 옮긴다. "설명할 수 있어요"면 목록에서 빠진다.
            reviews.change((list) => list.flatMap((each) => {
              if (each.id !== id) return [each]
              const next = change(toItem(each))
              // 설명을 본 것만으로는 바뀌지 않는다
              if (next.revealed || next.rating === null) return [each]
              return next.next_review_on === null ? [] : [{ ...each, rating: next.rating, skipped: false, next_review_on: next.next_review_on }]
            }))
          }} />
      </div>
    </>
  } else {
    // 새로 받지 못했으면 전에 받은 목록임을 알 수 있게 위에 알린다
    body = <>{today}{failed}<ReviewList items={items} beforeOpen={beforeOpen} session={session} onRemoved={(id) => {
      removed.current = true
      reviews.change((list) => list.filter((each) => each.id !== id))
      patchToday(id, null)
    }} /></>
  }
  return <div ref={root} tabIndex={-1} className={styles.panel} onClickCapture={ignoreRepeat}>{body}</div>
}

// 목록에서 연 문제는 항상 다시 떠올려 보는 것이라 설명과 전에 고른 결과를 감춘 채 시작한다
const toItem = (review: QuizReview): QuizItem => ({
  id: review.id, kind: 'review', question: review.question, term: review.term, revealed: false, answered: false, rating: null, next_review_on: null,
  followups: [], can_request_followup: false,
})

function OpenedReview({ review, session, patch, openTerm, toList }: { review: QuizReview; session: number; patch: (id: number, change: (item: QuizItem) => QuizItem) => void; openTerm: OpenTerm; toList: () => void }) {
  const [item, setItem] = useState(() => toItem(review))
  return <QuizQuestion item={{ ...item, rating: null }} session={session} openTerm={openTerm} goLabel="목록으로 돌아가요" onNext={toList}
    reload={toList} reloadLabel="목록으로 돌아가기"
    patch={(id, change) => { setItem(change); patch(id, change) }} />
}

function ReviewList({ items, beforeOpen, session, onRemoved }: { items: QuizReview[]; beforeOpen: boolean; session: number; onRemoved: (id: number) => void }) {
  const { handleLoginRequired } = useLoginPrompt()
  const active = useRef(false)
  const [busy, setBusy] = useState<number | null>(null)
  const [failed, setFailed] = useState<{ id: number; reason: string | null } | null>(null)
  useEffect(() => { active.current = true; return () => { active.current = false } }, [])

  async function remove(id: number) {
    if (busy !== null) return
    setBusy(id)
    setFailed(null)
    const valid = () => active.current && currentSession() === session
    try {
      await removeReview(session, id)
      // 그사이 탭을 옮겼어도 목록과 오늘의 퀴즈는 맞춘다
      if (currentSession() === session) onRemoved(id)
    } catch (error) {
      if (!valid()) return
      handleLoginRequired(error)
      setFailed({ id, reason: failureReason(error) })
    } finally {
      if (valid()) setBusy(null)
    }
  }

  if (items.length === 0) {
    return <div className={styles.state}>
      <h2 tabIndex={-1} data-question>다시 볼 문제가 없어요</h2>
      <p>설명을 본 뒤 &apos;헷갈려요&apos;나 &apos;다시 볼래요&apos;를 고르면 여기에 모여요.</p>
    </div>
  }
  return <>
    <p className={styles.progress} tabIndex={-1} data-question>다시 볼 문제 {items.length}개</p>
    {beforeOpen ? null : <p className={styles.sub}>다시 나올 날이 빠른 순서예요. 기다리지 않고 지금 볼 수도 있어요.</p>}
    <ul className={styles.list}>
      {items.map((item) => {
        const failure = failed?.id === item.id ? failed : null
        return <li key={item.id}>
          <h2>{item.question}</h2>
          <p className={styles.meta}>{reviewLine(item.skipped ? null : item.rating, item.next_review_on)}</p>
          {failure ? <div className={styles.error} role="alert"><strong>오류: 목록에서 빼지 못했어요</strong>{failure.reason ? <><br />{failure.reason}</> : null}</div> : null}
          <div className={styles.row}>
            <LinkButton to={quizReviewsPath(item.id)} aria-label={`${item.question} 지금 보기`}>지금 보기</LinkButton>
            <Button className={styles.quiet} aria-label={`${item.question} ${failure ? '다시 빼기' : '목록에서 빼기'}`} aria-disabled={busy !== null} onClick={() => { void remove(item.id) }}>{failure ? '다시 빼기' : '목록에서 빼기'}</Button>
          </div>
        </li>
      })}
    </ul>
  </>
}
