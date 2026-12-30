import type { ReactNode, Ref } from 'react'
import { Link } from 'react-router'
import type { NoteListResponse } from '../api/types.ts'
import styles from './NoteListSidebar.module.css'

type NoteListSidebarProps = {
  id: string
  // 접으면 보이지 않지만, 접기 버튼의 aria-controls가 가리키도록 자리는 남긴다.
  closed: boolean
  subjects: NoteListResponse['subjects']
  // 고른 과목의 id. 전체면 빈 문자열이다.
  selected: string
  // 과목을 고른 주소의 검색 문자열. 전체는 인자 없이 부른다.
  subjectSearch: (id?: number) => string
  quiz: ReactNode
  // "오늘의 퀴즈" 바로 아래의 즐겨찾기(MEG-380). 비로그인이면 없다.
  favorites?: ReactNode
}

// PC 노트 목록(1200px 이상)의 왼쪽 메뉴: 내 학습(오늘의 퀴즈, 즐겨찾기)과 과목(MEG-374·MEG-380, 캔버스 F3-4).
export function NoteListSidebar({ id, closed, subjects, selected, subjectSearch, quiz, favorites }: NoteListSidebarProps) {
  const row = (key: string, label: string, search: string, count?: number) => (
    <li key={key}>
      <Link to={{ search }} className={styles.row} aria-current={selected === key ? 'true' : undefined}>
        <span className={styles.name}>{label}</span>
        {count === undefined ? null : <span className={styles.count}>{count}<span className={styles.visuallyHidden}>개</span></span>}
      </Link>
    </li>
  )
  // 묶음 이름은 h1보다 앞에 오므로 제목(h2)으로 두지 않고 영역 이름으로만 쓴다.
  return (
    <aside id={id} hidden={closed} className={styles.sidebar} aria-label="사이드바">
      <section className={styles.group} aria-labelledby={`${id}-my`}>
        <p id={`${id}-my`} className={styles.heading}>내 학습</p>
        {quiz}
        {favorites}
      </section>
      <nav aria-labelledby={`${id}-subjects`}>
        <p id={`${id}-subjects`} className={styles.heading}>과목</p>
        <ul className={styles.list}>
          {row('', '전체', subjectSearch())}
          {subjects.map((item) => row(String(item.id), item.name, subjectSearch(item.id), item.note_count))}
        </ul>
      </nav>
    </aside>
  )
}

// 헤더 왼쪽의 접기 버튼. 이름은 고정하고 상태는 aria-expanded로만 알린다.
export function SidebarToggle({ ref, controls, closed, onToggle }: { ref?: Ref<HTMLButtonElement>; controls: string; closed: boolean; onToggle: () => void }) {
  return (
    <button ref={ref} type="button" className={styles.toggle} aria-label="사이드바" title="사이드바" aria-expanded={!closed} aria-controls={controls} onClick={onToggle}>
      <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
        <rect x="3" y="4" width="18" height="16" rx="2" />
        <path d="M9 4v16" />
      </svg>
    </button>
  )
}
