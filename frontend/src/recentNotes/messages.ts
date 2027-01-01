// 최근 본 노트 문구(캔버스 F1-2 최근 본 노트, MEG-412).
import { FAVORITE_MESSAGES } from '../favorites/messages.ts'
import type { RecentFailure } from './recentNotes.ts'

export const RECENT_MESSAGES = {
  title: '최근 본 노트',
  loading: '최근 본 노트를 불러오는 중이에요',
  empty: '최근 본 노트가 없어요',
  emptyOnList: '노트를 읽으면 여기에 모여요.',
  emptyOnNote: '다른 노트를 읽으면 여기에 모여요.',
  errors: {
    failed: '최근 본 노트를 불러오지 못했어요',
    rate_limited: FAVORITE_MESSAGES.errors.rate_limited,
  } satisfies Record<RecentFailure, string>,
  retry: FAVORITE_MESSAGES.retry,
  more: (count: number) => `${count}개 더 보기`,
  remove: '기록 지우기',
  removeNote: (title: string) => `${title} 기록 지우기`,
  removed: '기록을 지웠어요',
  removeFailed: '기록을 지우지 못했어요',
}
