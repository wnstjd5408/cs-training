import { isApiError } from '../api/client.ts'

// 즐겨찾기 저장(용어 E08, 노트 E36)의 결과를 목록 화면에 알린다. 설명을 닫은 뒤에 끝난 저장도 목록에 반영해야 해서 설명 시트와 따로 둔다.
//  - saved, note_saved: 용어나 노트가 저장됐다. favorited는 저장된 상태다
//  - uncertain: 응답을 받지 못했거나 서버 오류거나 용어나 노트가 없다. 서버 상태가 화면과 다를 수 있다
//  - login_required: 로그인이 풀렸다
export type FavoriteEvent =
  | { kind: 'saved'; termId: number; favorited: boolean }
  | { kind: 'note_saved'; noteId: number; favorited: boolean }
  | { kind: 'uncertain' }
  | { kind: 'login_required' }

// 저장된 뒤에도 날 수 있거나, 대상이 없어진 실패인지
export const isUncertainFailure = (error: unknown) => !isApiError(error) || error.status < 400 || error.status >= 500 || error.status === 404

const listeners = new Set<(event: FavoriteEvent) => void>()

export function notifyFavorite(event: FavoriteEvent): void {
  for (const listener of [...listeners]) listener(event)
}

export function subscribeFavorite(listener: (event: FavoriteEvent) => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
