import type { FocusEventHandler, PointerEventHandler, ReactNode, Ref } from 'react'
import { Link } from 'react-router'
import type { NoteListResponse } from '../api/types.ts'
import { cx } from '../components/cx.ts'
import styles from './NoteListSidebar.module.css'

type Hover = { onPointerEnter: PointerEventHandler; onPointerLeave: PointerEventHandler }

type NoteListSidebarProps = {
  id: string
  ref?: Ref<HTMLElement>
  // 아래 다섯은 useSidebar의 sidebarProps를 그대로 넘긴다.
  // 접으면 왼쪽 밖으로 들어가 보이지 않지만, 접기 버튼의 aria-controls가 가리키도록 문서에는 남긴다.
  collapsed: boolean
  // 접힌 채 본문 위에 떠서 나온 상태(MEG-398)
  peeking: boolean
  // 펼치고 접는 동안에만 움직임을 켠다.
  moving: boolean
  // 접혔을 때 창 왼쪽 끝에서 꺼낼 수 있는지
  edge: boolean
  hover: Hover
  onBlur: FocusEventHandler
  subjects: NoteListResponse['subjects']
  // 고른 과목의 id. 전체면 빈 문자열이고, 노트 읽기처럼 고른 과목이 없는 화면이면 null이다.
  selected: string | null
  // 과목을 고른 주소의 검색 문자열. 전체는 인자 없이 부른다.
  subjectSearch: (id?: number) => string
  // 과목을 눌렀을 때 열 경로. 주지 않으면 지금 화면에서 검색 문자열만 바꾼다.
  pathname?: string
  quiz: ReactNode
  // "오늘의 퀴즈" 바로 아래의 즐겨찾기(MEG-380). 비로그인이면 없다.
  favorites?: ReactNode
  // 즐겨찾기 아래의 최근 본 노트(MEG-416). 비로그인이면 없다.
  recentNotes?: ReactNode
  inert?: boolean
}

// PC(1024px 이상) 노트 목록과 노트 읽기의 왼쪽 메뉴: 내 학습(오늘의 퀴즈, 즐겨찾기, 최근 본 노트)과 과목(MEG-374·MEG-380·MEG-393·MEG-398).
export function NoteListSidebar({ id, ref, collapsed, peeking, moving, edge, hover, onBlur, subjects, selected, subjectSearch, pathname, quiz, favorites, recentNotes, inert = false }: NoteListSidebarProps) {
  const row = (key: string, label: string, search: string, count?: number) => (
    <li key={key}>
      <Link to={{ pathname, search }} className={styles.row} aria-current={selected === key ? 'true' : undefined}>
        <span className={styles.name}>{label}</span>
        {count === undefined ? null : <span className={styles.count}>{count}<span className={styles.visuallyHidden}>개</span></span>}
      </Link>
    </li>
  )
  // 묶음 이름은 h1보다 앞에 오므로 제목(h2)으로 두지 않고 영역 이름으로만 쓴다.
  return <>
    {collapsed && edge ? <div className={styles.edge} data-sidebar-edge {...hover} /> : null}
    <aside id={id} ref={ref} inert={inert || (collapsed && !peeking)} aria-label="사이드바" {...hover} onBlur={onBlur}
      className={cx(styles.sidebar, collapsed && styles.collapsed, peeking && styles.peeking, moving && styles.moving)}>
      <section className={styles.group} aria-labelledby={`${id}-my`}>
        <p id={`${id}-my`} className={styles.heading}>내 학습</p>
        {quiz}
        {favorites}
        {recentNotes}
      </section>
      <nav aria-labelledby={`${id}-subjects`}>
        <p id={`${id}-subjects`} className={styles.heading}>과목</p>
        <ul className={styles.list}>
          {row('', '전체', subjectSearch())}
          {subjects.map((item) => row(String(item.id), item.name, subjectSearch(item.id), item.note_count))}
        </ul>
      </nav>
    </aside>
  </>
}

// 헤더 왼쪽의 접기 버튼. 이름은 고정하고 상태는 aria-expanded로만 알린다.
// concealed면 자리만 남기고 숨긴다(AI에게 질문 전체 화면이 사이드바를 가린 동안 헤더가 밀리지 않게).
// 떠서 나온 것(peeking)은 펼친 상태로 알리지 않는다.
type SidebarToggleProps = Hover & { ref?: Ref<HTMLButtonElement>; controls: string; collapsed: boolean; onToggle: () => void; concealed?: boolean }

export function SidebarToggle({ ref, controls, collapsed, onToggle, concealed = false, ...hover }: SidebarToggleProps) {
  return (
    <button ref={ref} type="button" className={cx(styles.toggle, concealed && styles.concealed)} aria-label="사이드바" title="사이드바" aria-expanded={!collapsed} aria-controls={controls} onClick={onToggle} {...hover}>
      <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
        {collapsed ? <path d="M4 7h16M4 12h16M4 17h16" /> : <><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M9 4v16" /></>}
      </svg>
    </button>
  )
}
