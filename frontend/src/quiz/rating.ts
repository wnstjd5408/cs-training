import type { QuizRating } from '../api/types.ts'

export const RATINGS: { value: QuizRating; label: string; when: string }[] = [
  { value: 'can_explain', label: '설명할 수 있어요', when: '다시 나오지 않아요' },
  { value: 'confused', label: '헷갈려요', when: '5일 뒤부터 다시 나와요' },
  { value: 'review_again', label: '다시 볼래요', when: '2일 뒤부터 다시 나와요' },
]
export const ratingLabel = (rating: QuizRating) => RATINGS.find((each) => each.value === rating)!.label

// 'YYYY-MM-DD'를 '1월 3일'로. 서버가 한국 날짜로 주므로 시간대를 바꾸지 않는다.
export function monthDay(date: string): string {
  const [, month, day] = date.split('-').map(Number)
  return `${month}월 ${day}일`
}

// 다시 볼 문제의 설명 한 줄. 고른 결과가 없으면 고르지 않고 넘긴 것이다.
export const reviewLine = (rating: QuizRating | null, next: string) => `${rating ? ratingLabel(rating) : '고르지 않고 넘겼어요'} · ${monthDay(next)}부터 다시 나와요`
