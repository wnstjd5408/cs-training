import { useId, useState } from 'react'
import type { RefObject } from 'react'
import { Link } from 'react-router'
import { Button, TermLink } from '../components/index.ts'
import { cx } from '../components/cx.ts'
import { FAVORITE_MESSAGES as M } from '../favorites/messages.ts'
import { RemoveStar } from '../favorites/RemoveStar.tsx'
import { noteKey, termKey } from '../favorites/useFavorites.ts'
import type { Favorites } from '../favorites/useFavorites.ts'
import { useRemoveRows } from '../favorites/useRemoveRows.ts'
import { noteReadPath, userPaths } from '../routes/paths.ts'
import { SidebarIcon } from './SidebarIcon.tsx'
import styles from './NoteListSidebar.module.css'

// 펼쳤을 때 보이는 노트와 용어의 수(노트 즐겨찾기 PRD v0.3 AC-2)
const SHOWN = 5

type SidebarFavoritesProps = {
  favorites: Favorites
  panelId: string
  foldRef: RefObject<HTMLButtonElement | null>
  // 지금 읽는 노트. 목록에 있으면 표시한다. 노트 목록 화면이면 null이다.
  currentNoteId: number | null
}

// PC 사이드바의 "즐겨찾기"(캔버스 F3-4). 노트와 용어를 나누어 보인다(MEG-421). 들어올 때마다 접혀 있고, 펼칠 때 목록을 불러온다.
export function SidebarFavorites({ favorites, panelId, foldRef, currentNoteId }: SidebarFavoritesProps) {
  const listId = useId()
  // 펼친 세션 번호. 로그아웃하거나 계정이 바뀌면 다시 접힌다.
  const [unfoldedIn, setUnfoldedIn] = useState<number | null>(null)
  const unfolded = unfoldedIn === favorites.session
  const { items, notes, failure, attachRows } = favorites
  const shownNotes = notes?.slice(0, SHOWN) ?? []
  const shownTerms = items?.slice(0, SHOWN) ?? []
  const { rootRef, press, keepSingle } = useRemoveRows(unfolded ? [shownNotes.map((item) => noteKey(item.note.id)), shownTerms.map((item) => termKey(item.term.id))] : [], favorites.isBusy, () => foldRef.current)
  const star = (key: string, name: string, remove: () => void) => <>
    <RemoveStar rowKey={key} name={name} size={16} className={styles.remove} busy={favorites.isBusy(key)} onKeyDown={keepSingle}
      onPress={(pressedAt) => { if (press(key, pressedAt)) remove() }} />
    {favorites.removeFailed(key) ? <p className={styles.removeError} role="alert">{M.removeFailed}</p> : null}
  </>

  function toggle() {
    setUnfoldedIn(unfolded ? null : favorites.session)
    if (!unfolded) favorites.reload()
  }

  // 누르면 "다시 시도"가 사라지므로 포커스를 "즐겨찾기" 줄로 옮긴다.
  function retry() {
    foldRef.current?.focus()
    favorites.reload()
  }

  return (
    <div ref={rootRef}>
      <button ref={foldRef} type="button" className={styles.row} aria-expanded={unfolded} aria-controls={listId} onClick={toggle}>
        <SidebarIcon name="star" />
        <span className={styles.name}>{M.title}</span>
        <SidebarIcon name={unfolded ? 'up' : 'down'} />
      </button>
      <div id={listId} hidden={!unfolded} ref={attachRows}>
        {!unfolded ? null : <>
          {failure ? <FavoritesError message={M.errors[failure]} onRetry={retry} />
            : items === null ? <p className={styles.note} role="status">{M.loading}</p> : null}
          {items && notes ? <>
            <p id={`${listId}-notes`} className={cx(styles.heading, styles.subheading)}>{M.notes}</p>
            {shownNotes.length === 0 ? <Empty title={M.emptyNotes} body={M.emptyNotesBody} />
              : <ul className={styles.list} aria-labelledby={`${listId}-notes`}>
                {shownNotes.map(({ note }) => <li key={note.id} className={styles.removable}>
                  <Link to={noteReadPath(note.id)} className={cx(styles.row, styles.nested)} data-favorite-note={note.id} aria-current={note.id === currentNoteId ? 'page' : undefined}>
                    <span className={cx(styles.name, styles.clip)}>{note.title}</span>
                  </Link>
                  {star(noteKey(note.id), note.title, () => favorites.removeNote(note.id))}
                </li>)}
              </ul>}
            <p id={`${listId}-terms`} className={cx(styles.heading, styles.subheading)}>{M.terms}</p>
            {shownTerms.length === 0 ? <Empty title={M.emptyTerms} body={M.emptyTermsBody} />
              : <ul className={styles.list} aria-labelledby={`${listId}-terms`}>
                {shownTerms.map((item) => {
                  const open = favorites.openTermId === item.term.id
                  return <li key={item.term.id} className={styles.removable}>
                    <button type="button" className={cx(styles.row, styles.nested)} data-favorite-term={item.term.id}
                      aria-haspopup="dialog" aria-expanded={open} aria-controls={panelId} onClick={() => favorites.openTerm(item)}>
                      <span className={styles.name}>{open ? <TermLink open>{item.term.label}</TermLink> : item.term.label}</span>
                    </button>
                    {star(termKey(item.term.id), item.term.label, () => favorites.removeTerm(item.term.id))}
                  </li>
                })}
              </ul>}
            {items.length > SHOWN || notes.length > SHOWN
              ? <Link to={userPaths.favorites} className={cx(styles.row, styles.nested, styles.all)}>{M.all(notes.length + items.length)}</Link> : null}
          </> : null}
        </>}
      </div>
      {unfolded ? <p className={styles.visuallyHidden} role="status">{favorites.removedCount > 0 ? <span key={favorites.removedCount}>{M.removed}</span> : null}</p> : null}
    </div>
  )
}

function Empty({ title, body }: { title: string; body: string }) {
  return <div className={styles.note}><p className={styles.noteTitle}>{title}</p><p>{body}</p></div>
}

function FavoritesError({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div className={styles.note} role="alert">
      <p className={styles.noteTitle}>{message}</p>
      <Button onClick={onRetry}>{M.retry}</Button>
    </div>
  )
}
