import { useEffect, useState } from 'react'
import { apiFetch } from '../api/client.ts'
import type { NoteReadResponse } from '../api/types.ts'
import { useAuth } from '../auth/useAuth.ts'
import { useSession } from '../auth/useSession.ts'
import { beginNoteRead, readNoteFavorite } from './noteFavorites.ts'

// 노트를 연 채 계정이 바뀌면 노트 읽기(E05)를 다시 불러 별만 맞춘다. 본문은 계정과 관계없이 같아 다시 그리지 않는다.
// readIn은 지금 본문을 부른 때의 세션 번호다.
export function useStarForSession(noteId: number | null, readIn: number | null): void {
  const auth = useAuth()
  const session = useSession()
  // 로그아웃하면 세션 번호가 로그인 상태(E03)보다 먼저 바뀐다. 새 상태를 읽을 때까지 이전 사용자의 역할로 부르지 않는다.
  const [seen, setSeen] = useState<{ session: number; outdated: typeof auth | null }>({ session, outdated: null })
  if (seen.session !== session) setSeen({ session, outdated: auth })
  const ready = auth.status === 'ready' && auth.role !== 'visitor' && seen.outdated !== auth
  useEffect(() => {
    if (noteId === null || readIn === null || readIn === session || !ready) return
    const read = beginNoteRead()
    apiFetch<NoteReadResponse>(`/api/notes/${noteId}`).then((data) => readNoteFavorite(read, noteId, data.is_favorite ?? false), () => {})
  }, [noteId, readIn, session, ready])
}
