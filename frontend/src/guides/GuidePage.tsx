// 단계별 지도 가이드 한 편을 보여 주는 화면 본문 (MEG-287, PRD v0.5 AC-1~AC-6).
// 경로 등록·닫기·노트 연결·플래그는 MEG-288에서 붙인다. 이 컴포넌트는 가이드 파일 하나를 받아 그린다.
// 다른 가이드로 바꿀 때는 key={slug}로 새로 그린다(단계 위치가 이어지지 않게).
import { Component, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { useWideLayout } from '../components/useWideLayout.ts'
import { cx } from '../components/cx.ts'
import { CompareFigure } from './CompareFigure.tsx'
import { SequenceDiagram } from './SequenceDiagram.tsx'
import { StepMap } from './StepMap.tsx'
import { useReducedMotion } from './useReducedMotion.ts'
import { followCallout, guideViews, orderNote, sequenceLines, showsSequence, situationNumbered, viewName, type GuideView } from './model.ts'
import { Paragraphs, RichText } from './GuideText.tsx'
import type { GuideBlock, GuideFile, GuideStep } from './types.ts'
import styles from './Guide.module.css'

// 그림을 그리다 실패하면 그 자리를 비우지 않고 숨긴다(PRD AC-5). 글은 그대로 남는다.
class DrawingBoundary extends Component<{ onFail?: () => void; children: ReactNode }, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError() {
    return { failed: true }
  }
  componentDidCatch() {
    this.props.onFail?.()
  }
  render() {
    return this.state.failed ? null : this.props.children
  }
}

// 개발 미리보기와 시험(MEG-289)에서 지도 실패를 일부러 일으킬 때 쓴다.
function FailingDrawing(): ReactNode {
  throw new Error('지도 그리기 실패(시험용)')
}

const MAP_NOTE = '아이콘의 자리는 모든 단계에서 그대로예요. 진한 실선과 번호 상자는 지금 단계, 회색 얇은 실선과 번호는 다른 단계의 경로예요. 무엇이 오가는지는 상자에 적었어요.'
const MAP_NOTE_IDLE = '아이콘의 자리는 모든 단계에서 그대로예요. 이 단계에는 오가는 메시지가 없어요. 회색 얇은 실선과 번호는 다른 단계의 경로예요.'
const SEQ_NOTE = '위에서 아래로 시간 순서예요. 선 굵기가 뜻하는 것은 그림 아래에 적었고, 왼쪽 번호는 그 내용을 설명한 단계예요.'

export type GuidePageProps = {
  guide: GuideFile
  // 화면 위쪽 막대(닫기 등). MEG-288에서 경로에 붙일 때 넣는다.
  header?: ReactNode
  // 시험용: 지도 그리기를 일부러 실패시킨다.
  forceMapFailure?: boolean
}

export function GuidePage({ guide, header, forceMapFailure = false }: GuidePageProps) {
  const views = guideViews(guide)
  const [rawIndex, setIndex] = useState(0)
  const [replay, setReplay] = useState(0)
  // 지도 그리기에 실패한 칸(단계·배치별). 한 칸이 실패해도 다른 칸의 지도는 그린다.
  const [failed, setFailed] = useState<ReadonlySet<string>>(new Set())
  const wide = useWideLayout()
  const reducedMotion = useReducedMotion()
  const titleRef = useRef<HTMLHeadingElement>(null)
  const prevRef = useRef<HTMLButtonElement>(null)
  const nextRef = useRef<HTMLButtonElement>(null)
  const moved = useRef(false)
  const focusAfterMove = useRef<'prev' | 'next' | 'title' | null>(null)
  const stripRef = useRef<HTMLDivElement>(null)
  // 마지막 이동이 제목으로 포커스를 옮겼는지(그때는 위치 알림을 비운다).
  const [titleFocused, setTitleFocused] = useState(false)
  const titleId = useId()

  const index = Math.min(rawIndex, views.length - 1)
  const view: GuideView = views[index]
  const stepCount = guide.steps.length
  const last = index === views.length - 1
  const sequenceHere = showsSequence(guide, view)
  const seq = guide.sequence
  const step = view.kind === 'step' ? view.step : null
  const appendix = view.kind === 'appendix' ? seq?.appendix : undefined
  const callout = step ? followCallout(guide, step) : { route: appendix?.callout.route ?? '', message: appendix?.callout.msg ?? '', ordered: false }
  const order = step ? orderNote(step) : null
  const figure = step?.figure ? guide.figures[step.figure] : undefined
  const failKey = `${index}-${wide ? 'wide' : 'narrow'}`
  const showMap = !failed.has(failKey)
  const noMobileLayout = !guide.map.nodes_mobile
  const stageScrolls = !wide && (sequenceHere || noMobileLayout)
  // idle: 지금 단계에 그릴 화살표가 없다. moves: 공이 움직이는 메시지가 있다(local 확인은 공을 움직이지 않는다).
  const idle = step !== null && step.arrows.every((a) => a.from === a.to)
  const moves = step !== null && step.arrows.some((a) => !a.local && a.from !== a.to)
  const position = step ? `${step.kind} · ${view.index + 1} / ${stepCount}단계` : '부록'
  const heading = step ? step.title : (appendix?.title ?? '')

  // 단계를 넘긴 뒤(PRD AC-4, MEG-328 AC-9):
  //  - 이전·다음으로 넘기면 포커스는 그 버튼에 남는다. 막힌 버튼에 있던 포커스는 반대쪽 버튼으로 옮긴다.
  //  - 진행 바 칸이나 아래 「다음: …」 링크로 넘기면 새 단계 제목으로 포커스를 옮긴다(누른 링크는 사라진다).
  //  - 새 단계 제목이 화면 밖이면 제목으로 올린다(본문이 한 화면보다 길 수 있어서).
  //  - 좁은 화면에서는 진행 바를 가로로 밀어 지금 칸이 보이게 한다.
  useLayoutEffect(() => {
    if (focusAfterMove.current) {
      const target = focusAfterMove.current === 'prev' ? prevRef.current : focusAfterMove.current === 'next' ? nextRef.current : titleRef.current
      focusAfterMove.current = null
      target?.focus({ preventScroll: true })
    }
    const strip = stripRef.current
    const cell = strip?.querySelector<HTMLElement>('[aria-current="step"]')
    if (strip && cell && strip.scrollWidth > strip.clientWidth) {
      const s = strip.getBoundingClientRect()
      const c = cell.getBoundingClientRect()
      // 칸이 줄 밖(왼쪽이나 오른쪽)에 있으면 칸의 왼쪽이 줄 왼쪽에 오도록 민다.
      if (c.left < s.left || c.right > s.right) strip.scrollLeft = Math.max(0, strip.scrollLeft + (c.left - s.left) - 4)
    }
    if (!moved.current) return
    moved.current = false
    const t = titleRef.current
    if (!t) return
    const r = t.getBoundingClientRect()
    if (r.top < 0 || r.top > window.innerHeight - 40) t.scrollIntoView({ block: 'start', behavior: reducedMotion ? 'auto' : 'smooth' })
  }, [index, reducedMotion, wide])

  const go = (n: number, focusTitle = false) => {
    if (n < 0 || n >= views.length || n === index) return
    moved.current = true
    const active = document.activeElement
    setTitleFocused(focusTitle)
    if (focusTitle) focusAfterMove.current = 'title'
    else if (n === views.length - 1 && active === nextRef.current) focusAfterMove.current = 'prev'
    else if (n === 0 && active === prevRef.current) focusAfterMove.current = 'next'
    setIndex(n)
    setReplay(0)
  }
  const nextView = views[index + 1]

  // 덩어리 형식의 단계 글(MEG-328). 첫 body 덩어리 위에 「알아 둘 개념」 제목을 달고, 뒤의 body에는 숨김 제목을 단다.
  const renderBlocks = (s: GuideStep, blocks: GuideBlock[]) => {
    let bodySeen = false
    return blocks.map((b, i) => {
      const id = `${titleId}-b${i}`
      switch (b.kind) {
        case 'situation': {
          const numbered = situationNumbered(s, b.items)
          const items = b.items.map((t, j) => <li key={j}><RichText text={t} /></li>)
          return (
            <div key={i} className={styles.situation}>
              <h3 className={styles.situationTitle}>{b.scene ? `이번 상황 · ${b.scene}` : '이번 상황'}</h3>
              {/* 번호 없는 줄은 목록 모양을 없앤다. 그러면 Safari가 목록으로 읽지 않아 role을 적는다. */}
              {numbered ? (
                <ol className={styles.situationList}>{items}</ol>
              ) : (
                <ul role="list" className={cx(styles.situationList, styles.situationPlain)}>{items}</ul>
              )}
            </div>
          )
        }
        case 'lead':
          return <p key={i} className={styles.body}><RichText text={b.text} /></p>
        case 'body': {
          const first = !bodySeen
          bodySeen = true
          return (
            <div key={i}>
              {first ? <h3 className={cx(styles.subheading, styles.conceptTitle)}>알아 둘 개념</h3> : <h3 className={styles.visuallyHidden}>알아 둘 개념(이어서)</h3>}
              <Paragraphs paragraphs={b.paragraphs} />
            </div>
          )
        }
        case 'term':
          return (
            <aside key={i} className={styles.termAside} aria-labelledby={id}>
              <div className={styles.termEyebrow}>용어 설명</div>
              <h3 id={id} className={styles.termTitle}>{b.title}</h3>
              <p className={styles.termBody}><RichText text={b.body} /></p>
            </aside>
          )
        case 'check':
          return (
            <aside key={i} className={styles.checkBox} aria-labelledby={id}>
              <div className={styles.checkHead}>
                <span className={styles.checkTag}>직접 확인</span>
                <span className={styles.termEyebrow}>
                  <time dateTime={b.checked_on}>{b.checked_on}</time> 확인
                </span>
              </div>
              <h3 id={id} className={styles.termTitle}>{b.title}</h3>
              <p className={styles.termBody}><RichText text={b.body} /></p>
            </aside>
          )
        case 'figure':
          return figure ? (
            <DrawingBoundary key={`fig-${index}`}>
              <CompareFigure panels={figure} />
            </DrawingBoundary>
          ) : null
      }
    })
  }

  const mapLabel = step ? `${view.index + 1}단계 지도: ${callout.route}. ${callout.message}` : `${guide.title} 전체 흐름`

  const mapColumn = showMap && (
    <div
      className={styles.mapColumn}
      {...(wide ? { tabIndex: 0, role: 'region', 'aria-label': '지도 칸' } : {})}
    >
      <DrawingBoundary key={failKey} onFail={() => setFailed((s) => new Set(s).add(failKey))}>
        {forceMapFailure && <FailingDrawing />}
        <div
          className={cx(styles.stage, stageScrolls && styles.stageScroll)}
          {...(stageScrolls ? { tabIndex: 0, role: 'region', 'aria-label': '지도(가로로 밀어 볼 수 있어요)' } : {})}
        >
          {sequenceHere && seq ? (
            <SequenceDiagram sequence={seq} title={guide.title} />
          ) : step ? (
            <StepMap
              // 단계가 바뀌거나 다시 보기를 누르면 지도를 새로 그려 SMIL 움직임을 처음부터 재생한다.
              key={`${view.index}-${replay}`}
              guide={guide}
              step={step}
              stepIndex={view.index}
              narrow={!wide}
              reducedMotion={reducedMotion}
              label={mapLabel}
            />
          ) : null}
        </div>
        <p className={styles.stageNote}>{sequenceHere ? (seq?.note ?? SEQ_NOTE) : idle ? MAP_NOTE_IDLE : MAP_NOTE}</p>
      </DrawingBoundary>
      {/* 다시 보기 버튼은 그림과 따로 둔다. 그림을 새로 그려도 버튼의 포커스가 남는다. */}
      {!sequenceHere && !reducedMotion && moves && (
        <button type="button" className={styles.replay} onClick={() => setReplay((r) => r + 1)}>
          움직임 다시 보기
        </button>
      )}
    </div>
  )

  return (
    <div className={styles.page}>
      {header}
      <main className={cx(styles.wrap, showMap && styles.wrapWide)}>
        <h1 className={styles.title}>{guide.title}</h1>
        <p className={styles.scene}>
          {guide.scene} {guide.note}
        </p>
        {/* 진행 바(MEG-328): 단계 칩을 대신한다. 이전·다음은 바 옆에 둔다. 좁은 화면(1200px 미만)에서는
            위치 글자와 이전·다음을 위에, 가로로 넘기는 칸을 아래에 둔다(배치는 CSS가 바꾼다). */}
        <nav className={styles.progressNav} aria-label="단계">
          <span className={styles.progressPos}>
            {step ? `${view.index + 1} / ${stepCount}단계 · ${viewName(guide, view)}` : `부록 · ${viewName(guide, view)}`}
          </span>
          <div className={styles.progressStrip} ref={stripRef}>
            <ol className={styles.progress}>
              {views.map((v, n) => (
                <li key={n}>
                  <button
                    type="button"
                    className={cx(styles.progressCell, n < index && styles.progressDone)}
                    aria-current={n === index ? 'step' : undefined}
                    onClick={() => go(n, true)}
                  >
                    <span className={styles.progressNo}>
                      {v.kind === 'step' ? (
                        <>
                          {v.index + 1}
                          <span className={styles.visuallyHidden}>단계 </span>
                        </>
                      ) : (
                        '부록 '
                      )}
                    </span>
                    <span className={styles.progressName}>{viewName(guide, v)}</span>
                    {n < index && <span className={styles.visuallyHidden}> (지나옴)</span>}
                  </button>
                </li>
              ))}
            </ol>
          </div>
          <div className={styles.progressButtons}>
            <button ref={prevRef} type="button" className={styles.navButton} disabled={index === 0} onClick={() => go(index - 1)}>
              이전
            </button>
            <button
              ref={nextRef}
              type="button"
              className={cx(styles.navButton, styles.navNext)}
              disabled={last}
              aria-label={nextView ? `다음 단계: ${viewName(guide, nextView)}` : undefined}
              onClick={() => go(index + 1)}
            >
              다음
            </button>
          </div>
        </nav>
        <div className={cx(styles.split, showMap && styles.splitWithMap)}>
          {mapColumn}
          <div className={styles.textColumn}>
            <div className={styles.callout}>
              <span className={styles.calloutEyebrow}>
                {view.kind === 'appendix' ? '부록에서 모은 것' : '이 단계에서 오가는 것'}
              </span>
              <strong className={styles.calloutRoute}>{callout.route}</strong>
              <span className={styles.calloutMessage}>{callout.message}</span>
              {order && <span className={styles.calloutOrder}>{order}</span>}
            </div>
            {/* 단계를 넘길 때 위치와 제목만 알린다. 본문 전체를 다시 읽지 않게 한다. */}
            {/* 제목으로 포커스를 옮긴 이동(진행 바 칸·아래 「다음」)은 낭독기가 제목을 읽으므로 여기서 또 알리지 않는다. */}
            <p className={styles.visuallyHidden} aria-live="polite">
              {titleFocused ? '' : `${position}: ${heading}`}
            </p>
            <section className={styles.step} aria-labelledby={titleId}>
              <div className={styles.meta}>{position}</div>
              <h2 id={titleId} ref={titleRef} className={styles.stepTitle} tabIndex={-1}>
                {heading}
              </h2>
              {step?.blocks ? (
                renderBlocks(step, step.blocks)
              ) : (
                <>
                  {(step ? (step.body ?? []) : (appendix?.body ?? [])).map((t, i) => (
                    <p key={i} className={styles.body}>
                      {t}
                    </p>
                  ))}
                  {figure && (
                    <DrawingBoundary key={`fig-${index}`}>
                      <CompareFigure panels={figure} />
                    </DrawingBoundary>
                  )}
                </>
              )}
              {step?.aside && !step.blocks && (
                <aside className={styles.termAside} aria-label="용어 설명">
                  <div className={styles.termEyebrow}>용어 설명</div>
                  <strong className={styles.termTitle}>{step.aside.title}</strong>
                  <p className={styles.termBody}>{step.aside.body}</p>
                </aside>
              )}
              {sequenceHere && (
                <div className={styles.flow}>
                  <h3 className={styles.subheading}>전체 흐름 한눈에 보기</h3>
                  {/* 줄마다 「n단계」가 붙어 있어 목록 번호를 겹쳐 달지 않는다. */}
                  <ol className={styles.flowList}>
                    {sequenceLines(guide).map((line, i) => (
                      <li key={i}>{line}</li>
                    ))}
                  </ol>
                </div>
              )}
              {step && step.changed.length > 0 && (
                <>
                  <h3 className={styles.subheading}>무엇이 바뀌었나</h3>
                  <ul className={styles.changed}>
                    {step.changed.map((t, i) => (
                      <li key={i}>{t}</li>
                    ))}
                  </ul>
                </>
              )}
              {/* 긴 본문을 다 읽은 뒤 위로 올라가지 않고 넘기는 링크(MEG-312 rev3 결정 1). 마지막 칸에는 없다. */}
              {nextView && (
                <button type="button" className={styles.nextLink} onClick={() => go(index + 1, true)}>
                  다음: {viewName(guide, nextView)} <span aria-hidden="true">→</span>
                </button>
              )}
            </section>
            {last && <p className={styles.end}>{guide.end_text ?? '이 가이드는 여기까지예요.'}</p>}
          </div>
        </div>
      </main>
    </div>
  )
}
