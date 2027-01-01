import { useEffect, useId, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { Link } from 'react-router'
import { AccountMenu } from '../account/AccountMenu.tsx'
import { useAuth } from '../auth/useAuth.ts'
import { AppHeader, Button, LinkButton, TermLink } from '../components/index.ts'
import { cx } from '../components/cx.ts'
import { useWideLayout } from '../components/useWideLayout.ts'
import { FAVORITE_MESSAGES as M } from '../favorites/messages.ts'
import { RemoveStar } from '../favorites/RemoveStar.tsx'
import { noteKey, termKey, useFavorites } from '../favorites/useFavorites.ts'
import { useRemoveRows } from '../favorites/useRemoveRows.ts'
import { TermSheet } from '../glossary/TermSheet.tsx'
import { noteReadPath, userPaths } from '../routes/paths.ts'
import styles from './FavoritesPage.module.css'

// 즐겨찾기한 때를 한국 날짜로 보인다. sv-SE는 YYYY-MM-DD 모양이다.
const koreanDate = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit' })
const addedOn = (at: string) => M.added(koreanDate.format(new Date(at)))

// 즐겨찾기 전체 목록(캔버스 F3-5, MEG-380·MEG-421). 노트를 누르면 그 노트로 가고, 용어를 누르면 노트에서 여는 것과 같은 설명이 이 화면 위에 열린다.
export default function FavoritesPage() {
  const auth = useAuth()
  const wide = useWideLayout()
  const panelId = useId()
  const titleRef = useRef<HTMLHeadingElement>(null)
  // 로그인이 풀리면 이 화면 자리에 로그인 안내를 보이므로 따로 할 일이 없다.
  const favorites = useFavorites({ ownScreen: true, onLoginRequired: () => titleRef.current?.focus(), focusFallback: () => [titleRef.current] })
  const { items, notes, failure, load, session, attachRows } = favorites
  const visitor = auth.role === 'visitor'
  // 로그아웃(E02)하면 세션 번호가 먼저 바뀐다. 역할 확인(E03)을 기다리지 않고 목록 대신 로그인 안내를 보인다.
  const [enteredIn] = useState(session)
  const ended = session !== enteredIn
  const loggedOut = ended || favorites.loginRequired || (auth.status === 'ready' && visitor)
  // 로그인 상태를 확인하지 못한 것은 로그아웃이 아니다.
  const unknown = auth.status === 'error' && !loggedOut

  useEffect(() => {
    if (!visitor && !ended) load()
  }, [visitor, ended, load])

  const { rootRef, press, keepSingle } = useRemoveRows([notes?.map((item) => noteKey(item.note.id)) ?? [], items?.map((item) => termKey(item.term.id)) ?? []], favorites.isBusy, () => titleRef.current)
  const star = (key: string, name: string, remove: () => void) => <>
    <RemoveStar rowKey={key} name={name} size={20} className={styles.remove} busy={favorites.isBusy(key)} onKeyDown={keepSingle}
      onPress={(pressedAt) => { if (press(key, pressedAt)) remove() }} />
    {favorites.removeFailed(key) ? <p className={styles.removeError} role="alert">{M.removeFailed}</p> : null}
  </>

  // 누르면 버튼이 사라지므로 포커스를 큰 제목으로 옮긴다.
  function retry() {
    titleRef.current?.focus()
    if (unknown) void auth.refresh()
    else favorites.reload()
  }

  return (
    <div className={cx(styles.page, favorites.sheet.open && styles.panelOpen)}>
      <AppHeader title="CS 학습 노트" backTo={userPaths.noteList} backLabel="목록" wide stickyOnWide actions={
        auth.status === 'loading' ? null : visitor ? <LinkButton to={userPaths.login}>{M.login}</LinkButton> : <AccountMenu />
      } />
      <main className={styles.main}>
        <h1 ref={titleRef} tabIndex={-1} className={styles.title}>{M.title}</h1>
        {loggedOut
          ? <Message title={M.loginTitle} body={M.loginBody} action={<LinkButton variant="primary" to={userPaths.login}>{M.login}</LinkButton>} />
          : <>
            {failure || unknown ? <Message alert title={M.errors[failure ?? 'failed']} action={<Button onClick={retry}>{M.retry}</Button>} />
              : items === null ? <p className={styles.loading} role="status">{M.loading}</p> : null}
            {items && notes ? <div ref={rootRef}>
              <GroupTitle count={notes.length}>{M.notes}</GroupTitle>
              {notes.length === 0 ? <Message level={3} title={M.emptyNotes} body={M.emptyNotesBody} />
                : <ul className={styles.list}>
                  {notes.map(({ note, favorited_at }) => <li key={note.id} className={styles.item}>
                    <Link to={noteReadPath(note.id)} className={cx(styles.row, styles.noteRow)} data-favorite-note={note.id}>
                      <span className={styles.name}>{note.title}</span>
                      <span className={styles.date}>{[...note.subjects.map((subject) => subject.name), addedOn(favorited_at)].join(' · ')}</span>
                    </Link>
                    {star(noteKey(note.id), note.title, () => favorites.removeNote(note.id))}
                  </li>)}
                </ul>}
              <GroupTitle count={items.length}>{M.terms}</GroupTitle>
              {items.length === 0 ? <Message level={3} title={M.emptyTerms} body={M.emptyTermsBody}
                action={notes.length === 0 ? <LinkButton to={userPaths.noteList}>{M.toNotes}</LinkButton> : undefined} />
                : <ul className={styles.list} ref={attachRows}>
                  {items.map((item) => {
                    const open = wide && favorites.openTermId === item.term.id
                    return <li key={item.term.id} className={styles.item}>
                      <button type="button" className={styles.row} data-favorite-term={item.term.id} aria-haspopup="dialog"
                        {...(wide ? { 'aria-expanded': open, 'aria-controls': panelId } : null)} onClick={() => favorites.openTerm(item)}>
                        <span className={styles.name}>{open ? <TermLink open>{item.term.label}</TermLink> : item.term.label}</span>
                        <span className={styles.date}>{addedOn(item.favorited_at)}</span>
                      </button>
                      {star(termKey(item.term.id), item.term.label, () => favorites.removeTerm(item.term.id))}
                    </li>
                  })}
                </ul>}
            </div> : null}
            <p className={styles.srOnly} role="status">{favorites.removedCount > 0 ? <span key={favorites.removedCount}>{M.removed}</span> : null}</p>
          </>}
      </main>
      <TermSheet {...favorites.sheet} panelId={panelId} />
    </div>
  )
}

function GroupTitle({ children, count }: { children: string; count: number }) {
  return <h2 className={styles.groupTitle}>{children}{count > 0 ? <span className={styles.count}>{M.count(count)}</span> : null}</h2>
}

function Message({ title, body, action, alert = false, level = 2 }: { title: string; body?: string; action?: ReactNode; alert?: boolean; level?: 2 | 3 }) {
  const Title = level === 3 ? 'h3' : 'h2'
  return (
    <section className={cx(styles.message, level === 3 && styles.groupMessage)} role={alert ? 'alert' : undefined}>
      <Title className={styles.messageTitle}>{title}</Title>
      {body ? <p className={styles.messageBody}>{body}</p> : null}
      {action}
    </section>
  )
}
