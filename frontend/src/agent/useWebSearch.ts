// '웹도 함께 찾기'를 지금 쓸 수 있는지(E34, MEG-390). 패널을 열 때와 + 메뉴를 열 때, 질문 하나가 끝날 때 다시 묻는다.
// 처음부터 답을 받지 못하면(404: 서버에 아직 없음, 네트워크 등) null이고, 화면은 + 버튼 없이 지금까지와 똑같이 동작한다.
import { useCallback, useEffect, useRef, useState } from 'react'
import { isApiError } from '../api/client.ts'
import { readWebSearchStatus } from './api.ts'
import type { WebLimitReason } from './agentUi.ts'
import type { WebSearchStatus } from './types.ts'

// afterTurn: 이 상태를 물을 때 마지막으로 끝나 있던 턴. 그 턴 안내의 '오늘 N번 남았어요'에만 남은 횟수를 쓴다(앞선 숫자를 보이지 않게).
export type WebSearch = { status: WebSearchStatus; afterTurn: string | null }

// + 버튼을 그릴 수 있는 상태인가. 서버가 껐거나(unavailable) 모르는 모양이면 그리지 않는다.
function usable(status: WebSearchStatus): boolean {
  return status?.available === true || webLimitOf(status) !== null
}

export function webLimitOf(status: WebSearchStatus | null | undefined): WebLimitReason | null {
  if (!status || status.available !== false) return null
  return status.reason === 'daily_limit' || status.reason === 'monthly_limit' ? status.reason : null
}

// source는 대화를 가진 객체(controller)다. 대화 주인이 바뀌면(다른 노트, 다시 로그인) 앞의 상태를 버리고 다시 묻는다.
// onLost: 웹을 더 쓸 수 없게 됐다. 한도면 그 까닭을, 기능이 사라졌으면(unavailable·404·로그인 끊김) null을 준다.
export function useWebSearch(source: object, enabled: boolean, onLost: (reason: WebLimitReason | null) => void): {
  web: WebSearch | null
  refresh: (afterTurn: string | null) => void
} {
  const [held, setHeld] = useState<{ source: object; web: WebSearch } | null>(null)
  const last = useRef(0)
  const latest = useRef({ onLost, source })
  useEffect(() => {
    latest.current = { onLost, source }
  })
  const refresh = useCallback((afterTurn: string | null) => {
    // 앞 대화의 질문이 뒤늦게 끝나며 부른 것이면 버린다. 지금 대화가 받을 상태를 밀어내지 않게 한다.
    if (latest.current.source !== source) return
    last.current += 1
    const at = last.current
    readWebSearchStatus().then(
      (status) => {
        if (last.current !== at) return
        setHeld(usable(status) ? { source, web: { status, afterTurn } } : null)
        const limit = webLimitOf(status)
        if (limit) latest.current.onLost(limit)
        else if (!usable(status)) latest.current.onLost(null)
      },
      (error: unknown) => {
        // 이미 아는 상태가 있으면 잠깐의 실패로 스위치를 없애지 않는다. 기능이 사라졌거나(404) 세션이 끝났으면 버린다.
        if (last.current === at && (isApiError(error, 'not_found') || isApiError(error, 'login_required'))) {
          setHeld(null)
          latest.current.onLost(null)
        }
      },
    )
  }, [source])
  useEffect(() => {
    if (!enabled) return
    refresh(null)
    return () => { last.current += 1 }
  }, [enabled, refresh])
  return { web: enabled && held?.source === source ? held.web : null, refresh }
}
