import { useCallback, useSyncExternalStore } from 'react'

// 주어진 미디어 쿼리가 맞는지. 창 크기를 바꾸면 다시 그린다(useWideLayout과 같은 방식, 기준만 칸마다 다르다).
export function useMatches(query: string): boolean {
  const subscribe = useCallback(
    (callback: () => void) => {
      const list = window.matchMedia(query)
      list.addEventListener('change', callback)
      return () => list.removeEventListener('change', callback)
    },
    [query],
  )
  return useSyncExternalStore(subscribe, () => window.matchMedia(query).matches, () => false)
}
