import { useRef, useState } from 'react'
import { useSession } from '../auth/useSession.ts'
import { StarIcon } from '../components/icons.tsx'
import { ignoreHeldEnter } from './ignoreHeldEnter.ts'
import { FAVORITE_MESSAGES as M } from './messages.ts'
import { saveNoteFavorite, useNoteFavorite } from './noteFavorites.ts'
import styles from './NoteStar.module.css'

type NoteStarProps = {
  noteId: number
  // 비로그인이면 요청을 보내지 않고 로그인 안내만 연다.
  visitor: boolean
  onLoginRequired: (button: HTMLElement) => void
}

// 노트 읽기 상단의 별(캔버스 F1-2 노트 즐겨찾기, MEG-421). 응답을 받은 뒤에만 모양이 바뀐다.
export function NoteStar({ noteId, visitor, onLoginRequired }: NoteStarProps) {
  const session = useSession()
  const { favorited, pending } = useNoteFavorite(noteId)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const [failed, setFailed] = useState<{ session: number; wanted: boolean } | null>(null)
  // 세션이 바뀌었거나, 별이 누른 대로 바뀌었으면(저장은 됐고 응답만 잃은 경우) 안내를 거둔다.
  if (failed && (failed.session !== session || failed.wanted === favorited)) setFailed(null)

  async function press() {
    const button = buttonRef.current
    if (pending || !button) return
    if (visitor) return onLoginRequired(button)
    setFailed(null)
    const wanted = !favorited
    const result = await saveNoteFavorite(noteId, wanted)
    // 기다리는 사이 화면을 떠났으면 안내를 열지 않는다.
    if (!button.isConnected) return
    if (result === 'login_required') onLoginRequired(button)
    if (result === 'failed') setFailed({ session, wanted })
  }

  function close() {
    setFailed(null)
    buttonRef.current?.focus({ preventScroll: true })
  }

  return <>
    <button ref={buttonRef} type="button" className={styles.star} aria-label={M.star} title={M.star} aria-pressed={favorited}
      aria-disabled={pending || undefined} onKeyDown={ignoreHeldEnter} onClick={() => { void press() }}><StarIcon filled={favorited} /></button>
    {failed ? <div className={styles.notice} role="alert">
      <span>{failed.wanted ? M.saveFailed : M.removeFailed}</span>
      <button type="button" className={styles.close} onClick={close}>{M.close}</button>
    </div> : null}
  </>
}
