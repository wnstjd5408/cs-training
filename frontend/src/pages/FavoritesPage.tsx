import { useEffect, useId, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { AccountMenu } from '../account/AccountMenu.tsx'
import { LoginLink } from '../auth/LoginLink.tsx'
import { useAuth } from '../auth/useAuth.ts'
import { AppHeader, Button, LinkButton, TermLink } from '../components/index.ts'
import { cx } from '../components/cx.ts'
import { useWideLayout } from '../components/useWideLayout.ts'
import { FAVORITE_MESSAGES as M } from '../favorites/messages.ts'
import { useFavorites } from '../favorites/useFavorites.ts'
import { TermSheet } from '../glossary/TermSheet.tsx'
import { userPaths } from '../routes/paths.ts'
import styles from './FavoritesPage.module.css'

// 즐겨찾기한 때를 한국 날짜로 보인다. sv-SE는 YYYY-MM-DD 모양이다.
const koreanDate = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit' })

// 즐겨찾기 전체 목록(캔버스 F3-5, MEG-380). 용어를 누르면 노트에서 여는 것과 같은 설명이 이 화면 위에 열린다.
export default function FavoritesPage() {
  const auth = useAuth()
  const wide = useWideLayout()
  const panelId = useId()
  const titleRef = useRef<HTMLHeadingElement>(null)
  // 로그인이 풀리면 이 화면 자리에 로그인 안내를 보이므로 따로 할 일이 없다.
  const favorites = useFavorites({ ownScreen: true, onLoginRequired: () => titleRef.current?.focus(), focusFallback: () => [titleRef.current] })
  const { items, failure, load, session, attachRows } = favorites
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

  // 누르면 버튼이 사라지므로 포커스를 큰 제목으로 옮긴다.
  function retry() {
    titleRef.current?.focus()
    if (unknown) void auth.refresh()
    else favorites.reload()
  }

  return (
    <div className={cx(styles.page, favorites.sheet.open && styles.panelOpen)}>
      <AppHeader title="CS 학습 노트" backTo={userPaths.noteList} backLabel="목록" wide stickyOnWide actions={
        auth.status === 'loading' ? null : visitor ? <LoginLink>{M.login}</LoginLink> : <AccountMenu />
      } />
      <main className={styles.main}>
        <div className={styles.titleRow}>
          <h1 ref={titleRef} tabIndex={-1} className={styles.title}>{M.title}</h1>
          {!loggedOut && items && items.length > 0 ? <span className={styles.count}>{M.count(items.length)}</span> : null}
        </div>
        {loggedOut
          ? <Message title={M.loginTitle} body={M.loginBody} action={<LoginLink variant="primary">{M.login}</LoginLink>} />
          : <>
            {failure || unknown ? <Message alert title={M.errors[failure ?? 'failed']} action={<Button onClick={retry}>{M.retry}</Button>} />
              : items === null ? <p className={styles.loading} role="status">{M.loading}</p>
              : items.length === 0 ? <Message title={M.empty} body={M.emptyBody} action={<LinkButton to={userPaths.noteList}>{M.toNotes}</LinkButton>} /> : null}
            {items && items.length > 0 ? <ul className={styles.list} ref={attachRows}>
              {items.map((item) => {
                const open = wide && favorites.openTermId === item.term.id
                return <li key={item.term.id}>
                  <button type="button" className={styles.row} data-favorite-term={item.term.id} aria-haspopup="dialog"
                    {...(wide ? { 'aria-expanded': open, 'aria-controls': panelId } : null)} onClick={() => favorites.openTerm(item)}>
                    <span className={styles.name}>{open ? <TermLink open>{item.term.label}</TermLink> : item.term.label}</span>
                    <span className={styles.date}>{M.added(koreanDate.format(new Date(item.favorited_at)))}</span>
                  </button>
                </li>
              })}
            </ul> : null}
          </>}
      </main>
      <TermSheet {...favorites.sheet} panelId={panelId} />
    </div>
  )
}

function Message({ title, body, action, alert = false }: { title: string; body?: string; action: ReactNode; alert?: boolean }) {
  return (
    <section className={styles.message} role={alert ? 'alert' : undefined}>
      <h2 className={styles.messageTitle}>{title}</h2>
      {body ? <p className={styles.messageBody}>{body}</p> : null}
      {action}
    </section>
  )
}
