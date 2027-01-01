import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import type { KeyboardEvent, MouseEvent, RefObject } from 'react'
import { Link } from 'react-router'
import { Button } from '../components/index.ts'
import { cx } from '../components/cx.ts'
import { useSession } from '../auth/useSession.ts'
import { RECENT_MESSAGES as M } from '../recentNotes/messages.ts'
import { attachRecentList, carryRecentList, dropCarriedList, isCarriedTo, loadRecentNotes, removeRecentNote, useRecentNotes } from '../recentNotes/recentNotes.ts'
import type { RecentList, RecentNote } from '../recentNotes/recentNotes.ts'
import { noteReadPath } from '../routes/paths.ts'
import { SidebarIcon } from './SidebarIcon.tsx'
import styles from './NoteListSidebar.module.css'

// 펼쳤을 때 보이는 노트 수(PRD v0.2 AC-4)
const SHOWN = 5
// 줄의 자리가 바뀐 뒤 ×를 받지 않는 시간(ms). 그 자리에 새로 온 다른 노트의 기록을 지우지 않게 한다.
const REMOVE_PAUSE = 500
const pauseEnd = () => performance.now() + REMOVE_PAUSE

type SidebarRecentNotesProps = {
  // 지금 읽는 노트. 목록과 개수에서 뺀다. 노트 목록 화면이면 null이다.
  currentNoteId: number | null
  onLoginRequired: () => void
  // 로그인이 풀려 이 항목이 사라질 때 포커스를 받을 헤더의 접기 버튼
  toggleRef: RefObject<HTMLButtonElement | null>
}

// PC 사이드바의 "최근 본 노트"(MEG-412 시안). 들어올 때 접혀 있고, 이 목록의 노트를 눌러 옮겨 온 화면에서만 펼쳐져 있다.
export function SidebarRecentNotes({ currentNoteId, onLoginRequired, toggleRef }: SidebarRecentNotesProps) {
  const listId = useId()
  const session = useSession()
  const { items, failure, removing, removeFailed, removedCount } = useRecentNotes()
  const [carried] = useState(() => isCarriedTo(currentNoteId))
  // 펼친 세션 번호. 로그아웃하거나 계정이 바뀌면 다시 접힌다.
  const [unfoldedIn, setUnfoldedIn] = useState<number | null>(carried ? session : null)
  const unfolded = unfoldedIn === session
  const [expanded, setExpanded] = useState(false)
  const [removedBefore] = useState(removedCount)
  const loadedHere = useRef(carried)
  const rootRef = useRef<HTMLDivElement>(null)
  const foldRef = useRef<HTMLButtonElement>(null)

  const list = useRef<RecentList>({ unfolded, onLoginRequired })
  useEffect(() => {
    list.current.unfolded = unfolded
    list.current.onLoginRequired = () => {
      if (rootRef.current?.contains(document.activeElement)) toggleRef.current?.focus({ preventScroll: true })
      onLoginRequired()
    }
  })
  useEffect(() => {
    dropCarriedList()
    const detach = attachRecentList(list.current)
    if (carried) loadRecentNotes({ quiet: true })
    return detach
  }, [carried])

  const others = items?.filter((item) => item.id !== currentNoteId) ?? null
  const shown = expanded ? others : others?.slice(0, SHOWN)
  const hiddenCount = (others?.length ?? 0) - (shown?.length ?? 0)

  function toggle() {
    setUnfoldedIn(unfolded ? null : session)
    setExpanded(false)
    if (unfolded) return
    loadRecentNotes({ fresh: !loadedHere.current })
    loadedHere.current = true
  }

  // 누르면 "다시 시도"가 사라지므로 포커스를 "최근 본 노트" 줄로 옮긴다.
  function retry() {
    foldRef.current?.focus()
    loadRecentNotes()
  }

  // "더 보기"도 누르면 사라진다. 새로 나온 첫 노트로 포커스를 옮긴다.
  useLayoutEffect(() => {
    if (expanded) rootRef.current?.querySelectorAll<HTMLElement>('[data-recent-note]')[SHOWN]?.focus()
  }, [expanded])

  // 마지막으로 지우기를 누른 노트와 그때의 순서. 줄이 없어지면 다음 줄, 앞 줄, "최근 본 노트" 순으로 포커스를 옮긴다.
  const pressed = useRef<{ id: number; order: number[] } | null>(null)
  const lastIds = useRef<number[]>([])
  const pausedUntil = useRef(0)
  const ids = others?.map((item) => item.id) ?? []
  const idsKey = ids.join()
  useLayoutEffect(() => {
    const now = idsKey === '' ? [] : idsKey.split(',').map(Number)
    if (lastIds.current.some((id, index) => now[index] !== id)) pausedUntil.current = pauseEnd()
    lastIds.current = now
    const last = pressed.current
    if (!last || now.includes(last.id)) return
    pressed.current = null
    // 그 사이 다른 곳으로 옮긴 포커스는 빼앗지 않는다.
    if (document.activeElement !== document.body) return
    const target = last.order.filter((id) => !removing.has(id)).map((id) => rootRef.current?.querySelector<HTMLElement>(`[data-remove-note="${id}"]`)).find(Boolean)
    ;(target ?? foldRef.current)?.focus({ preventScroll: true })
  }, [idsKey, removing])

  // pressedAt은 누른 시각(event.timeStamp)이고 performance.now()와 같은 기준이다.
  function remove(item: RecentNote, pressedAt: number) {
    if (removing.has(item.id) || pressedAt < pausedUntil.current) return
    const at = ids.indexOf(item.id)
    pressed.current = { id: item.id, order: [...ids.slice(at + 1), ...ids.slice(0, at).reverse()] }
    removeRecentNote(item.id)
  }

  // Enter를 누르고 있으면 브라우저가 누르기를 되풀이한다. 포커스가 다음 ×로 가므로 기록이 차례로 지워지지 않게 막는다.
  function keepSingle(event: KeyboardEvent) {
    if (event.repeat) event.preventDefault()
  }

  // 새 탭으로 여는 누르기는 이 화면을 옮기지 않는다.
  function open(event: MouseEvent, item: RecentNote) {
    if (event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) carryRecentList(item.id)
  }

  return (
    <div ref={rootRef}>
      <button ref={foldRef} type="button" className={styles.row} aria-expanded={unfolded} aria-controls={listId} onClick={toggle}>
        <SidebarIcon name="clock" />
        <span className={styles.name}>{M.title}</span>
        <SidebarIcon name={unfolded ? 'up' : 'down'} />
      </button>
      <div id={listId} hidden={!unfolded}>
        {!unfolded ? null : <>
          {failure ? <div className={styles.note} role="alert">
            <p className={styles.noteTitle}>{M.errors[failure]}</p>
            <Button onClick={retry}>{M.retry}</Button>
          </div>
            : !others ? <p className={styles.note} role="status">{M.loading}</p>
            : others.length === 0 ? <div className={styles.note}>
              <p className={styles.noteTitle}>{M.empty}</p>
              <p>{currentNoteId === null ? M.emptyOnList : M.emptyOnNote}</p>
            </div> : null}
          {shown && shown.length > 0 ? <ul className={styles.list}>
            {shown.map((item) => <li key={item.id} className={styles.removable}>
              <Link to={noteReadPath(item.id)} className={cx(styles.row, styles.nested)} data-recent-note={item.id} onClick={(event) => open(event, item)}>
                <span className={cx(styles.name, styles.clip)}>{item.title}</span>
              </Link>
              <button type="button" className={styles.remove} data-remove-note={item.id} aria-label={M.removeNote(item.title)} title={M.remove}
                aria-disabled={removing.has(item.id) || undefined} onKeyDown={keepSingle} onClick={(event) => remove(item, event.timeStamp)}><SidebarIcon name="close" /></button>
              {removeFailed.has(item.id) ? <p className={styles.removeError} role="alert">{M.removeFailed}</p> : null}
            </li>)}
          </ul> : null}
          {hiddenCount > 0
            ? <button type="button" className={cx(styles.row, styles.nested, styles.all)} onClick={() => setExpanded(true)}>{M.more(hiddenCount)}</button> : null}
        </>}
      </div>
      {unfolded ? <p className={styles.visuallyHidden} role="status">{removedCount > removedBefore ? <span key={removedCount}>{M.removed}</span> : null}</p> : null}
    </div>
  )
}
