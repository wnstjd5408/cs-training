// 즐겨찾기 문구(캔버스 F1-2·F3-4·F3-5). 노트 읽기의 별, 사이드바, 전체 목록이 함께 쓴다.
import type { FavoriteFailure } from './useFavorites.ts'

export const FAVORITE_MESSAGES = {
  title: '즐겨찾기',
  loading: '즐겨찾기를 불러오는 중이에요',
  notes: '노트',
  terms: '용어',
  emptyNotes: '아직 즐겨찾기한 노트가 없어요',
  emptyNotesBody: '노트 위쪽의 별을 누르면 여기에 모여요.',
  emptyTerms: '아직 즐겨찾기한 용어가 없어요',
  emptyTermsBody: '노트에서 용어를 누른 뒤 ‘즐겨찾기’를 누르면 여기에 모여요.',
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
  star: '이 노트 즐겨찾기',
  saveFailed: '즐겨찾기를 저장하지 못했어요',
  remove: '즐겨찾기 해제',
  removeItem: (name: string) => `${name} 즐겨찾기 해제`,
  removed: '즐겨찾기를 해제했어요',
  removeFailed: '즐겨찾기를 해제하지 못했어요',
  close: '닫기',
}
