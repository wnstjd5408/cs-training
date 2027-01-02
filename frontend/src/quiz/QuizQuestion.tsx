import { useEffect, useId, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { isApiError } from '../api/client.ts'
import type { QuizItem, QuizRating, QuizTerm } from '../api/types.ts'
import { currentSession } from '../auth/sessionGeneration.ts'
import { AiBadge, Button, TextField } from '../components/index.ts'
import { ChevronIcon } from '../components/icons.tsx'
import { cx } from '../components/cx.ts'
import { useLoginPrompt } from '../loginPrompt/useLoginPrompt.ts'
import { ReportControl } from '../reports/ReportControl.tsx'
import type { Drafts } from './drafts.ts'
import { actionWait, failureReason, generateFollowup, needsReload, rateItem, revealItem, saveFollowupAnswer, submitAnswer } from './quizActions.ts'
import { monthDay, RATINGS, ratingLabel } from './rating.ts'
import styles from './quiz.module.css'

const ANSWER_LIMIT = 1000
// 글자 수는 한도에 가까울 때만 보인다
const COUNT_FROM = 900
const PLACEHOLDER = '떠오르는 만큼만 적어도 돼요'
const countChars = (text: string) => [...text].length
const fits = (text: string) => text.trim() !== '' && countChars(text) <= ANSWER_LIMIT
const limitText = (text: string) => countChars(text) >= COUNT_FROM ? `${countChars(text).toLocaleString('en-US')}/${ANSWER_LIMIT.toLocaleString('en-US')}자` : undefined
const INVALID = '답을 1~1,000자로 써 주세요.'

// 실패한 일. 안내는 그 일을 한 자리에 보인다.
type Action = 'reveal' | 'submit' | 'rate' | 'followup' | 'save'
type Failure = { action: Action; title: string; detail: string; reload: boolean }
const FAILURES: Record<Exclude<Action, 'rate'>, [title: string, detail: string]> = {
  reveal: ['설명을 불러오지 못했어요', '보던 문제는 그대로 있어요.'],
  submit: ['답을 저장하지 못했어요', '쓴 답은 그대로 있어요.'],
  followup: ['꼬리 질문을 받지 못했어요', '쓴 답은 그대로 있어요.'],
  save: ['꼬리 질문의 답을 저장하지 못했어요', '쓴 답은 그대로 있어요.'],
}

export type OpenTerm = (term: QuizTerm, from: HTMLElement) => void

type Props = {
  item: QuizItem
  session: number
  patch: (id: number, change: (item: QuizItem) => QuizItem) => void
  // 고르면 어디로 가는지(예: "다음 문제로 넘어가요")
  goLabel: string
  // 고른 결과를 저장한 뒤, 또는 이전·다음을 누른 뒤
  onNext: () => void
  onPrev?: () => void
  // 아래쪽 이동 버튼의 글자. 없으면 이동 버튼을 두지 않는다(목록에서 연 문제).
  nextLabel?: string
  reload: () => void
  reloadLabel: string
  openTerm: OpenTerm
  // 쓰던 글을 맡길 곳. 없으면 이 문제를 닫을 때 사라진다(목록에서 연 문제).
  drafts?: Drafts
  day?: string
}

// 문제 하나. 떠올리기 → 설명 → 스스로 고르기 → 꼬리 질문(승인된 시안 QR2·QR4).
// 쓰던 글과 실패 안내는 이 안에 둔다. 다른 문제로 가도 부모가 숨기기만 하므로 돌아오면 그대로다.
export function QuizQuestion({ item, session, patch, goLabel, onNext, onPrev, nextLabel, reload, reloadLabel, openTerm, drafts, day }: Props) {
  const ids = useId()
  const review = item.kind === 'review'
  const { handleLoginRequired } = useLoginPrompt()
  const root = useRef<HTMLDivElement>(null)
  const openSeq = item.followups.find((each) => !each.answered)?.seq ?? null
  const draftKey = `${day}:${item.id}`
  const [kept] = useState(() => drafts?.get(draftKey))
  const [writing, setWriting] = useState(kept?.writing ?? false)
  const [draft, setDraft] = useState(kept?.draft ?? '')
  const [invalid, setInvalid] = useState(false)
  const [reply, setReply] = useState(kept && kept.replySeq === openSeq ? kept.reply : '')
  const [replyInvalid, setReplyInvalid] = useState(false)
  // 방금 저장한 꼬리 질문의 답. 서버는 답했는지만 알려 주므로 다시 열면 보이지 않는다.
  const [saved, setSaved] = useState<Record<number, string>>({})
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<Failure | null>(null)
  const [waits, setWaits] = useState<Partial<Record<Action, number>>>({})
  const [noMore, setNoMore] = useState(false)
  const active = useRef(false)
  const lock = useRef(false)
  // 서버가 받지 않을 꼬리 답(다른 창에서 이미 답함, 문제가 없어짐). 다시 보내지 않고 보여 주기만 한다.
  const [rejected, setRejected] = useState<Record<number, string>>(kept?.rejected ?? {})
  const [notice, setNotice] = useState('')
  // 다음에 그릴 때 포커스를 줄 자리. 같은 자리로 다시 보낼 때도 그리게 센다.
  const focusNext = useRef<string | null>(null)
  const [, redraw] = useState(0)
  const focusOn = (place: string) => { focusNext.current = place; redraw((value) => value + 1) }

  useEffect(() => { drafts?.keep(draftKey, { writing, draft, replySeq: openSeq, reply, rejected }) }, [drafts, draftKey, writing, draft, openSeq, reply, rejected])
  useEffect(() => { active.current = true; return () => { active.current = false } }, [])
  useEffect(() => {
    if (focusNext.current === null) return
    const target = root.current?.querySelector<HTMLElement>(`[data-focus="${focusNext.current}"]`)
    const element = target?.hasAttribute('tabindex') ? target : target?.querySelector('textarea')
    if (!element) return
    focusNext.current = null
    element.focus()
  })
  useEffect(() => {
    if (failure) root.current?.querySelector('[data-failure]')?.scrollIntoView({ block: 'nearest' })
  }, [failure])
  useEffect(() => {
    const ends = Object.values(waits)
    if (ends.length === 0) return
    const timer = setTimeout(() => {
      setWaits((previous) => Object.fromEntries(Object.entries(previous).filter(([, until]) => until > Date.now())))
    }, Math.min(Math.max(0, Math.min(...ends) - Date.now()) + 1, 2_147_483_647))
    return () => clearTimeout(timer)
  }, [waits])

  // 계정이 바뀐 뒤에 온 응답은 쓰지 않는다. 화면만 떠났으면 성공한 결과는 부모의 상태에 옮기고 안내와 이동만 하지 않는다.
  const sameAccount = () => currentSession() === session
  const shown = () => active.current && sameAccount()

  // 요청 하나를 보낸다. 성공하면 true다. onError가 true를 돌려주면 실패로 안내하지 않는다.
  async function run<T>(action: Action, send: () => Promise<T>, apply: (data: T) => void, options: { title?: string; detail?: string; onError?: (cause: unknown) => boolean } = {}): Promise<boolean> {
    if (lock.current || !sameAccount()) return false
    lock.current = true
    setBusy(true)
    setFailure(null)
    setNotice('')
    try {
      const data = await send()
      if (!sameAccount()) return false
      apply(data)
      return true
    } catch (cause) {
      if (!shown()) return false
      handleLoginRequired(cause)
      if (options.onError?.(cause)) return false
      const [title, detail] = action === 'rate' ? [options.title ?? '', options.detail ?? ''] : FAILURES[action]
      setFailure({ action, title, detail: [failureReason(cause), detail].filter(Boolean).join(' '), reload: needsReload(cause) })
      const until = actionWait(session, item.id, action)
      if (until > 0) setWaits((previous) => ({ ...previous, [action]: until }))
      if (isApiError(cause, 'ai_limit_reached') || isApiError(cause, 'conflict', 'followup_limit_reached')) {
        // 누른 버튼이 사라지므로 안내로 포커스를 옮긴다
        setNoMore(true)
        focusOn('failure')
      }
      return false
    } finally {
      lock.current = false
      if (shown()) setBusy(false)
    }
  }

  const blocked = (action: Action) => busy || waits[action] !== undefined

  // 답 없이 설명 보기. 쓰던 글이 있으면 설명과 나란히 보여 준다(저장하지 않는다).
  const reveal = () => run('reveal', () => revealItem(session, item.id), (result) => {
    patch(item.id, (value) => ({ ...value, ...result, id: value.id, revealed: true, ...(typeof result.your_answer === 'string' && !value.answered
      // 저장됐지만 응답을 받지 못했거나 다른 창에서 답한 문제다. E42는 꼬리 질문을 받을 수 있는지 알려 주지 않는다.
      ? { answered: true, can_request_followup: value.kind === 'new' && value.followups.length === 0 } : {}) }))
    focusOn('explanation')
  })

  async function submit() {
    if (!fits(draft)) {
      setInvalid(true)
      focusOn('answer')
      return
    }
    let seen = false
    await run('submit', () => submitAnswer(session, item.id, draft), (result) => {
      patch(item.id, (value) => ({ ...value, ...result, id: value.id, revealed: true, answered: true }))
      focusOn('explanation')
    }, {
      // 다른 창에서 설명을 먼저 본 문제다. 쓴 답을 두고 설명을 보여 준다.
      onError: (cause) => { seen = isApiError(cause, 'conflict', 'already_revealed'); return seen },
    })
    if (seen) await reveal()
  }

  const followups = item.followups
  const open = followups.find((each) => !each.answered)

  const markAnswered = (seq: number, canRequest: boolean) => patch(item.id, (value) => ({
    ...value, can_request_followup: canRequest, followups: value.followups.map((each) => each.seq === seq ? { ...each, answered: true } : each),
  }))
  const save = (seq: number) => run('save', () => saveFollowupAnswer(session, item.id, seq, reply), (result) => {
    setSaved((value) => ({ ...value, [seq]: reply }))
    setReply('')
    setNotice('꼬리 질문의 답을 저장했어요.')
    markAnswered(seq, result.can_request_followup)
  }, {
    onError: (cause) => {
      const answered = isApiError(cause, 'conflict', 'already_answered')
      if (!answered && !isApiError(cause, 'not_found')) return false
      setRejected((value) => ({ ...value, [seq]: reply }))
      if (answered) {
        setReply('')
        markAnswered(seq, seq < 2)
        focusOn(`followup-${seq}`)
      }
      return false
    },
  })

  // 꼬리 질문에 쓰던 답이 있으면 먼저 저장한다. 저장하지 못하면 움직이지 않는다.
  async function saveReply(): Promise<boolean> {
    if (!open || reply.trim() === '' || rejected[open.seq] === reply) return true
    if (!fits(reply)) {
      setReplyInvalid(true)
      focusOn('reply')
      return false
    }
    return save(open.seq)
  }

  async function move(go: () => void) {
    if (await saveReply() && shown()) go()
  }

  async function choose(rating: QuizRating) {
    if (blocked('rate') || !(await saveReply())) return
    const done = await run('rate', () => rateItem(session, item.id, rating), (result) => {
      patch(item.id, (value) => ({ ...value, rating: result.rating, next_review_on: result.next_review_on }))
    }, {
      title: `'${ratingLabel(rating)}'를 저장하지 못했어요`, detail: '다시 골라 주세요. 보던 문제는 그대로 있어요.',
      onError: (cause) => {
        // 다시 나온 날이 바뀌어 설명을 새로 봐야 하는 문제다. 이 문제만 설명 전으로 되돌린다.
        if (!isApiError(cause, 'conflict', 'reveal_first')) return false
        patch(item.id, (value) => ({ ...value, revealed: false }))
        focusOn('failure')
        return false
      },
    })
    if (done && shown()) onNext()
  }

  function requestFollowup() {
    void run('followup', () => generateFollowup(session, item.id), (result) => {
      patch(item.id, (value) => ({ ...value, can_request_followup: false, followups: [...value.followups.filter((each) => each.seq !== result.seq), { seq: result.seq, question: result.question, answered: false }].sort((a, b) => a.seq - b.seq) }))
      focusOn(`followup-${result.seq}`)
    })
  }

  const failed = (action: Action) => failure?.action === action
    ? <div className={styles.error} role="alert" tabIndex={-1} data-failure data-focus="failure">
      <strong>오류: {failure.title}</strong>
      <br />{failure.detail}
    </div>
    : null
  const reloadButton = (action: Action) => failure?.action === action && failure.reload
    ? <Button aria-disabled={busy} onClick={reload}>{reloadLabel}</Button>
    : null
  const report = (label: string) => <div className={styles.report}><ReportControl label={label} target={{ type: 'quiz_item', id: item.id }} /></div>

  const canAsk = !review && item.answered && item.can_request_followup && followups.length < 2 && !noMore
  // 이번에 쓰고 저장하지 않은 답. 처음 낸 답과 같으면 한 번만 보인다.
  const unsaved = draft.trim() !== '' && (review || draft !== item.your_answer) ? draft : null
  const firstLabel = review ? `처음 쓴 답${item.answered_on ? ` · ${monthDay(item.answered_on)}` : ''}` : '내 답'

  // 설명을 열어도 쓰던 신고가 남게 앞(before), 버튼 줄(left와 신고), 뒤(after)의 자리를 그대로 둔다
  let before: ReactNode
  let left: ReactNode
  let after: ReactNode = null
  if (!item.revealed) {
    const retry = failure?.action
    before = <>
      {writing
        ? <div className={styles.field} data-focus="answer">
          <TextField multiline label={review ? '떠올린 답' : '내 답'} value={draft} placeholder={PLACEHOLDER} aria-disabled={busy}
            hint={review ? '이번에 쓴 답은 저장하지 않아요.' : limitText(draft)} error={invalid ? INVALID : undefined}
            onChange={(event) => { setDraft(event.target.value); setInvalid(false) }} />
        </div>
        : retry ? null : <p className={styles.hint}>머릿속으로 먼저 설명해 보세요.</p>}
      {failed('reveal')}{failed('submit')}{failed('rate')}
    </>
    left = <>
        {writing && !review
          ? <>
            <Button variant="primary" aria-disabled={blocked('submit')} onClick={() => { void submit() }}>{retry === 'submit' ? '다시 제출' : '제출하고 설명 보기'}</Button>
            <Button aria-disabled={blocked('reveal')} onClick={() => { void reveal() }}>{retry === 'submit' ? '저장하지 않고 설명 보기' : '안 쓰고 설명 보기'}</Button>
          </>
          : <>
            <Button variant="primary" aria-disabled={blocked('reveal')} onClick={() => { void reveal() }}>{retry === 'reveal' ? '다시 시도' : '설명 보기'}</Button>
            {writing ? null : <Button onClick={() => { setWriting(true); focusOn('answer') }}>적어 보기</Button>}
          </>}
        {reloadButton('reveal')}{reloadButton('submit')}
    </>
  } else {
    const first = item.your_answer ? <Mine label={firstLabel}>{item.your_answer}</Mine> : null
    const now = unsaved ? <Mine label="이번에 쓴 답 · 저장하지 않아요">{unsaved}</Mine> : null
    before = <>
      {first && now ? <div className={styles.two}>{first}{now}</div> : first ?? now}
      <div className={styles.ai} role="group" aria-label="AI 생성 설명">
        <h3 tabIndex={-1} data-focus="explanation">답의 핵심</h3>
        <p>{item.correct_answer}</p>
        <h3>이유</h3>
        <p>{item.explanation}</p>
        {item.usage_note ? <><h4>쓰이는 곳</h4><p>{item.usage_note}</p></> : null}
        {item.pitfall_note ? <><h4>헷갈리기 쉬운 점</h4><p>{item.pitfall_note}</p></> : null}
      </div>
    </>
    left = item.term?.has_entry
      ? <button type="button" className={styles.link} aria-haspopup="dialog" onClick={(event) => openTerm(item.term!, event.currentTarget)}>{item.term.label} 용어 설명 열기</button>
      : null
    after = <>
      <section className={styles.rate} aria-labelledby={`${ids}rate`}>
        <h3 id={`${ids}rate`} tabIndex={-1} data-focus="rate">스스로 설명할 수 있나요?</h3>
        <p className={styles.compare}>읽기 전에 떠올린 답과 비교해 보세요. 표현이 달라도 핵심 뜻이 같으면 괜찮아요.</p>
        <p className={styles.meta} id={`${ids}tip`}>
          {item.rating ? `고른 결과예요. 다시 고르면 바꾸고 ${goLabel}.` : `하나를 고르면 저장하고 ${goLabel}.`}
          {!item.rating && canAsk && followups.length === 0 ? ' 이어지는 질문은 아래에서 먼저 받아 볼 수 있어요.' : ''}
        </p>
        <div className={styles.options} role="group" aria-labelledby={`${ids}rate`} aria-describedby={`${ids}tip`}>
          {RATINGS.map(({ value, label, when }) => <button key={value} type="button" className={styles.option} aria-pressed={item.rating === value}
            aria-disabled={blocked('rate') || undefined} onClick={() => { void choose(value) }}>
            <b>{label}</b><span>{when}</span>
          </button>)}
        </div>
        {failed('rate')}
        {failure?.action === 'rate' && failure.reload ? <div className={styles.row}>{reloadButton('rate')}</div> : null}
      </section>
      {review || !item.answered ? null : <>
        {followups.map((each) => <section key={each.seq} className={styles.followup} aria-labelledby={`${ids}followup${each.seq}`}>
          <div className={styles.followupHead}><AiBadge /><span className={styles.meta}>꼬리 질문 {each.seq}/2</span></div>
          <h3 id={`${ids}followup${each.seq}`} tabIndex={-1} data-focus={`followup-${each.seq}`}>{each.question}</h3>
          {each.answered
            ? <>
              {saved[each.seq] === undefined ? <p className={styles.hint}>답을 저장했어요.</p> : <Mine label="내 답">{saved[each.seq]}</Mine>}
              {rejected[each.seq] === undefined ? null : <><Mine label="이번에 쓴 답 · 저장하지 않아요">{rejected[each.seq]}</Mine>{failed('save')}</>}
            </>
            : <>
              <p className={styles.hint}>채점하지 않아요.</p>
              <div className={styles.field} data-focus="reply">
                <TextField multiline label="꼬리 질문에 대한 답" value={reply} placeholder={PLACEHOLDER} aria-disabled={busy}
                  hint={['답 저장을 누르지 않아도 다음 문제로 넘어가면 저장돼요.', limitText(reply)].filter(Boolean).join(' ')} error={replyInvalid ? INVALID : undefined}
                  onChange={(event) => { setReply(event.target.value); setReplyInvalid(false) }} />
              </div>
              {failed('save')}
            </>}
          {each.seq === followups.length && each.answered ? failed('followup') : null}
          {each.seq === followups.length
            ? <div className={styles.row}>
              {each.answered
                ? <>
                  {canAsk ? <Button aria-disabled={blocked('followup')} onClick={requestFollowup}>{failure?.action === 'followup' ? '다시 시도' : '꼬리 질문 하나 더 받기'}</Button> : null}
                  {reloadButton('followup')}
                </>
                : <>
                  <Button variant="primary" aria-disabled={blocked('save')} onClick={() => {
                    if (!fits(reply)) { setReplyInvalid(true); focusOn('reply') }
                    else void save(each.seq).then((done) => { if (done) focusOn(`followup-${each.seq}`) })
                  }}>답 저장</Button>
                  {reloadButton('save')}
                </>}
              {report('꼬리 질문 오류 신고')}
            </div>
            : null}
          {each.answered && each.seq === followups.length
            ? <>
              <div className={styles.row}><Button className={styles.quiet} onClick={() => root.current?.querySelector<HTMLElement>('[data-focus="rate"]')?.focus()}>위로 가서 고르기</Button></div>
            </>
            : null}
        </section>)}
        {followups.length === 0 && (canAsk || failure?.action === 'followup')
          ? <section className={styles.followup} aria-label="꼬리 질문">
            {failure?.action === 'followup' ? failed('followup') : <p className={styles.hint}>더 생각해 보고 싶으면 이어지는 질문을 받아 보세요. 최대 2개예요.</p>}
            <div className={styles.row}>
              {canAsk ? <Button aria-disabled={blocked('followup')} onClick={requestFollowup}>{failure?.action === 'followup' ? '다시 시도' : '꼬리 질문 받기'}</Button> : null}
              {reloadButton('followup')}
            </div>
          </section>
          : null}
        {/* 다른 창에서 꼬리 질문을 만들고 있으면 여기서는 받을 수도 답할 수도 없다 */}
        {!item.can_request_followup && !open && followups.length < 2 && !noMore
          ? <section className={styles.followup} aria-label="꼬리 질문 진행 상태">
            <p className={styles.hint}>다른 창에서 꼬리 질문을 만들고 있을 수 있어요.</p>
            <div className={styles.row}><Button aria-disabled={busy} onClick={reload}>{reloadLabel}</Button></div>
          </section>
          : null}
      </>}
    </>
  }

  return <div ref={root}>
    <article className={styles.card} aria-labelledby={`${ids}question`}>
      <div className={styles.badges}>
        {review ? <span className={styles.again}>다시 보는 문제</span> : null}
        <AiBadge />
      </div>
      <h2 id={`${ids}question`} className={styles.question} tabIndex={-1} data-question>{item.question}</h2>
      {before}
      <div className={cx(styles.row, item.revealed && styles.termRow)}>{left}{report('문제 오류 신고')}</div>
      {after}
      <p role="status" className={styles.srOnly}>{busy ? '처리 중이에요.' : notice}</p>
    </article>
    {nextLabel
      ? <nav className={styles.move} aria-label="문제 이동">
        {onPrev ? <Button className={styles.quiet} aria-disabled={busy} onClick={() => { void move(onPrev) }}><ChevronIcon to="left" />이전 문제</Button> : <span />}
        <Button className={styles.quiet} aria-disabled={busy} onClick={() => { void move(onNext) }}>{nextLabel}<ChevronIcon to="right" /></Button>
      </nav>
      : null}
  </div>
}

function Mine({ label, children }: { label: string; children: string }) {
  return <div className={styles.mine}><h3>{label}</h3><p>{children}</p></div>
}
