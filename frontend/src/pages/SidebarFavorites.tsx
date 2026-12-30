import { useId, useState } from 'react'
import type { RefObject } from 'react'
import { Link } from 'react-router'
import { Button, TermLink } from '../components/index.ts'
import { FAVORITE_MESSAGES as M } from '../favorites/messages.ts'
import type { Favorites } from '../favorites/useFavorites.ts'
import { userPaths } from '../routes/paths.ts'
import { SidebarIcon } from './SidebarIcon.tsx'
import styles from './NoteListSidebar.module.css'

// 펼쳤을 때 보이는 용어 수(PRD v0.1 AC-1)
const SHOWN = 5

type SidebarFavoritesProps = { favorites: Favorites; panelId: string; foldRef: RefObject<HTMLButtonElement | null> }

// PC 사이드바의 "즐겨찾기"(캔버스 F3-4). 들어올 때마다 접혀 있고, 펼칠 때 목록을 불러온다.
export function SidebarFavorites({ favorites, panelId, foldRef }: SidebarFavoritesProps) {
  const listId = useId()
  // 펼친 세션 번호. 로그아웃하거나 계정이 바뀌면 다시 접힌다.
  const [unfoldedIn, setUnfoldedIn] = useState<number | null>(null)
  const unfolded = unfoldedIn === favorites.session
  const { items, failure, attachRows } = favorites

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
    <div>
      <button ref={foldRef} type="button" className={styles.row} aria-expanded={unfolded} aria-controls={listId} onClick={toggle}>
        <SidebarIcon name="star" />
        <span className={styles.name}>{M.title}</span>
        <SidebarIcon name={unfolded ? 'up' : 'down'} />
      </button>
      <div id={listId} hidden={!unfolded} ref={attachRows}>
        {!unfolded ? null : <>
          {failure ? <FavoritesError message={M.errors[failure]} onRetry={retry} />
            : items === null ? <p className={styles.note} role="status">{M.loading}</p>
            : items.length === 0 ? <div className={styles.note}><p className={styles.noteTitle}>{M.empty}</p><p>{M.emptyBody}</p></div> : null}
          {items && items.length > 0 ? <ul className={styles.list}>
            {items.slice(0, SHOWN).map((item) => {
              const open = favorites.openTermId === item.term.id
              return <li key={item.term.id}>
                <button type="button" className={`${styles.row} ${styles.nested}`} data-favorite-term={item.term.id}
                  aria-haspopup="dialog" aria-expanded={open} aria-controls={panelId} onClick={() => favorites.openTerm(item)}>
                  <span className={styles.name}>{open ? <TermLink open>{item.term.label}</TermLink> : item.term.label}</span>
                </button>
              </li>
            })}
          </ul> : null}
          {items && items.length > SHOWN
            ? <Link to={userPaths.favorites} className={`${styles.row} ${styles.nested} ${styles.all}`}>{M.all(items.length)}</Link> : null}
        </>}
      </div>
    </div>
  )
}

function FavoritesError({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div className={styles.note} role="alert">
      <p className={styles.noteTitle}>{message}</p>
      <Button onClick={onRetry}>{M.retry}</Button>
    </div>
  )
}
