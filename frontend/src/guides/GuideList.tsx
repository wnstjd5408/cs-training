// 노트 목록 맨 위의 「단계별 가이드」 영역 (MEG-318, PRD v0.6 AC-8·AC-10·AC-12, 캔버스 Version 160 GA-1~GA-7).
// 가이드는 노트에 붙이지 않고 목록 파일(content/index.json) 순서대로 여기서 연다. 과목 칩과 관계없이 늘 같은 자리에 있다.
//  - 누르면 가이드 화면과 파일을 먼저 받은 뒤 이동한다. 그동안 그 항목만 「여는 중…」이다.
//  - 불러오지 못하면 그 항목 자리에 오류와 다시 시도가 나온다. 두 번째 실패부터 다시 시도는 가이드 주소를 새로 불러온다(MEG-305와 같은 대체 경로).
//  - 여는 중에 다른 항목을 누르면 나중에 누른 항목을 연다. 먼저 누른 항목은 원래 모양으로 돌아간다(흐름 v0.1 E8).
//  - 5편부터 4편만 보이고 「가이드 N편 더 보기」로 같은 자리에서 펼친다. 가이드를 닫고 돌아오면 펼친 상태·보던 위치를 되살린다.
import { useEffect, useId, useLayoutEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react'
import { useLocation, useNavigate } from 'react-router'
import { Button } from '../components/index.ts'
import { guidePath } from '../routes/paths.ts'
import { listGuides, preloadGuide, type GuideEntryState } from './catalog.ts'
import styles from './GuideList.module.css'

const MESSAGES = {
  heading: '단계별 가이드',
  opening: '여는 중…',
  openingStatus: (title: string) => `${title} 여는 중…`,
  failed: '오류: 가이드를 불러오지 못했어요',
  retry: '다시 시도',
  more: (n: number) => `가이드 ${n}편 더 보기`,
}

// 접기 기준: 5편부터 4편만 보인다(2026-12-01 김준성 결정 ④).
const COLLAPSE_FROM = 5
const COLLAPSED_COUNT = 4

// 가이드로 떠나기 직전에 지금 목록 기록 칸의 state에 남기는 값. 닫기·뒤로 가기로 그 칸에 돌아오면 되살린다(PRD v0.6 AC-8).
// 기록 칸에 붙여 두므로 주소창·새로 고침·북마크로 새로 들어온 목록은 이 값이 없어 접힌 처음 상태로 시작한다.
type ReturnState = { scrollY: number; expanded: boolean; slug: string }
type ListLocationState = { guideReturn?: ReturnState } | null

function readReturn(state: unknown): ReturnState | null {
  const value = (state as ListLocationState)?.guideReturn
  if (!value || typeof value.scrollY !== 'number' || typeof value.slug !== 'string') return null
  return { scrollY: value.scrollY, expanded: value.expanded === true, slug: value.slug }
}

// react-router가 기록 칸마다 history.state에 남기는 key. 칸이 바뀌면 바로 바뀐다(같은 주소로 다시 와도 다른 칸이다).
const historyKey = (): string | undefined => (window.history.state as { key?: string } | null)?.key

const slugSelector = (slug: string, target: 'link' | 'retry') =>
  `[data-guide-slug="${CSS.escape(slug)}"][data-guide-target="${target}"]`

export type GuideListProps = {
  // 노트 목록이 다 그려졌는지(불러오기 성공·실패·빈 목록 모두 포함). 돌아왔을 때 이때 보던 위치로 되돌린다.
  contentReady: boolean
  // 제목 줄 오른쪽에 둘 조작(예: 사이드바를 접었을 때의 오늘의 퀴즈)
  headingAction?: ReactNode
}

export function GuideList({ contentReady, headingAction }: GuideListProps) {
  const guides = listGuides()
  const navigate = useNavigate()
  const location = useLocation()
  const headingId = useId()
  const listId = useId()
  // 처음 그릴 때 이 기록 칸에 남은 값을 읽는다(지우지 않는다. 앞으로·뒤로 가기로 다시 와도 같은 값을 쓴다).
  const [restore] = useState(() => readReturn(location.state))
  const [expanded, setExpanded] = useState(restore?.expanded ?? false)
  const [opening, setOpening] = useState<string | null>(null)
  const [failed, setFailed] = useState<string | null>(null)
  // 받는 동안 바뀔 수 있는 값(펼침, 과목을 바꾼 주소)은 떠나는 순간의 최신 값을 쓴다.
  const latest = useRef({ expanded, location })
  useLayoutEffect(() => {
    latest.current = { expanded, location }
  }, [expanded, location])
  // 가장 나중에 누른 항목만 이동한다(E8). 누를 때마다 번호를 올리고, 받은 뒤 번호가 같을 때만 움직인다.
  const ticket = useRef(0)
  const failures = useRef(new Map<string, number>())
  const listRef = useRef<HTMLUListElement>(null)
  // 상태가 바뀐 뒤 포커스를 옮길 곳(실패하면 다시 시도, 다시 시도하면 그 항목, 펼치면 5번째 가이드).
  const focusNext = useRef<{ slug: string; target: 'link' | 'retry' } | null>(null)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  useEffect(() => {
    const next = focusNext.current
    if (!next) return
    focusNext.current = null
    listRef.current?.querySelector<HTMLElement>(slugSelector(next.slug, next.target))?.focus()
  }, [failed, expanded])

  // 돌아왔을 때: 노트 목록이 다 그려지면 보던 위치로 되돌리고, 열었던 가이드에 포커스를 돌려준다(PRD AC-4). 화면은 움직이지 않는다.
  const restored = useRef(false)
  useLayoutEffect(() => {
    if (!restore || restored.current || !contentReady) return
    restored.current = true
    window.scrollTo({ top: restore.scrollY })
    listRef.current?.querySelector<HTMLElement>(slugSelector(restore.slug, 'link'))?.focus({ preventScroll: true })
  }, [restore, contentReady])

  if (guides.length === 0) return null

  const collapsed = guides.length >= COLLAPSE_FROM && !expanded
  const shown = collapsed ? guides.slice(0, COLLAPSED_COUNT) : guides
  const openingTitle = guides.find((guide) => guide.slug === opening)?.title

  const open = (slug: string) => {
    // 같은 탭에서 두 번 실패하면 가이드 주소를 새로 불러온다. 가이드 화면이 자기 오류 안내와 다시 시도를 맡는다.
    if ((failures.current.get(slug) ?? 0) >= 2) return window.location.assign(guidePath(slug))
    const mine = ++ticket.current
    // 누른 순간의 기록 칸. 받는 사이 과목을 바꾸는 등 다른 기록 칸으로 옮겨 가면 이동하지 않는다(흐름 v0.1 E7).
    // React 상태는 전환(startTransition)으로 늦게 반영될 수 있어, 바로 바뀌는 브라우저 기록 칸의 key로 비교한다.
    const startedKey = historyKey()
    // 다시 시도에서 왔으면 버튼이 사라지므로 포커스를 그 항목으로 옮긴다.
    if (failed === slug) focusNext.current = { slug, target: 'link' }
    setOpening(slug)
    setFailed(null)
    preloadGuide(slug).then(
      () => {
        if (!mounted.current || ticket.current !== mine) return
        if (historyKey() !== startedKey) return setOpening(null)
        // 기록 칸이 같으므로 주소도 누른 순간과 같다.
        const here = latest.current.location
        const guideReturn: ReturnState = { scrollY: window.scrollY, expanded: latest.current.expanded, slug }
        // 지금 목록 기록 칸에 돌아올 때 쓸 값을 남기고(기록을 늘리지 않는다) 가이드로 간다.
        navigate({ pathname: here.pathname, search: here.search, hash: here.hash },
          { replace: true, state: { ...(here.state as object | null), guideReturn } })
        navigate(guidePath(slug), { state: { from: 'list' } satisfies GuideEntryState })
      },
      () => {
        if (!mounted.current || ticket.current !== mine) return
        // 받는 사이 다른 기록 칸으로 옮겨 갔으면 사용자가 하던 조작을 끊지 않도록 조용히 원래 모양으로 돌린다(E7).
        if (historyKey() !== startedKey) return setOpening(null)
        failures.current.set(slug, (failures.current.get(slug) ?? 0) + 1)
        focusNext.current = { slug, target: 'retry' }
        setOpening(null)
        setFailed(slug)
      },
    )
  }

  const onClick = (event: MouseEvent<HTMLAnchorElement>, slug: string) => {
    // 새 탭·새 창으로 여는 조작은 브라우저에 맡긴다. 새 탭은 주소로 바로 들어온 경우와 같다.
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
    event.preventDefault()
    if (opening === slug) return
    open(slug)
  }

  const expand = () => {
    const fifth = guides[COLLAPSED_COUNT]
    if (fifth) focusNext.current = { slug: fifth.slug, target: 'link' }
    setExpanded(true)
  }

  return (
    <section className={styles.area} aria-labelledby={headingId}>
      <div className={styles.headingRow}>
        <h2 id={headingId} className={styles.heading}>{MESSAGES.heading}</h2>
        {headingAction}
      </div>
      <ul ref={listRef} id={listId} className={styles.list}>
        {shown.map((guide) => (
          <li key={guide.slug} className={styles.item}>
            {failed === guide.slug ? (
              <div className={styles.failed} role="alert">
                <div className={styles.failedText}>
                  <div className={styles.errorTitle}>{guide.title}</div>
                  <div className={styles.errorBody}>{MESSAGES.failed}</div>
                </div>
                <Button variant="primary" onClick={() => open(guide.slug)} data-guide-slug={guide.slug} data-guide-target="retry"
                  aria-label={`${guide.title} ${MESSAGES.retry}`}>
                  {MESSAGES.retry}
                </Button>
              </div>
            ) : (
              <a className={styles.link} href={guidePath(guide.slug)} onClick={(event) => onClick(event, guide.slug)}
                aria-disabled={opening === guide.slug || undefined} data-guide-slug={guide.slug} data-guide-target="link">
                <span className={styles.title}>{guide.title}</span>
                {opening === guide.slug
                  ? <span className={styles.opening}>{MESSAGES.opening}</span>
                  : <ChevronIcon />}
              </a>
            )}
          </li>
        ))}
      </ul>
      {collapsed ? (
        <button type="button" className={styles.more} onClick={expand} aria-expanded={false} aria-controls={listId}>
          {MESSAGES.more(guides.length - COLLAPSED_COUNT)}
        </button>
      ) : null}
      {/* 여는 중을 화면 낭독기에 알린다. 실패는 그 항목의 role="alert"가 알린다(GA-4m). */}
      <span className={styles.visuallyHidden} role="status">
        {openingTitle ? MESSAGES.openingStatus(openingTitle) : ''}
      </span>
    </section>
  )
}

function ChevronIcon() {
  return (
    <svg className={styles.chevron} width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M9 6l6 6-6 6" />
    </svg>
  )
}
