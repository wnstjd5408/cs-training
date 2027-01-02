// '웹도 함께 찾기' 조작과 표시(MEG-390, 캔버스 F6-24): + 메뉴, 입력 칸의 '웹 ×', 진행 단계, 답변의 참고 자료.
// 사이트 아이콘은 모두 지구본이다. 보드의 로고는 상표 사용 조건이 확인되지 않았고, 실행 중에 외부에서 아이콘을 받으면
// 무엇을 읽는지가 그 사이트나 아이콘 서비스에 드러나므로 받지 않는다.
import { useEffect, useRef } from 'react'
import type { ReactNode } from 'react'
import { GlobeIcon } from '../components/icons.tsx'
import type { WebProgress } from './conversation.ts'
import { AGENT_MESSAGES as M } from './messages.ts'
import type { DocSource, WebSearchStatus, WebSource } from './types.ts'
import { webLimitOf } from './useWebSearch.ts'
import { looksEnglish, safeWebUrl, searchedOn } from './webSource.ts'
import styles from './WebSearchControls.module.css'

// + 메뉴(F6-24a·F6-24am). 열면 스위치로 포커스를 옮겨, 켜기 전에 외부 검색 안내(aria-describedby)를 함께 읽게 한다.
export function WebSearchMenu({ id, status, on, onToggle, onClose, claimEscape }: {
  id: string
  status: WebSearchStatus
  on: boolean
  onToggle: () => void
  // back: 포커스를 + 버튼으로 돌려줄지(Esc). 바깥을 눌러 닫을 때는 누른 곳에 둔다.
  onClose: (back: boolean) => void
  claimEscape: (handler: () => void) => () => void
}) {
  const menu = useRef<HTMLDivElement>(null)
  const latest = useRef(onClose)
  useEffect(() => {
    latest.current = onClose
  })
  useEffect(() => {
    menu.current?.querySelector('button')?.focus({ preventScroll: true })
    // + 버튼은 스스로 여닫으므로 바깥으로 보지 않는다(aria-controls로 찾는다).
    const outside = (target: EventTarget | null) =>
      target instanceof Element && !menu.current?.contains(target) && !target.closest(`[aria-controls="${CSS.escape(id)}"]`)
    const onLeave = (event: PointerEvent | FocusEvent) => { if (outside(event.target)) latest.current(false) }
    document.addEventListener('pointerdown', onLeave)
    document.addEventListener('focusin', onLeave)
    return () => {
      document.removeEventListener('pointerdown', onLeave)
      document.removeEventListener('focusin', onLeave)
    }
  }, [id])
  useEffect(() => claimEscape(() => latest.current(true)), [claimEscape])
  const limit = webLimitOf(status)
  const tipId = `${id}-tip`
  return <div ref={menu} id={id} role="group" aria-label={M.options} className={styles.menu}>
    <button type="button" role="switch" aria-checked={on} aria-describedby={tipId} aria-disabled={limit ? true : undefined}
      className={styles.switch} onClick={() => { if (!limit) onToggle() }}>
      <GlobeIcon size={20} />
      <span className={styles.switchName}>{M.webSwitch}</span>
      {limit
        ? <span className={styles.unavailable}>{M.webUnavailable}</span>
        : <span aria-hidden="true" className={styles.track}><span className={styles.knob} /></span>}
    </button>
    <p id={tipId} className={styles.tip}>{limit ? M.webTipLimit(limit, status.daily_limit) : M.webTip(status.remaining_today, status.daily_limit)}</p>
  </div>
}

// 켠 뒤 입력 칸에 남는 '웹 ×'(F6-24p). 누르면 꺼진다.
export function WebChip({ describedBy, onOff }: { describedBy: string; onOff: () => void }) {
  return <button type="button" className={styles.chipButton} aria-label={M.webChipOff} aria-describedby={describedBy} onClick={onOff}>
    <span className={styles.chip}>
      <GlobeIcon size={16} />{M.webChip}
      <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M6 6l12 12M18 6L6 18" /></svg>
    </span>
  </button>
}

// 진행 단계의 웹 줄(F6-24b·F6-24d). 결과는 한 번에 오므로 목록도 한 번에 그린다.
export function WebStepDetail({ web }: { web: WebProgress }) {
  if (web.status === 'searching') return M.webStepSearching
  if (web.status === 'failed') return M.webStepFailed
  if (web.status === 'done') return M.webStepDone(web.found?.length ?? null)
  return null
}

export function WebFoundList({ web }: { web: WebProgress }) {
  if (web.status !== 'done' || !web.found || web.found.length === 0) return null
  return <ul className={styles.found}>
    {web.found.map((item, index) => <li key={index} className={styles.foundItem}>
      <GlobeIcon size={20} />
      <span className={styles.foundTitle} lang={looksEnglish(item.title) ? 'en' : undefined}>{item.title}</span>
      <span className={styles.foundSite}>{item.site}</span>
    </li>)}
  </ul>
}

export function SearchingIcon() {
  return <span className={styles.searching}><GlobeIcon size={20} /></span>
}

// 문제가 생긴 웹 단계. 끝남(체크)도 진행 중(점)도 아니라 가로줄로 구분한다.
export function StoppedStepIcon() {
  return <svg aria-hidden="true" className={styles.stepIcon} width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><circle cx="12" cy="12" r="9" /><path d="M8 12h8" /></svg>
}

// 참고 자료(F6-24c): 우리 자료와 외부 문서를 이름으로 나눈다. 우리 자료는 출처 보기(E32)를 열고, 웹은 원문을 새 창으로 연다.
export function GroupedReferences({ docs, webs, found, targetId, onSource }: {
  docs: DocSource[]
  webs: WebSource[]
  // 웹에서 찾은 자료 수. 새로 읽은 대화에서는 모르므로(null) 개수를 적지 않는다.
  found: number | null
  targetId: (ref: number) => string
  onSource: (ref: number, button: HTMLElement) => void
}): ReactNode {
  const kinds = [...new Set(docs.map((item) => item.source_kind))]
  return <div className={styles.references}>
    {kinds.map((kind) => <div key={kind} className={styles.docs}>
      <div className={styles.group}>{M.docGroup(kind)}</div>
      {docs.filter((item) => item.source_kind === kind).map((item) => <button key={item.ref} type="button" className={styles.doc}
        onClick={(event) => onSource(item.ref, event.currentTarget)}>{M.docReference(item.ref, kind, item.title, item.section)}</button>)}
    </div>)}
    {webs.length > 0
      ? <>
          <div className={styles.group}>{M.webGroup(searchedOn(webs[0].retrieved_at), found, webs.length)}</div>
          <ul className={styles.webs}>
            {webs.map((item) => <WebReference key={item.ref} source={item} id={targetId(item.ref)} />)}
          </ul>
        </>
      : null}
  </div>
}

// 웹 출처 한 줄. 제목과 발췌는 외부 글이라 글자 그대로만 그린다. 30일이 지나면 발췌가 없어 제목과 링크만 남는다.
function WebReference({ source, id }: { source: WebSource; id: string }) {
  const url = safeWebUrl(source.url)
  const english = looksEnglish(source.title, source.excerpt)
  const lang = english ? 'en' : undefined
  const name = <>{M.webRef(source.ref)} <span lang={lang}>{source.title}</span></>
  return <li id={id} tabIndex={-1} className={styles.web}>
    <GlobeIcon size={20} />
    <div className={styles.webBody}>
      {url ? <a href={url} target="_blank" rel="noopener noreferrer" className={styles.webLink}>{name}</a> : <span className={styles.webName}>{name}</span>}
      <div className={styles.webMeta}>{M.webMeta(source.site, english, url !== null)}</div>
      {source.excerpt ? <div className={`${styles.webMeta} ${styles.excerpt}`}>{M.webExcerpt}<span lang={lang}>{source.excerpt}</span></div> : null}
    </div>
  </li>
}
