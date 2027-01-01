import { useEffect, useRef, useState } from 'react'
import { useAuth } from '../auth/useAuth.ts'
import { useSession } from '../auth/useSession.ts'
import { recordRecentNote } from './recentNotes.ts'

// 본문이 화면에 뜬 노트를 기록한다(E38). noteId는 본문이 뜨기 전이면 null이다.
// 로그인 확인이 끝났고 비로그인이 아닐 때 세션마다 한 번만 보낸다. 같은 화면에서 노트를 다시 불러와도 다시 보내지 않는다.
export function useRecordRecentNote(noteId: number | null): void {
  const auth = useAuth()
  const session = useSession()
  // 로그아웃하면 세션 번호가 로그인 상태(E03)보다 먼저 바뀐다. 새 상태를 읽을 때까지 이전 사용자의 역할로 보내지 않는다.
  const [seen, setSeen] = useState<{ session: number; outdated: typeof auth | null }>({ session, outdated: null })
  if (seen.session !== session) setSeen({ session, outdated: auth })
  const ready = auth.status === 'ready' && auth.role !== 'visitor' && seen.outdated !== auth
  const sentIn = useRef<number | null>(null)
  useEffect(() => {
    if (noteId === null || !ready || sentIn.current === session) return
    sentIn.current = session
    recordRecentNote(noteId)
  }, [noteId, ready, session])
}
