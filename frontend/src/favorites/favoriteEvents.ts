// 즐겨찾기 저장(E08)의 결과를 목록 화면에 알린다. 설명을 닫은 뒤에 끝난 저장도 목록에 반영해야 해서 설명 시트와 따로 둔다.
//  - saved: 저장됐다. favorited는 저장된 상태다
//  - uncertain: 응답을 받지 못했거나 서버 오류거나 용어가 없다. 서버 상태가 화면과 다를 수 있다
//  - login_required: 로그인이 풀렸다
export type FavoriteEvent =
  | { kind: 'saved'; termId: number; favorited: boolean }
  | { kind: 'uncertain' }
  | { kind: 'login_required' }

const listeners = new Set<(event: FavoriteEvent) => void>()

export function notifyFavorite(event: FavoriteEvent): void {
  for (const listener of [...listeners]) listener(event)
}

export function subscribeFavorite(listener: (event: FavoriteEvent) => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
