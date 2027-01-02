// 목업 v0.2에서 쓴 아이콘. 글자 라벨은 버튼의 aria-label이 맡으므로 아이콘 자체는 스크린 리더에서 숨긴다.
const common = {
  width: 22,
  height: 22,
  viewBox: '0 0 24 24',
  stroke: 'currentColor',
  strokeWidth: 2,
  'aria-hidden': true,
} as const

// 계정(사람)
export function AccountIcon() {
  return (
    <svg {...common} fill="none" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="12" cy="8" r="4" />
      <path d="M4 21c0-4.4 3.6-8 8-8s8 3.6 8 8" />
    </svg>
  )
}

// 운영자 계정(모자를 쓴 사람, 캔버스 K-6)
export function OperatorAccountIcon() {
  return (
    <svg {...common} fill="none" strokeLinecap="round" strokeLinejoin="round">
      <path d="M7.5 7.5 5 4.8C7 3 9.4 2 12 2s5 1 7 2.8l-2.5 2.7z" fill="currentColor" />
      <path d="M6.5 10c3.4-1.3 7.6-1.3 11 0" />
      <path d="M8 10v.5a4 4 0 0 0 8 0V10" />
      <path d="M4 22c0-3.9 3.6-6 8-6s8 2.1 8 6" />
    </svg>
  )
}

// 즐겨찾기(별). filled가 true면 별 전체가 노란색이고, 아니면 글자색 선으로만 그린다.
// 선도 같은 노란색으로 그어 테두리는 보이지 않고 크기는 빈 별과 같다. 먹색으로 채운 바탕에 놓으면 onInk를 준다.
export function StarIcon({ filled = false, onInk = false, size = 22 }: { filled?: boolean; onInk?: boolean; size?: number }) {
  const yellow = onInk ? 'var(--favorite-on-ink)' : 'var(--favorite)'
  return (
    <svg {...common} width={size} height={size} {...(filled ? { fill: yellow, stroke: yellow } : { fill: 'none' })} strokeLinejoin="round">
      <path d="M12 3.5l2.6 5.3 5.9.9-4.25 4.15 1 5.85L12 16.9l-5.25 2.8 1-5.85L3.5 9.7l5.9-.9L12 3.5z" />
    </svg>
  )
}

// 웹(지구본). 크기는 쓰는 자리마다 다르다(CS Agent F6-24).
export function GlobeIcon({ size }: { size: number }) {
  return (
    <svg {...common} width={size} height={size} fill="none" strokeLinecap="round" style={{ flexShrink: 0 }}>
      <circle cx="12" cy="12" r="9" />
      <path d="M3 12h18M12 3c2.5 2.6 3.8 5.6 3.8 9s-1.3 6.4-3.8 9c-2.5-2.6-3.8-5.6-3.8-9S9.500 5.600 12 3z" />
    </svg>
  )
}

// 전체 보기(바깥으로 펼침)
export function ExpandIcon() {
  return (
    <svg {...common} fill="none" strokeLinecap="round" strokeLinejoin="round">
      <path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7" />
    </svg>
  )
}

// 이전·다음(꺾쇠). 옆에 글자를 함께 쓴다.
export function ChevronIcon({ to }: { to: 'left' | 'right' }) {
  return (
    <svg {...common} width={18} height={18} fill="none" strokeLinecap="round" strokeLinejoin="round">
      <path d={to === 'left' ? 'M15 18l-6-6 6-6' : 'M9 18l6-6-6-6'} />
    </svg>
  )
}
