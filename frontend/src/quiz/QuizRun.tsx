import { useEffect, useRef, useState } from 'react'
import type { MouseEvent } from 'react'
import type { QuizItem } from '../api/types.ts'
import { Button, LinkButton } from '../components/index.ts'
import { ChevronIcon } from '../components/icons.tsx'
import { cx } from '../components/cx.ts'
import { quizReviewsPath, userPaths } from '../routes/paths.ts'
import { QuizQuestion } from './QuizQuestion.tsx'
import type { OpenTerm } from './QuizQuestion.tsx'
import { reviewLine } from './rating.ts'
import styles from './quiz.module.css'

type Props = {
  items: QuizItem[]
  // 8시 30분 전이라 어제 문제를 이어서 푸는 중인가
  carriedOver: boolean
  session: number
  patch: (id: number, change: (item: QuizItem) => QuizItem) => void
  reload: () => void
  openTerm: OpenTerm
  // 처음 보일 문제. 다시 불러왔을 때 보던 자리로 돌아온다.
  start: number | 'end' | null
  // "다시 볼 문제"를 보는 동안에는 숨어 있다
  visible: boolean
  // 지금 보이는 자리
  onPlace: (place: number | 'end') => void
  // 다른 문제로 옮겼을 때(열려 있던 용어 설명을 닫는다)
  onMove: () => void
}

// 오늘의 퀴즈. 설명을 보지 않은 첫 문제부터 한 문제씩 보인다.
// 문제는 모두 그려 두고 지금 것만 보인다. 그래서 이전 문제로 돌아와도 쓰던 글이 남는다.
export function QuizRun({ items, carriedOver, session, patch, reload, openTerm, start, visible, onPlace, onMove }: Props) {
  const firstUnseen = items.find((item) => !item.revealed)
  const exists = (id: number | 'end' | null) => items.some((item) => item.id === id)
  const [current, setAt] = useState<number | 'end'>(start !== null && start !== 'end' && exists(start) ? start : firstUnseen?.id ?? 'end')
  // 보던 문제를 "다시 볼 문제"에서 뺐으면 남은 첫 문제로 옮긴다
  if (current !== 'end' && !exists(current)) setAt(firstUnseen?.id ?? 'end')
  const index = items.findIndex((item) => item.id === current)
  const root = useRef<HTMLDivElement>(null)
  const moved = useRef(false)

  const go = (to: number | 'end') => {
    moved.current = true
    setAt(to)
  }
  useEffect(() => { onPlace(current) }, [current, onPlace])
  // 숨어 있는 동안 옮겨졌으면(늦은 저장 응답) 다시 보일 때 맨 위와 제목으로 간다
  useEffect(() => {
    if (!moved.current || !visible) return
    moved.current = false
    onMove()
    window.scrollTo(0, 0)
    root.current?.querySelector<HTMLElement>('[data-current] [data-question]')?.focus({ preventScroll: true })
  }, [current, visible, onMove])

  // 빠르게 두 번 누르면 두 번째 클릭이 새로 나온 문제의 같은 자리에 있는 버튼에 닿아 문제를 건너뛴다. 두 번째 클릭은 버리고 한 번으로 센다.
  const ignoreRepeat = (event: MouseEvent) => {
    if (event.detail < 2 || !(event.target as Element).closest('button, a')) return
    event.preventDefault()
    event.stopPropagation()
  }

  return <div ref={root} onClickCapture={ignoreRepeat}>
    {current === 'end' ? null : <>
      {carriedOver ? <p className={styles.sub}>어제 끝내지 않은 문제예요. 오늘 문제는 아침 8시 30분부터 볼 수 있어요.</p> : null}
      <p className={styles.progress}>{items.length}문제 중 {index + 1}번째</p>
      <div className={styles.bar} aria-hidden="true">
        {items.map((item, n) => <span key={item.id} className={cx(n < items.filter((each) => each.revealed).length && styles.seen)} />)}
      </div>
    </>}
    {items.map((item, n) => {
      const last = n === items.length - 1
      return <div key={item.id} hidden={item.id !== current} data-current={item.id === current || undefined}>
        <QuizQuestion item={item} session={session} patch={patch} openTerm={openTerm}
          goLabel={last ? '퀴즈를 마쳐요' : '다음 문제로 넘어가요'} nextLabel={last ? '마치기' : '다음 문제'}
          onNext={() => go(last ? 'end' : items[n + 1].id)} onPrev={n === 0 ? undefined : () => go(items[n - 1].id)}
          reload={reload} reloadLabel="퀴즈 다시 불러오기" />
      </div>
    })}
    {current === 'end' ? <div data-current><End items={items} carriedOver={carriedOver} go={go} /></div> : null}
  </div>
}

// 마무리. 점수 대신 다시 볼 용어와 날짜를 보인다.
function End({ items, carriedOver, go }: { items: QuizItem[]; carriedOver: boolean; go: (to: number) => void }) {
  const unseen = items.filter((item) => !item.revealed)
  const toNotes = (primary = true) => <LinkButton variant={primary ? 'primary' : 'outline'} to={userPaths.noteList}>노트 보러 가기</LinkButton>
  if (unseen.length > 0) {
    return <div className={styles.card}>
      <h2 className={styles.question} tabIndex={-1} data-question>아직 설명을 보지 않은 문제가 {unseen.length}개 있어요</h2>
      <p className={styles.hint}>지금 보지 않아도 돼요. 나중에 &apos;오늘의 퀴즈&apos;에서 이어서 볼 수 있어요.</p>
      <div className={styles.row}><Button variant="primary" onClick={() => go(unseen[0].id)}>이어서 보기</Button>{toNotes(false)}</div>
    </div>
  }
  const again = items.filter((item) => item.next_review_on !== null).sort((a, b) => a.next_review_on!.localeCompare(b.next_review_on!))
  const note = carriedOver ? '오늘 문제는 아침 8시 30분부터 볼 수 있어요.' : again.length > 0 ? `다시 볼 용어 ${again.length}개는 아래 날짜부터 다시 나와요.` : null
  const last = items.at(-1)
  return <>
    <div className={styles.card}>
      <h2 className={styles.question} tabIndex={-1} data-question>{carriedOver ? '어제 문제를 마쳤어요' : '오늘 퀴즈를 마쳤어요'}</h2>
      {note ? <p className={cx(styles.hint, styles.endNote)}>{note}</p> : null}
      {again.length > 0 ? <ul className={cx(styles.list, styles.endList)}>
        {again.map((item) => <li key={item.id}>
          <p className={styles.name}>{item.term?.label ?? item.question}</p>
          <p className={styles.meta}>{reviewLine(item.rating, item.next_review_on!)}</p>
        </li>)}
      </ul> : null}
      <div className={styles.row}>{toNotes()}{again.length > 0 ? <LinkButton to={quizReviewsPath()}>다시 볼 문제 보기</LinkButton> : null}</div>
    </div>
    {/* 고르지 않고 마쳤거나 바꾸고 싶으면 돌아갈 수 있다. 모두 설명할 수 있다고 골랐으면 시안처럼 두지 않는다. */}
    {last && (again.length > 0 || items.some((item) => item.rating === null))
      ? <nav className={styles.move} aria-label="문제 이동"><Button className={styles.quiet} onClick={() => go(last.id)}><ChevronIcon to="left" />이전 문제</Button></nav>
      : null}
  </>
}
