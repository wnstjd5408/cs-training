// 노트 읽기 화면 사이드바의 과목(MEG-393). 과목만 주는 API가 없어 노트 목록(E04) 응답의 subjects만 쓴다.
//  - 노트를 옮길 때마다 부르지 않도록 받은 과목을 잠시 메모리에 둔다. 로그인 상태나 역할이 바뀌면 쓰지 않는다(운영자의 과목이 다른 사용자에게 남지 않게).
//  - 실패하면 알리지 않고 빈 목록을 돌려준다. 사이드바에는 '전체'만 남고 노트는 그대로 읽을 수 있다. 다음 노트에서 다시 부른다.
import { useEffect, useState } from 'react'
import { apiFetch } from '../api/client.ts'
import type { NoteListResponse } from '../api/types.ts'
import { useAuth } from '../auth/useAuth.ts'
import { useSession } from '../auth/useSession.ts'

type Subjects = NoteListResponse['subjects']

const FRESH_MS = 5 * 60 * 1000
const NONE: Subjects = []

let cache: { owner: string; subjects: Subjects; at: number } | null = null

export function useSidebarSubjects(enabled: boolean): Subjects {
  const auth = useAuth()
  const session = useSession()
  const owner = `${session}:${auth.role}`
  const ready = enabled && auth.status !== 'loading'
  const [loaded, setLoaded] = useState(cache)

  useEffect(() => {
    if (!ready || (cache?.owner === owner && Date.now() - cache.at < FRESH_MS)) return
    const controller = new AbortController()
    apiFetch<NoteListResponse>('/api/notes', { signal: controller.signal }).then((data) => {
      if (controller.signal.aborted) return
      cache = { owner, subjects: data.subjects, at: Date.now() }
      setLoaded(cache)
    }).catch(() => {})
    return () => controller.abort()
  }, [ready, owner])

  return loaded?.owner === owner ? loaded.subjects : NONE
}
