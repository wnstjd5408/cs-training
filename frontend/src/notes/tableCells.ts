// 표의 칸과 열 너비를 읽는 규칙(MEG-434, PRD v0.4 4.6절·R20). 학습자 화면과 운영자 편집기가 함께 쓴다.

// 가장 좁은 열(px). 모든 열에 이만큼 줄 수 없으면 표 안에서만 가로로 움직인다.
export const MIN_COLUMN = 96
// 학습자 본문의 최대 폭(NoteBody.module.css). 비율을 이 폭에서 맞춘다.
const BODY_WIDTH = 640

// 표 칸 안에서 줄바꿈으로 그리는 HTML은 <br> 하나뿐이다. 다른 HTML은 글자 그대로 보인다.
export const isBreak = (html: string) => /^<br\s*\/?>$/i.test(html)

// 구분 줄의 열마다 `-`가 몇 개인지. 개수가 모두 같으면 너비를 정하지 않은 표라 null이다.
export function dashCounts(rule: string): number[] | null {
  const counts = rule.replace(/^[>\s]*\|?|\|?\s*$/g, '').split('|').map((cell) => cell.split('-').length - 1)
  return counts.length < 2 || counts.some((count) => count === 0) || counts.every((count) => count === counts[0]) ? null : counts
}

// 비율(합이 1이 아니어도 된다)을 너비 width인 표에 맞춘다. 가장 좁은 열을 지키고, 모자란 만큼은 넓은 열들이 비율대로 낸다.
export function fitShares(weights: readonly number[], width: number): number[] {
  const min = Math.min(1 / weights.length, MIN_COLUMN / width)
  const fixed = new Set<number>()
  for (;;) {
    const rest = weights.reduce((sum, weight, i) => (fixed.has(i) ? sum : sum + weight), 0)
    const room = 1 - fixed.size * min
    const shares = weights.map((weight, i) => (fixed.has(i) ? min : (weight / rest) * room))
    const narrow = shares.findIndex((share, i) => !fixed.has(i) && share < min - 1e-9)
    if (narrow < 0) return shares
    fixed.add(narrow)
  }
}

// 학습자 화면의 열 너비(%)와 표의 최소 폭(px). 본문이 640px보다 좁아도 96px보다 좁은 열이 생기지 않는다.
export function columnWidths(rule: string): { shares: number[]; minWidth: number } | null {
  const counts = dashCounts(rule)
  if (!counts) return null
  const shares = fitShares(counts, Math.max(BODY_WIDTH, counts.length * MIN_COLUMN))
  return { shares, minWidth: Math.ceil(MIN_COLUMN / Math.min(...shares)) }
}
