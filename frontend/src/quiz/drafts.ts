// 오늘의 퀴즈에서 쓰던 글. 퀴즈를 다시 불러오면 문제를 새로 그리므로, 글은 화면 쪽에 두었다가 되돌린다.
// 다시 보는 문제는 다른 날에도 id가 같다. 전에 쓴 답이 먼저 보이지 않게 퀴즈 날짜까지 열쇠에 넣는다.
export type Draft = {
  writing: boolean
  draft: string
  // 답하던 꼬리 질문의 번호와 글. 다시 불러온 뒤 그 질문에 아직 답할 수 있을 때만 되돌린다.
  replySeq: number | null
  reply: string
  rejected: Record<number, string>
}

export function createDrafts() {
  const kept = new Map<string, Draft>()
  return {
    get: (key: string) => kept.get(key),
    keep: (key: string, draft: Draft) => { kept.set(key, draft) },
  }
}

export type Drafts = ReturnType<typeof createDrafts>
