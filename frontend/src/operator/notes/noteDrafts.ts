// 노트 편집 초안(MEG-322). 저장하지 않은 제목·학습일·본문을 이 브라우저(localStorage)에 노트별로 보관한다.
// 서버에는 보내지 않는다. 저장에 성공하거나 「버리기」·「다시 불러오기」를 누르면 지우고, 로그아웃할 때 모두 지운다.
// 브라우저 저장소를 쓸 수 없으면(사생활 보호 모드, 용량 초과 등) 조용히 건너뛴다. 초안은 편의 기능이라 편집을 막지 않는다.

export type NoteDraft = {
  title: string
  studiedOn: string
  body: string
  // 초안을 만들 때 열어 둔 서버 노트의 revision. 새 노트는 null이다. 서버 노트가 바뀌었는지 알리는 데 쓴다.
  revision: number | null
  // 보관한 시각(ISO 8601)
  savedAt: string
}

const PREFIX = 'cs-training:note-draft:'

// 로그아웃으로 초안을 모두 지운 뒤에는, 닫히는 편집 화면이 마지막 입력을 다시 보관하지 않게 막는다.
// 편집 화면이 새로 열리면(allowDrafts) 다시 보관한다.
let blocked = false

export function allowDrafts(): void {
  blocked = false
}

// 열려 있는 편집 화면이 1초를 기다리는 입력을 바로 보관하는 함수. 로그아웃 확인 전에 부른다.
let flusher: (() => void) | null = null

export function registerDraftFlush(flush: () => void): () => void {
  flusher = flush
  return () => {
    if (flusher === flush) flusher = null
  }
}

export function flushDrafts(): void {
  flusher?.()
}

const keyOf = (noteId: number | null) => PREFIX + (noteId === null ? 'new' : String(noteId))

function isDraft(value: unknown): value is NoteDraft {
  if (typeof value !== 'object' || value === null) return false
  const draft = value as Record<string, unknown>
  return (
    typeof draft.title === 'string' &&
    typeof draft.studiedOn === 'string' &&
    typeof draft.body === 'string' &&
    (draft.revision === null || typeof draft.revision === 'number') &&
    typeof draft.savedAt === 'string'
  )
}

export function readDraft(noteId: number | null): NoteDraft | null {
  try {
    const raw = window.localStorage.getItem(keyOf(noteId))
    if (raw === null) return null
    const parsed: unknown = JSON.parse(raw)
    return isDraft(parsed) ? parsed : null
  } catch {
    return null
  }
}

// 보관에 성공하면 true를 돌려준다(상태 문구에 「초안 보관됨」을 보일지 정한다).
export function writeDraft(noteId: number | null, draft: NoteDraft): boolean {
  if (blocked) return false
  try {
    window.localStorage.setItem(keyOf(noteId), JSON.stringify(draft))
    return true
  } catch {
    return false
  }
}

export function removeDraft(noteId: number | null): void {
  try {
    window.localStorage.removeItem(keyOf(noteId))
  } catch {
    // 저장소를 쓸 수 없으면 지울 것도 없다.
  }
}

function draftKeys(): string[] {
  try {
    const keys: string[] = []
    for (let index = 0; index < window.localStorage.length; index += 1) {
      const key = window.localStorage.key(index)
      if (key?.startsWith(PREFIX)) keys.push(key)
    }
    return keys
  } catch {
    return []
  }
}

// 로그아웃 확인 창에 보일 초안 목록(MEG-322, 캔버스 F4-4c-logout-drafts-*). isNew는 아직 저장하지 않은 새 노트다.
// 읽을 수 없는 초안도 지울 대상이라 목록에 넣는다(제목은 빈 문자열).
export function listDrafts(): { key: string; title: string; isNew: boolean }[] {
  return draftKeys()
    .map((key) => {
      let title = ''
      try {
        const parsed: unknown = JSON.parse(window.localStorage.getItem(key) ?? 'null')
        if (isDraft(parsed)) title = parsed.title.trim()
      } catch {
        // 제목 없이 넣는다.
      }
      return { key, title, isNew: key === PREFIX + 'new' }
    })
    .sort((a, b) => Number(a.isNew) - Number(b.isNew))
}

// 로그아웃할 때 이 브라우저의 초안을 모두 지운다(공용 PC에서 다음 사람이 보지 않게, 2026-12-02 결정).
export function clearAllDrafts(): void {
  blocked = true
  for (const key of draftKeys()) {
    try {
      window.localStorage.removeItem(key)
    } catch {
      // 다음 키로 넘어간다.
    }
  }
}
