// 로그아웃 확인 창(MEG-322, 캔버스 Version 175 F4-4c-logout-drafts-pc/-m).
// 이 브라우저에 저장하지 않은 노트 초안이 있을 때만 연다. 로그아웃하면 초안을 모두 지운다(2026-12-02 결정).
// Esc·배경 누르기·「취소」로 닫으면 로그아웃하지 않는다.
import { useEffect, useId, useRef } from 'react'
import { Button } from '../components/index.ts'
import styles from './AccountMenu.module.css'

const LOGOUT_DRAFT_MESSAGES = {
  title: '저장하지 않은 노트 초안이 있어요',
  body: (count: number) => `로그아웃하면 이 브라우저에 보관한 초안 ${count}개가 모두 지워져요.`,
  newNote: '새 노트(아직 저장하지 않음)',
  untitled: '제목 없는 노트',
  help: '남기려면 「취소」를 누르고 그 노트를 열어 저장해 주세요. 새 노트 초안은 「새 노트」를 열면 되살릴 수 있어요.',
  confirm: '초안 지우고 로그아웃',
  cancel: '취소',
} as const

type Props = {
  drafts: { key: string; title: string; isNew: boolean }[]
  onConfirm: () => void
  onCancel: () => void
}

export function LogoutDraftsDialog({ drafts, onConfirm, onCancel }: Props) {
  const ref = useRef<HTMLDialogElement>(null)
  const cancelRef = useRef<HTMLButtonElement>(null)
  const titleId = useId()
  const bodyId = useId()

  useEffect(() => {
    const dialog = ref.current
    if (dialog && !dialog.open) dialog.showModal()
    cancelRef.current?.focus()
    return () => {
      if (dialog?.open) dialog.close()
    }
  }, [])

  return (
    <dialog
      ref={ref}
      className={styles.dialog}
      aria-labelledby={titleId}
      aria-describedby={bodyId}
      onCancel={(event) => {
        event.preventDefault()
        onCancel()
      }}
      onClick={(event) => {
        // 창 바깥(배경)을 누르면 닫는다. 창 안을 누르면 target이 창 안의 요소다.
        if (event.target === ref.current) onCancel()
      }}
    >
      <div className={styles.dialogInner}>
        <h2 id={titleId} className={styles.dialogTitle}>
          {LOGOUT_DRAFT_MESSAGES.title}
        </h2>
        <p id={bodyId} className={styles.dialogBody}>
          {LOGOUT_DRAFT_MESSAGES.body(drafts.length)}
        </p>
        <ul className={styles.dialogList}>
          {drafts.map((draft) => (
            <li key={draft.key}>
              {draft.isNew ? LOGOUT_DRAFT_MESSAGES.newNote : draft.title || LOGOUT_DRAFT_MESSAGES.untitled}
            </li>
          ))}
        </ul>
        <p className={styles.dialogHelp}>{LOGOUT_DRAFT_MESSAGES.help}</p>
        <div className={styles.dialogActions}>
          <Button onClick={onConfirm}>{LOGOUT_DRAFT_MESSAGES.confirm}</Button>
          <Button ref={cancelRef} variant="primary" onClick={onCancel}>
            {LOGOUT_DRAFT_MESSAGES.cancel}
          </Button>
        </div>
      </div>
    </dialog>
  )
}
