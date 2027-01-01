import { useEffect, useId, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { Link, useSearchParams } from 'react-router'
import { apiFetch, isApiError } from '../api/client.ts'
import type { NoteListResponse } from '../api/types.ts'
import { currentSession } from '../auth/sessionGeneration.ts'
import { LoginLink } from '../auth/LoginLink.tsx'
import { useAuth } from '../auth/useAuth.ts'
import { AppHeader, Button, NoteListItem, StateMessage } from '../components/index.ts'
import { cx } from '../components/cx.ts'
import { Chip } from '../components/Chip.tsx'
import { useRoomyListLayout, useWideLayout } from '../components/useWideLayout.ts'
import { useFavorites } from '../favorites/useFavorites.ts'
import { TermSheet } from '../glossary/TermSheet.tsx'
import { AccountMenu } from '../account/AccountMenu.tsx'
import { LOGIN_PROMPT_MESSAGES } from '../loginPrompt/messages.ts'
import { useLoginPrompt } from '../loginPrompt/useLoginPrompt.ts'
import { useMaintenance } from '../maintenance/useMaintenance.ts'
import { noteReadPath, userPaths } from '../routes/paths.ts'
import { GuideList } from '../guides/GuideList.tsx'
import { GUIDES_ENABLED, listGuides } from '../guides/catalog.ts'
import { NoteListSidebar, SidebarToggle } from './NoteListSidebar.tsx'
import { useRecentNotesShown } from '../recentNotes/useRecentNotesShown.ts'
import { SidebarFavorites } from './SidebarFavorites.tsx'
import { SidebarRecentNotes } from './SidebarRecentNotes.tsx'
import { SidebarIcon } from './SidebarIcon.tsx'
import sidebarStyles from './NoteListSidebar.module.css'
import { useSidebar } from './useSidebar.ts'
import { useSidebarClosed } from './sidebarState.ts'
import { rememberSubjects } from './sidebarSubjects.ts'
import styles from './NoteListPage.module.css'

type Result = { query: string; data: NoteListResponse } | { query: string; error: string }

// 역할이 바뀌면 이전 역할의 목록을 버린다. 운영자 응답이 방문자 화면에 남지 않게 한다.
export default function NoteListPage() {
  const auth = useAuth()
  return <NoteList key={auth.role} />
}

function NoteList() {
  const auth = useAuth()
  const { openLoginPrompt } = useLoginPrompt()
  const { handleMaintenance } = useMaintenance()
  const [params, setParams] = useSearchParams()
  const subject = params.get('subject_id') ?? ''
  const [attempt, setAttempt] = useState(0)
  const [result, setResult] = useState<Result | null>(null)
  const [subjects, setSubjects] = useState<NoteListResponse['subjects']>([])
  // 1024px 이상에서만 왼쪽 사이드바를 둔다(MEG-374·MEG-398). 그보다 좁으면 과목 칩 배치 그대로다.
  const sidebar = useWideLayout()
  const roomy = useRoomyListLayout()
  const sidebarId = useId()
  const [closed, toggleClosed] = useSidebarClosed()
  const titleRef = useRef<HTMLHeadingElement>(null)
  // 즐겨찾기(MEG-380). 용어 설명은 노트에서 여는 것과 같은 시트이고, 닫을 용어가 사라졌으면 포커스는 펼침 버튼, 접기 버튼, 큰 제목 순으로 간다.
  const panelId = useId()
  const foldRef = useRef<HTMLButtonElement>(null)
  const toggleRef = useRef<HTMLButtonElement>(null)
  const favorites = useFavorites({
    onLoginRequired: (inList) => {
      // 포커스가 있던 즐겨찾기 줄이 사라지기 전에, 안내를 닫으면 돌아갈 접기 버튼으로 옮긴다.
      if (inList) toggleRef.current?.focus({ preventScroll: true })
      openLoginPrompt()
    },
    focusFallback: () => [foldRef.current, toggleRef.current, titleRef.current],
  })
  // 1200px보다 좁으면 설명을 연 동안 사이드바를 잠시 접는다(MEG-398).
  const side = useSidebar({ toggleRef, shown: sidebar, compact: !roomy, rightOpen: favorites.sheet.open, closeRight: favorites.sheet.onClose, closed, toggleClosed })
  const favoritesShown = auth.role !== 'visitor' && !favorites.loginRequired
  const recentShown = useRecentNotesShown()
  const query = `${subject}:${attempt}:${auth.status}`
  const current = result?.query === query ? result : null

  useEffect(() => {
    if (auth.status === 'loading') return
    const controller = new AbortController()
    const session = currentSession()
    apiFetch<NoteListResponse>('/api/notes', {
      query: { subject_id: subject || undefined }, signal: controller.signal,
    }).then((data) => {
      if (controller.signal.aborted) return
      setSubjects(data.subjects)
      rememberSubjects(session, auth.role, data.subjects)
      setResult({ query, data })
    }).catch((error: unknown) => {
      if (controller.signal.aborted || handleMaintenance(error)) return
      const message = isApiError(error, 'validation_failed')
        ? '과목을 확인할 수 없어요'
        : isApiError(error, 'rate_limited') ? '요청이 많아요. 잠시 뒤에 다시 시도해 주세요.' : '노트를 불러오지 못했어요'
      setResult({ query, error: message })
    })
    return () => controller.abort()
  }, [subject, query, auth.status, auth.role, handleMaintenance])

  function withSubject(previous: URLSearchParams, id?: number) {
    const next = new URLSearchParams(previous)
    if (id === undefined) next.delete('subject_id')
    else next.set('subject_id', String(id))
    return next
  }

  function selectSubject(id?: number) {
    setParams((previous) => withSubject(previous, id))
  }

  function askLogin() {
    side.leavePeek()
    openLoginPrompt()
  }

  function askQuizLogin() {
    side.leavePeek()
    openLoginPrompt({ body: LOGIN_PROMPT_MESSAGES.quizBody, from: userPaths.quiz })
  }

  function quizEntry(className: string, visitorClassName: string, label: ReactNode = '오늘의 퀴즈') {
    return auth.role === 'visitor'
      ? <button type="button" className={visitorClassName} onClick={askQuizLogin}>{label}</button>
      : <Link className={className} to={userPaths.quiz}>{label}</Link>
  }

  const guidesShown = GUIDES_ENABLED && listGuides().length > 0
  // 사이드바를 접으면 퀴즈, 즐겨찾기, '전체'로 가는 길이 함께 사라지므로 목록 쪽에 대신 둔다.
  const closedLinks = sidebar && closed ? <div className={styles.closedLinks}>
    {quizEntry(styles.closedLink, styles.closedLink, <>오늘의 퀴즈<ChevronIcon /></>)}
    {favoritesShown ? <Link className={styles.closedLink} to={userPaths.favorites}>즐겨찾기<ChevronIcon /></Link> : null}
  </div> : null
  const sideQuiz = <><SidebarIcon name="quiz" /><span className={sidebarStyles.name}>오늘의 퀴즈</span></>
  // 누르면 버튼이 사라지므로 포커스를 큰 제목으로 옮긴다.
  function showAllNotes() {
    selectSubject()
    titleRef.current?.focus()
  }
  const showAll = sidebar && closed && subject
    ? <Button onClick={showAllNotes}>전체 노트 보기</Button> : null
  const subjectName = subjects.find((item) => String(item.id) === subject)?.name

  return <div className={styles.page}>
    {/* 사이드바가 있거나 설명을 연 동안에는 패널이 헤더 바로 아래에 붙어 있도록 헤더를 위에 고정한다 */}
    <AppHeader title="CS 학습 노트" wide stickyOnWide={sidebar || favorites.sheet.open}
      leadAction={sidebar ? <SidebarToggle {...side.toggleProps} controls={sidebarId} /> : null} actions={<>
      {auth.role === 'visitor'
        ? <LoginLink>로그인</LoginLink>
        : <AccountMenu />}
    </>} />
    <div className={cx(styles.layout, side.collapsed && styles.sidebarClosed, side.moving && styles.moving, favorites.sheet.open && styles.panelOpen)}>
      {sidebar ? <NoteListSidebar {...side.sidebarProps} id={sidebarId} subjects={subjects} selected={subject}
        subjectSearch={(id) => withSubject(params, id).toString()} quiz={quizEntry(sidebarStyles.row, sidebarStyles.row, sideQuiz)}
        favorites={favoritesShown ? <SidebarFavorites favorites={favorites} panelId={panelId} foldRef={foldRef} currentNoteId={null} /> : null}
        recentNotes={recentShown ? <SidebarRecentNotes currentNoteId={null} onLoginRequired={askLogin} toggleRef={toggleRef} /> : null} /> : null}
      <main className={styles.main}>
        {/* 단계별 지도 가이드 영역(MEG-318, PRD v0.6). 과목 칩과 관계없이 목록 맨 위에 둔다. 플래그가 꺼지거나 공개한 가이드가 없으면 그리지 않는다. */}
        {GUIDES_ENABLED ? <GuideList contentReady={current !== null} headingAction={closedLinks} /> : null}
        {sidebar ? <div className={styles.titleRow}>
          <h1 ref={titleRef} tabIndex={-1} className={styles.heading}>{subject ? subjectName ?? '노트 목록' : '전체 노트'}</h1>
          {guidesShown ? null : closedLinks}
        </div> : <>
          <h1 ref={titleRef} tabIndex={-1} className={styles.heading}>과목</h1>
          <div className={styles.toolbar}>
            <div className={styles.filters} role="group" aria-label="과목 선택">
              <Chip selected={!subject} onClick={() => selectSubject()}>전체</Chip>
              {subjects.map((item) => <Chip key={item.id} selected={subject === String(item.id)} onClick={() => selectSubject(item.id)}>{item.name}</Chip>)}
            </div>
            <div className={styles.quiz}>
              {quizEntry(styles.link, styles.linkButton)}
              {favoritesShown ? <Link className={styles.link} to={userPaths.favorites}>즐겨찾기</Link> : null}
            </div>
          </div>
        </>}
        <section className={styles.notes} aria-label="노트 목록" aria-busy={!current}>
          {!current ? <div className={styles.message}><StateMessage kind="loading" title="노트를 불러오는 중이에요" headingLevel={2} /></div>
            : 'error' in current ? <div className={styles.message}><StateMessage kind="error" title={current.error} headingLevel={2}
              action={<div className={styles.actions}><Button onClick={() => setAttempt((value) => value + 1)}>다시 시도</Button>{showAll}</div>} /></div>
            : current.data.notes.length === 0 ? <div className={styles.message}><StateMessage kind="empty" headingLevel={2}
              title={subject ? '이 과목에는 노트가 없어요.' : '아직 볼 수 있는 노트가 없어요.'} action={showAll} /></div>
            : current.data.notes.map((note) => <NoteListItem key={note.id} to={noteReadPath(note.id)} title={note.title}
              meta={[...note.subjects.map((item) => item.name), ...(note.studied_on ? [note.studied_on] : [])].join(' · ')} />)}
        </section>
      </main>
    </div>
    <TermSheet {...favorites.sheet} panelId={panelId} />
  </div>
}

function ChevronIcon() {
  return <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
    <path d="m9 6 6 6-6 6" />
  </svg>
}
