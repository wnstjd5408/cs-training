// 화면을 옮길 때 "어디서 왔는지"를 라우터 location.state의 from으로 넘긴다(내 정보의 돌아가기, 로그인 뒤 돌아가기).
export type FromState = { from: string }

// from이 앱 안 경로일 때만 돌려준다. '//주소'와 '/\주소'는 브라우저가 다른 사이트로 읽으므로 주소로 풀어 출처까지 비교한다.
export function readFromPath(state: unknown): string | null {
  const from = (state as { from?: unknown } | null)?.from
  if (typeof from !== 'string' || !from.startsWith('/')) return null
  try {
    return new URL(from, window.location.origin).origin === window.location.origin ? from : null
  } catch {
    return null
  }
}
