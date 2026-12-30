// 초안 되살리기 창(MEG-322, 캔버스 Version 175 F5-1b-v3-draft-*·F5-1d-v3-new-draft-pc).
// 반드시 둘 중 하나를 고른다: Esc·배경 누르기로 닫지 않는다(고르기 전 자동 보관이 찾은 초안을 덮지 않게, 2026-12-02 결정).
import { useEffect, useId, useRef } from 'react'
import { Button } from '../../components/index.ts'
import styles from './Notes.module.css'

type NoteDraftDialogProps = {
  title: string
  when: string
  // 초안을 보관한 뒤 서버의 노트가 바뀌었으면 안내를 더한다(새 노트에는 없다).
  changed: string | null
  resumeLabel: string
  discardLabel: string
  onResume: () => void
  onDiscard: () => void
}

export function NoteDraftDialog({ title, when, changed, resumeLabel, discardLabel, onResume, onDiscard }: NoteDraftDialogProps) {
  const ref = useRef<HTMLDialogElement>(null)
  const resumeRef = useRef<HTMLButtonElement>(null)
  const titleId = useId()

  useEffect(() => {
    const dialog = ref.current
    if (dialog && !dialog.open) dialog.showModal()
    resumeRef.current?.focus()
    return () => {
      if (dialog?.open) dialog.close()
    }
  }, [])

  return (
    <dialog
      ref={ref}
      className={styles.dialog}
      aria-labelledby={titleId}
      onCancel={(event) => {
        // Esc로 닫지 않는다. 둘 중 하나를 골라야 한다.
        event.preventDefault()
      }}
      onClose={() => {
        // 브라우저가 막기를 무시하고 닫을 수 있다(Chromium은 Esc를 연달아 두 번 누르면 cancel을 건너뛴다).
        // 고르기 전이면 다시 연다. 고르고 나서 화면에서 빠질 때는 ref가 비어 있어 다시 열지 않는다.
        const dialog = ref.current
        if (dialog && !dialog.open) dialog.showModal()
      }}
    >
      <h2 id={titleId} className={styles.dialogTitle}>
        {title}
      </h2>
      <p className={styles.dialogBody}>{when}</p>
      {changed ? <p className={styles.dialogBody}>{changed}</p> : null}
      <div className={styles.row}>
        <Button onClick={onDiscard}>{discardLabel}</Button>
        <Button ref={resumeRef} variant="primary" onClick={onResume}>
          {resumeLabel}
        </Button>
      </div>
    </dialog>
  )
}
