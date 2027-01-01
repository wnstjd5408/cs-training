import type { KeyboardEvent } from 'react'
import { StarIcon } from '../components/icons.tsx'
import { FAVORITE_MESSAGES as M } from './messages.ts'

type RemoveStarProps = { rowKey: string; name: string; size: number; className: string; busy: boolean; onKeyDown: (event: KeyboardEvent) => void; onPress: (pressedAt: number) => void }

// 즐겨찾기 목록의 줄마다 있는 해제 별(PRD AC-10). 누르면 확인 없이 바로 해제한다.
export function RemoveStar({ rowKey, name, size, className, busy, onKeyDown, onPress }: RemoveStarProps) {
  return (
    <button type="button" className={className} data-favorite-remove={rowKey} aria-label={M.removeItem(name)} title={M.remove}
      aria-disabled={busy || undefined} onKeyDown={onKeyDown} onClick={(event) => onPress(event.timeStamp)}><StarIcon filled size={size} /></button>
  )
}
