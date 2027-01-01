// F4-4 계정 메뉴(MEG-65). 헤더 오른쪽의 사람 아이콘을 누르면 "내 정보"와 "로그아웃"이 아래로 열린다.
// 운영자는 모자를 쓴 아이콘을 보고, 메뉴 맨 위에서 운영자 화면과 노트 목록을 오간다(F4-6, MEG-400).
// 로그인한 사용자(member·operator)에게만 보여 준다. 로그인 여부로 이 메뉴와 로그인 버튼 중 무엇을 둘지는 화면이 정한다.
import { useEffect, useRef, useState } from 'react'
import type { KeyboardEvent, MouseEvent } from 'react'
import { Link, useLocation, useNavigate } from 'react-router'
import { IconButton } from '../components/IconButton.tsx'
import { AccountIcon, OperatorAccountIcon } from '../components/icons.tsx'
import { cx } from '../components/cx.ts'
import { isPlainClick } from '../components/isPlainClick.ts'
import { markExplicitLogout } from '../auth/logoutIntent.ts'
import { useAuth } from '../auth/useAuth.ts'
import { clearAllDrafts, flushDrafts, listDrafts } from '../operator/notes/noteDrafts.ts'
import { operatorPaths, userPaths } from '../routes/paths.ts'
import { LogoutDraftsDialog } from './LogoutDraftsDialog.tsx'
import { checkLoggedOut, logout } from './logout.ts'
import styles from './AccountMenu.module.css'

// 로그아웃 안내. 목업에 화면이 없어 모두 임시 문구다(문구 미정, 확정되면 이 한 곳만 고친다).
const MESSAGES = {
  // E02가 실패했거나, 성공했는데 아직 로그인 상태로 읽혔다. 로그아웃이 안 된 것이다. 다시 누르면 E02부터 다시 한다.
  failed: '로그아웃하지 못했어요. 잠시 뒤에 다시 시도해 주세요.',
  // E02는 성공했지만 E03을 받지 못했다. 이미 로그아웃됐을 수 있어 단정하지 않는다. 다시 확인하면 E03만 다시 읽는다.
  unconfirmed: '로그아웃했는지 확인하지 못했어요. 다시 확인해 주세요.',
  logout: '로그아웃',
  recheck: '로그아웃 여부 다시 확인',
} as const

// failed: 로그아웃이 안 됨, unconfirmed: 로그아웃했는지 확인하지 못함
type Failure = 'failed' | 'unconfirmed'

// 메뉴가 놓인 곳마다 "내 정보"가 여는 화면과 운영자에게 보이는 첫 항목이 다르다.
const AREAS = {
  user: { myInfo: userPaths.myInfo, first: { label: '운영자 메뉴', to: operatorPaths.home } },
  operator: { myInfo: operatorPaths.myInfo, first: { label: '노트 목록 보기', to: userPaths.noteList } },
} as const

// 로그인한 사용자에게만 계정 메뉴를 그린다. 방문자용 버튼이 따로 없는 화면(내 정보, 가이드)이 쓴다.
export function SignedInAccountMenu() {
  const { status, role } = useAuth()
  return status === 'ready' && role !== 'visitor' ? <AccountMenu /> : null
}

export function AccountMenu({ area = 'user' }: { area?: keyof typeof AREAS } = {}) {
  const navigate = useNavigate()
  const location = useLocation()
  const { apply, role } = useAuth()
  const isOperator = role === 'operator'
  const { myInfo, first } = AREAS[area]
  const onMyInfo = location.pathname === myInfo
  const rootRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<Failure | null>(null)
  // 로그아웃 확인 창에 보일 초안 목록. null이면 창이 닫혀 있다(MEG-322).
  const [drafts, setDrafts] = useState<ReturnType<typeof listDrafts> | null>(null)
  // 확인 창을 취소로 닫으면 포커스를 「내 계정」 버튼으로 돌린다. 창이 닫히며(dialog.close) 포커스를 옮긴 뒤에 해야 해서 효과에서 한다.
  const refocusRef = useRef(false)
  useEffect(() => {
    if (drafts === null && refocusRef.current) {
      refocusRef.current = false
      triggerRef.current?.focus()
    }
  }, [drafts])

  const items = () => Array.from(menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])

  // 열리면 첫 항목으로 포커스를 옮긴다(ARIA 메뉴 버튼 패턴).
  useEffect(() => {
    if (open) items()[0]?.focus()
  }, [open])

  // 메뉴 바깥을 누르면 닫는다. 포커스는 누른 곳이 가져간다.
  useEffect(() => {
    if (!open) return
    const close = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false)
    }
    document.addEventListener('pointerdown', close)
    return () => document.removeEventListener('pointerdown', close)
  }, [open])

  function closeAndFocusTrigger() {
    setOpen(false)
    triggerRef.current?.focus()
  }

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const list = items()
    const index = list.indexOf(document.activeElement as HTMLElement)
    switch (event.key) {
      case 'Escape':
        event.preventDefault()
        closeAndFocusTrigger()
        break
      case 'ArrowDown':
        event.preventDefault()
        list[(index + 1) % list.length]?.focus()
        break
      case 'ArrowUp':
        event.preventDefault()
        list[(index - 1 + list.length) % list.length]?.focus()
        break
      case 'Home':
        event.preventDefault()
        list[0]?.focus()
        break
      case 'End':
        event.preventDefault()
        list[list.length - 1]?.focus()
        break
      case 'Tab':
        // 다음 요소로 포커스가 옮겨 가므로 메뉴만 닫는다.
        setOpen(false)
        break
    }
  }

  function handleMyInfo(event: MouseEvent) {
    if (!onMyInfo || !isPlainClick(event)) return setOpen(false)
    // 이미 내 정보에 있다. 다시 이동하면 "돌아가기"가 내 정보 자신을 가리키므로 메뉴만 닫는다.
    event.preventDefault()
    closeAndFocusTrigger()
  }

  // 공용 PC에서 다음 사람이 보지 않게 로그아웃하면 초안을 지운다. 초안이 있으면 확인 창으로 먼저 묻는다.
  function handleLogout() {
    if (busy) return
    if (failure !== 'unconfirmed') {
      // 편집 화면이 아직 보관하지 않은 마지막 입력(1초 대기 중)도 목록에 넣는다.
      flushDrafts()
      const found = listDrafts()
      if (found.length > 0) {
        setOpen(false)
        setDrafts(found)
        return
      }
    }
    void runLogout()
  }

  async function runLogout() {
    // 한 번에 한 요청만 보낸다.
    if (busy) return
    setBusy(true)
    setFailure(null)
    try {
      // E02는 이미 성공했고 확인만 못 한 경우에는 E02를 다시 보내지 않고 E03만 다시 읽는다.
      if (failure !== 'unconfirmed') await logout()
    } catch {
      setFailure('failed')
      setBusy(false)
      return
    }
    const check = await checkLoggedOut()
    if (check.result === 'logged_out') {
      // 방문자로 확인된 상태를 그대로 전역에 반영하고 이동한다. E03을 한 번 더 부르지 않는다(두 번째 조회가 실패해 확인된 상태를 오류로 덮어쓰지 않게).
      // 직접 한 로그아웃임을 표시한다. 운영자 화면이 세션 만료와 구분해 안내 팝업을 띄울지 정한다.
      markExplicitLogout()
      clearAllDrafts()
      apply(check.state)
      setOpen(false)
      navigate(userPaths.noteList, { replace: true })
      return
    }
    setFailure(check.result === 'unknown' ? 'unconfirmed' : 'failed')
    setBusy(false)
    // 확인 창에서 시작했으면 메뉴가 닫혀 있다. 실패 안내가 보이게 메뉴를 다시 연다.
    setOpen(true)
  }

  return (
    <div ref={rootRef} className={styles.root}>
      <IconButton
        ref={triggerRef}
        label={open ? '내 계정 메뉴 닫기' : isOperator ? '내 계정(운영자)' : '내 계정'}
        aria-haspopup="menu"
        aria-expanded={open}
        className={cx(open && styles.open)}
        onClick={() => setOpen((value) => !value)}
      >
        {isOperator ? <OperatorAccountIcon /> : <AccountIcon />}
      </IconButton>
      {open ? (
        <div ref={menuRef} role="menu" aria-label="내 계정" className={styles.menu} onKeyDown={handleKeyDown}>
          {isOperator ? (
            <Link role="menuitem" tabIndex={-1} to={first.to} className={styles.item} onClick={() => setOpen(false)}>
              {first.label}
            </Link>
          ) : null}
          {/* 어디서 열었는지 넘겨, 내 정보의 "돌아가기"가 그 화면으로 돌아가게 한다 */}
          <Link
            role="menuitem"
            tabIndex={-1}
            to={myInfo}
            state={{ from: location.pathname }}
            aria-current={onMyInfo ? 'page' : undefined}
            className={styles.item}
            onClick={handleMyInfo}
          >
            내 정보
          </Link>
          <button
            type="button"
            role="menuitem"
            tabIndex={-1}
            aria-disabled={busy ? 'true' : undefined}
            className={styles.item}
            onClick={handleLogout}
          >
            {failure === 'unconfirmed' ? MESSAGES.recheck : MESSAGES.logout}
          </button>
          {failure ? (
            <p role="alert" className={styles.failed}>
              {MESSAGES[failure]}
            </p>
          ) : null}
        </div>
      ) : null}
      {drafts ? (
        <LogoutDraftsDialog
          drafts={drafts}
          onConfirm={() => {
            setDrafts(null)
            void runLogout()
          }}
          onCancel={() => {
            refocusRef.current = true
            setDrafts(null)
          }}
        />
      ) : null}
    </div>
  )
}
