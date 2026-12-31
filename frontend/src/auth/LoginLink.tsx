import type { ComponentProps } from 'react'
import { useLocation } from 'react-router'
import { LinkButton } from '../components/Button.tsx'
import { userPaths } from '../routes/paths.ts'
import type { FromState } from '../routes/fromPath.ts'

// 로그인 화면(F4-1)으로 가는 링크. 지금 보는 화면의 주소를 함께 넘겨, 로그인하면 그 화면으로 돌아오게 한다(MEG-407).
// 다른 화면을 열려다 로그인하는 경우(예: 방문자의 '오늘의 퀴즈')에는 from으로 그 화면의 주소를 넘긴다.
// 로그인 화면으로 보내는 버튼은 모두 이것을 쓴다. LinkButton을 바로 쓰면 돌아올 곳을 잃고 노트 목록으로 간다.
export function LoginLink({ from, ...props }: Omit<ComponentProps<typeof LinkButton>, 'to' | 'state'> & { from?: string }) {
  const { pathname, search, hash } = useLocation()
  return <LinkButton {...props} to={userPaths.login} state={{ from: from ?? `${pathname}${search}${hash}` } satisfies FromState} />
}
