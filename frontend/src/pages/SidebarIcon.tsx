// PC 사이드바 줄의 아이콘(캔버스 F3-4). 이름은 옆 글자가 맡으므로 스크린 리더에서 숨긴다.
import styles from './NoteListSidebar.module.css'

const ICONS = {
  quiz: { size: 20, shape: <><rect x="4" y="4" width="16" height="16" rx="2" /><path d="m8.5 12 2.5 2.5 4.5-5" /></> },
  star: { size: 20, shape: <path d="M12 3.5l2.6 5.3 5.9.9-4.25 4.15 1 5.85L12 16.9l-5.25 2.8 1-5.85L3.5 9.7l5.9-.9L12 3.5z" /> },
  clock: { size: 20, shape: <><circle cx="12" cy="12" r="8.5" /><path d="M12 7.5V12l3 2" /></> },
  close: { size: 16, shape: <path d="M6 6l12 12M18 6 6 18" /> },
  down: { size: 16, shape: <path d="m6 9 6 6 6-6" /> },
  up: { size: 16, shape: <path d="m6 15 6-6 6 6" /> },
}

export function SidebarIcon({ name }: { name: keyof typeof ICONS }) {
  const { size, shape } = ICONS[name]
  return (
    <svg className={styles.icon} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      {shape}
    </svg>
  )
}
