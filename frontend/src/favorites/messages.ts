// 즐겨찾기 목록 문구(캔버스 F3-4·F3-5). 사이드바와 전체 목록이 같은 문구를 쓴다.
import type { FavoriteFailure } from './useFavorites.ts'

export const FAVORITE_MESSAGES = {
  title: '즐겨찾기',
  loading: '즐겨찾기를 불러오는 중이에요',
  empty: '아직 즐겨찾기한 용어가 없어요',
  emptyBody: '노트에서 용어를 누른 뒤 ‘즐겨찾기’를 누르면 여기에 모여요.',
  toNotes: '노트 목록 보기',
  errors: {
    failed: '즐겨찾기를 불러오지 못했어요',
    rate_limited: '요청이 많아요. 잠시 뒤에 다시 시도해 주세요.',
  } satisfies Record<FavoriteFailure, string>,
  retry: '다시 시도',
  loginTitle: '로그인이 필요해요',
  loginBody: '즐겨찾기는 로그인한 뒤에 볼 수 있어요. 계정은 운영자가 만들어 줘요.',
  login: '로그인',
  count: (count: number) => `${count}개`,
  all: (count: number) => `${count}개 모두 보기`,
  added: (date: string) => `${date} 추가`,
}
