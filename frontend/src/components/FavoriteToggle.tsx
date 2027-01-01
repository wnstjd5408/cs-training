import type { ComponentPropsWithRef } from 'react'
import { Button } from './Button.tsx'
import { StarIcon } from './icons.tsx'

type FavoriteToggleProps = {
  // 즐겨찾기한 상태인지. 켜지면 버튼 바탕이 먹색, 별이 노란색이 되고 aria-pressed가 true가 된다.
  pressed: boolean
  onPressedChange: (pressed: boolean) => void
} & Omit<ComponentPropsWithRef<'button'>, 'children' | 'onClick' | 'type'>

// 즐겨찾기 켜기·끄기. 별 모양만 쓰지 않고 글자 라벨을 함께 보인다(꺼짐 "즐겨찾기" 보조 버튼, 켜짐 "즐겨찾기함" 채움 버튼).
export function FavoriteToggle({ pressed, onPressedChange, ...rest }: FavoriteToggleProps) {
  // 누를 수 없을 때는 버튼 바탕이 투명해지므로(Button.module.css) 별도 페이지 바탕에 맞춘다.
  const blocked = rest.disabled || rest['aria-disabled'] === true || rest['aria-disabled'] === 'true'
  return (
    <Button variant={pressed ? 'primary' : 'outline'} aria-pressed={pressed} onClick={() => onPressedChange(!pressed)} {...rest}>
      <StarIcon filled={pressed} onInk={!blocked} />
      {pressed ? '즐겨찾기함' : '즐겨찾기'}
    </Button>
  )
}
