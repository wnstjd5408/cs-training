import { useCallback, useEffect, useRef, useState } from 'react'
import { apiFetch, isApiError } from '../api/client.ts'
import type { FavoriteResponse, GlossaryResponse, TermViewResponse } from '../api/types.ts'
import { currentSession } from '../auth/sessionGeneration.ts'
import { useAuth } from '../auth/useAuth.ts'
import { Badge } from '../components/Badge.tsx'
import { Button } from '../components/Button.tsx'
import { FavoriteToggle } from '../components/FavoriteToggle.tsx'
import { ResponsiveSheet } from '../components/ResponsiveSheet.tsx'
import { StateMessage } from '../components/StateMessage.tsx'
import { TermLink } from '../components/TermLink.tsx'
import { useWideLayout } from '../components/useWideLayout.ts'
import { notifyFavorite } from '../favorites/favoriteEvents.ts'
import { isLoginRequired } from '../loginPrompt/isLoginRequired.ts'
import { NoteBody } from '../notes/NoteBody.tsx'
import styles from './TermSheet.module.css'

// 화면 문구. 임시이며 확정되면 이 한 곳만 고친다(PR에 기록).
const MESSAGES = {
  badge: '사전',
  loading: '설명을 불러오는 중이에요',
  notFound: '설명을 찾을 수 없어요',
  failed: '설명을 불러오지 못했어요',
  rateLimited: '요청이 많아요. 잠시 뒤에 다시 시도해 주세요.',
  retry: '다시 시도',
  imageFailed: '이미지를 불러오지 못했어요',
  viewNotRecorded: '열람 기록을 저장하지 못했어요',
  favoriteOn: '즐겨찾기에 저장했어요',
  favoriteOff: '즐겨찾기를 해제했어요',
  favoriteFailed: '즐겨찾기를 저장하지 못했어요',
}

type TermSheetProps = {
  open: boolean
  onClose: () => void
  // 열 때마다 달라지는 값. 같은 용어를 다시 열어도 새로 불러오고 열람을 다시 기록한다.
  openId: number
  termId: number | null
  // 시트 제목으로 바로 보이는 용어 이름(노트 응답에 이미 있다)
  label: string
  // 즐겨찾기 요청이 실패했을 때 부른다. 로그인 안내를 열었으면(401 login_required) true를 돌려주고, 그러면 이 시트는 그 안에서 닫힌다.
  // false면 이 시트가 짧은 오류 안내를 보인다.
  onLoginRequired: (error: unknown) => boolean
  // 설명이 없는 용어로 확인됐을 때(E06 404) 부른다. 즐겨찾기 목록이 그 용어를 뺄 때 쓴다.
  onMissing?: () => void
  // PC 폭에서 용어 링크가 aria-controls로 가리킬 패널 id와, 패널을 닫을 때 포커스를 돌려줄 요소(마지막으로 누른 용어 링크)
  panelId?: string
  returnFocus?: () => HTMLElement | null
  // 'AI에게 질문'(MEG-254). 위키 출처에서 연 시트이고 위키 질문 입구가 열려 있을 때만 노트 화면이 넘긴다. 노트 강조에서 연 시트에는 없다.
  ask?: TermSheetAsk
}

export type TermSheetAsk = {
  label: string
  onAsk: () => void
  // 대화를 여는 중(E27). 버튼을 잠그고 busyLabel을 알린다.
  busy: boolean
  busyLabel: string
  // 대화를 열지 못했을 때의 안내. unavailable이면 버튼을 숨긴다(위키 질문 입구가 닫혔다).
  notice: { text: string; unavailable: boolean } | null
}

// 사전 용어 설명 바텀시트(F1-3). 1024px 이상에서는 같은 내용을 오른쪽 사이드 패널로 보인다(ResponsiveSheet). 열 때 E06으로 설명·이미지를 받고, 성공하면 E07로 열람을 한 번 기록한다.
// 시트는 기존 BottomSheet를 그대로 쓴다. 제목 포커스, Esc·닫기·막 누르기, 연 요소로의 포커스 복귀는 BottomSheet가 맡는다.
export function TermSheet({ open, onClose, openId, termId, label, onLoginRequired, onMissing, panelId, returnFocus, ask }: TermSheetProps) {
  // PC 패널에서는 제목을 본문의 열린 용어와 같은 색으로 보이고, "사전"은 버튼처럼 보이지 않게 글자만 둔다(MEG-372). 모바일 시트는 그대로다.
  const wide = useWideLayout()
  return (
    <ResponsiveSheet open={open} onClose={onClose} badge={wide ? <span className={styles.panelBadge}>{MESSAGES.badge}</span> : <Badge tone="dictionary">{MESSAGES.badge}</Badge>} title={<TermLink open={wide}>{label}</TermLink>} panelId={panelId} returnFocus={returnFocus}>
      {open && termId !== null ? <TermSheetContent key={openId} termId={termId} onLoginRequired={onLoginRequired} onMissing={onMissing} ask={ask} /> : null}
    </ResponsiveSheet>
  )
}

type Result = { key: number; data: GlossaryResponse } | { key: number; error: 'not_found' | 'rate_limited' | 'failed' }

type SeenImage = { id: number; alt: string }

// 지금까지 본 이미지에 이번 응답의 이미지를 더한다. 먼저 본 순서를 지키고, 이미 있는 id는 처음 값을 둔다.
function mergeSeen(previous: SeenImage[], images: { id: number; alt: string }[]): SeenImage[] {
  const known = new Set(previous.map((image) => image.id))
  const added = images.filter((image) => !known.has(image.id)).map(({ id, alt }) => ({ id, alt }))
  return added.length === 0 ? previous : [...previous, ...added]
}

// 진행 중인 즐겨찾기 요청(로그인 세션·용어별). 시트를 닫았다 다시 열어도 같은 세션이면 같은 요청을 이어서 보게 한다.
// 서버는 요청을 이미 받았을 수 있어(닫는다고 저장이 취소되지 않는다), 다시 연 시트는 그 결과로 버튼을 맞춰야 한다.
// 세션 번호(auth/sessionGeneration)가 키에 들어가므로 로그아웃·다른 계정 로그인 뒤에 연 시트는 이전 세션의 요청을 이어받지 않는다(MEG-166).
const favoriteRequests = new Map<string, Promise<FavoriteResponse>>()

const requestKey = (session: number, termId: number) => `${session}:${termId}`

function requestFavorite(session: number, termId: number, favorited: boolean): Promise<FavoriteResponse> {
  const key = requestKey(session, termId)
  const request = apiFetch<FavoriteResponse>(`/api/favorites/${termId}`, { method: 'PUT', body: { favorited } })
  favoriteRequests.set(key, request)
  const clear = () => {
    if (favoriteRequests.get(key) === request) favoriteRequests.delete(key)
  }
  request.then(clear, clear)
  // 시트가 이미 닫혔어도 같은 세션이면 즐겨찾기 목록에 결과를 알린다(MEG-380).
  request.then((response) => {
    if (currentSession() === session) notifyFavorite({ kind: 'saved', termId, favorited: response.is_favorite })
  }, (error: unknown) => {
    if (currentSession() !== session) return
    if (isLoginRequired(error)) notifyFavorite({ kind: 'login_required' })
    else if (!isApiError(error) || error.status < 400 || error.status >= 500 || error.status === 404) notifyFavorite({ kind: 'uncertain' })
  })
  return request
}

// 설명 본문은 용어 표시·노트 이미지 없이 마크다운만 그린다.
const NO_SPANS: never[] = []
const NO_IMAGES = {}
const NO_BROKEN: ReadonlySet<string> = new Set()
function noop() {}

// 시트가 열려 있는 동안만 있는 내용. 열 때마다 새로 만들어져 이전 용어의 응답·기록 상태가 남지 않는다.
function TermSheetContent({ termId, onLoginRequired, onMissing, ask }: Pick<TermSheetProps, 'onLoginRequired' | 'onMissing' | 'ask'> & { termId: number }) {
  const auth = useAuth()
  const [attempt, setAttempt] = useState(0)
  const [result, setResult] = useState<Result | null>(null)
  const [brokenImages, setBrokenImages] = useState<ReadonlySet<number>>(new Set())
  // 지금까지 응답에 나온 이미지(id·대체 글). 다시 받은 응답에서 이미지가 빠져도 자리를 잃지 않고 대체 글로 보이게 한다.
  const [seenImages, setSeenImages] = useState<SeenImage[]>([])
  const missingRef = useRef(onMissing)
  useEffect(() => { missingRef.current = onMissing })
  // 열람 기록 결과: 아직(null), 기록됨(true), 기록 안 됨(false: 서버가 false를 줬거나 요청이 실패)
  const [recorded, setRecorded] = useState<boolean | null>(null)
  const viewSent = useRef(false)
  // 이 시트 내용이 아직 화면에 있는지. 시트가 닫히거나 다른 노트·화면으로 옮겨 내용이 사라지면 false가 된다.
  // 닫힌 뒤 늦게 도착한 즐겨찾기 응답이 새 시트나 현재 화면에 영향을 주지 않게 쓴다(서버 저장이 취소된다는 뜻은 아니다).
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])
  // 이 시트를 연 때의 로그인 세션. 즐겨찾기 요청의 공유와 응답 반영은 이 세션에서만 한다. 시트가 아직 살아 있어도 세션이 바뀌었으면(로그아웃·다른 계정 로그인)
  // 이전 세션의 응답은 버튼·안내·요청 상태 어느 것도 바꾸지 못한다.
  const [session] = useState(currentSession)
  const stillHere = () => alive.current && currentSession() === session
  // 즐겨찾기: 응답을 받은 뒤에만 상태를 바꾼다(null이면 E06의 is_favorite를 쓴다). 요청 중에는 중복 요청을 막는다.
  const [favoriteSaved, setFavoriteSaved] = useState<boolean | null>(null)
  // 같은 용어의 요청이 이미 진행 중이면(시트를 닫았다 다시 연 경우) 처음부터 막힌 상태로 시작한다.
  const [favoritePending, setFavoritePending] = useState(() => favoriteRequests.has(requestKey(session, termId)))
  const [favoriteFailed, setFavoriteFailed] = useState(false)
  // 스크린 리더에 알릴 저장 결과. 이 시트에서 누른 요청의 결과만 알린다(다른 시트의 요청 결과는 상태만 맞춘다).
  const [favoriteMessage, setFavoriteMessage] = useState('')
  // 시트를 다시 열었을 때 같은 용어의 요청이 진행 중이면 그 요청을 이어서 보고, 끝나면 서버가 저장한 값으로 버튼을 맞춘다.
  // 실패하면(로그인 필요 포함) 이 시트에서 누른 것이 아니므로 안내를 열거나 오류를 띄우지 않고 막힌 것만 푼다.
  useEffect(() => {
    const inFlight = favoriteRequests.get(requestKey(session, termId))
    if (!inFlight) return
    inFlight
      .then((response) => {
        if (stillHere()) setFavoriteSaved(response.is_favorite)
      }, () => {})
      .finally(() => {
        if (stillHere()) setFavoritePending(false)
      })
    // eslint-disable-next-line react-hooks/exhaustive-deps -- stillHere는 매 렌더 새로 만들어지지만 ref와 모듈 값만 읽는다
  }, [termId, session])
  // 이미지마다 E06을 다시 부르는 것은 한 번뿐이다. 새 URL도 실패하거나 URL이 그대로면 대체 글로 둔다.
  const refreshedImages = useRef(new Set<number>())
  const refreshing = useRef<Promise<GlossaryResponse> | null>(null)
  const current = result?.key === attempt ? result : null
  const data = current && 'data' in current ? current.data : null
  // 'AI에게 질문'이 안내로 바뀌어 버튼이 사라지면, 누른 버튼에 있던 포커스를 안내로 옮긴다(포커스가 문서 밖으로 빠지지 않게).
  const noticeRef = useRef<HTMLParagraphElement>(null)
  const askUnavailable = ask?.notice?.unavailable ?? false
  useEffect(() => {
    if (askUnavailable) noticeRef.current?.focus({ preventScroll: true })
  }, [askUnavailable])

  useEffect(() => {
    const controller = new AbortController()
    apiFetch<GlossaryResponse>(`/api/glossary/${termId}`, { signal: controller.signal })
      .then((response) => {
        if (controller.signal.aborted) return
        setSeenImages((previous) => mergeSeen(previous, response.images))
        setResult({ key: attempt, data: response })
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return
        const reason = isApiError(error, 'not_found') ? 'not_found' : isApiError(error, 'rate_limited') ? 'rate_limited' : 'failed'
        if (reason === 'not_found') missingRef.current?.()
        setResult({ key: attempt, error: reason })
      })
    return () => controller.abort()
  }, [termId, attempt])

  // E06이 처음 성공한 뒤 열람을 한 번만 기록한다. 이미지 때문에 E06을 다시 받아도 다시 보내지 않는다.
  // 방문자도 부른다(서버가 recorded: false로 답한다). 기록 실패는 설명을 가리지 않는다.
  useEffect(() => {
    if (!data || viewSent.current) return
    viewSent.current = true
    apiFetch<TermViewResponse>('/api/term-views', { method: 'POST', body: { term_id: termId } })
      .then((response) => setRecorded(response.recorded))
      .catch(() => setRecorded(false))
  }, [data, termId])

  const onImageError = useCallback((imageId: number, failedUrl: string) => {
    const fail = () => setBrokenImages((previous) => new Set(previous).add(imageId))
    if (refreshedImages.current.has(imageId)) return fail()
    refreshedImages.current.add(imageId)
    refreshing.current ??= apiFetch<GlossaryResponse>(`/api/glossary/${termId}`)
      .then((response) => {
        setSeenImages((previous) => mergeSeen(previous, response.images))
        setResult({ key: attempt, data: response })
        return response
      })
      .finally(() => { refreshing.current = null })
    // 다시 받은 URL이 방금 실패한 URL과 같으면 img의 src가 그대로라 다시 불러오지 않는다. 새 응답에 그 이미지가 없는 경우와 함께 실패로 닫는다.
    refreshing.current.then((response) => {
      const next = response.images.find((image) => image.id === imageId)
      if (!next || next.url === failedUrl) fail()
    }, fail)
  }, [termId, attempt])

  async function changeFavorite(next: boolean) {
    if (favoritePending) return
    setFavoritePending(true)
    setFavoriteFailed(false)
    setFavoriteMessage('')
    try {
      const response = await requestFavorite(session, termId, next)
      // 그 사이 시트가 닫혔거나 화면이 바뀌었거나 로그인 세션이 바뀌었으면 결과를 쓰지 않는다. 같은 세션에서 다시 연 시트는 진행 중 요청을 따로 이어서 본다.
      if (stillHere()) {
        setFavoriteSaved(response.is_favorite)
        setFavoriteMessage(response.is_favorite ? MESSAGES.favoriteOn : MESSAGES.favoriteOff)
      }
    } catch (error) {
      if (!stillHere()) return
      // 401 login_required는 로그인 안내가 맡는다. 눌림 상태는 바뀐 적이 없어 되돌릴 것도 없다. 그 밖의 오류는 여기서 안내한다.
      if (!onLoginRequired(error)) setFavoriteFailed(true)
    } finally {
      if (stillHere()) setFavoritePending(false)
    }
  }

  if (!current) return <StateMessage kind="loading" title={MESSAGES.loading} />
  if ('error' in current) {
    if (current.error === 'not_found') return <StateMessage kind="empty" title={MESSAGES.notFound} />
    return (
      <StateMessage
        kind="error"
        title={current.error === 'rate_limited' ? MESSAGES.rateLimited : MESSAGES.failed}
        action={<Button onClick={() => setAttempt((value) => value + 1)}>{MESSAGES.retry}</Button>}
      />
    )
  }

  // 로그인 상태인데 기록되지 않았으면 짧게 알린다. 방문자의 recorded: false는 정상이라 아무것도 보이지 않는다.
  const showViewNotice = recorded === false && auth.status !== 'loading' && auth.role !== 'visitor'
  const imagesNow = new Map(current.data.images.map((image) => [image.id, image]))
  const favorite = favoriteSaved ?? current.data.is_favorite ?? false
  return (
    <>
      <div className={styles.text}>
        <NoteBody compact body={current.data.body_markdown} spans={NO_SPANS} images={NO_IMAGES} brokenImages={NO_BROKEN} onTerm={noop} onImageError={noop} />
      </div>
      {mergeSeen(seenImages, current.data.images).map((seen) => {
        const image = imagesNow.get(seen.id)
        // 실패했거나, 다시 받은 응답에서 빠진 이미지는 자리를 지키고 대체 글로 보인다.
        return !image || brokenImages.has(seen.id)
          ? <p key={seen.id} className={styles.imageFallback} role="img" aria-label={seen.alt || MESSAGES.imageFailed}>{MESSAGES.imageFailed}{seen.alt ? ` (${seen.alt})` : ''}</p>
          : <img key={seen.id} className={styles.image} src={image.url} alt={image.alt} onError={() => onImageError(image.id, image.url)} />
      })}
      {showViewNotice ? <p className={styles.notice} role="status">{MESSAGES.viewNotRecorded}</p> : null}
      {favoriteFailed ? <p className={styles.notice} role="alert">{MESSAGES.favoriteFailed}</p> : null}
      {ask?.notice ? <p ref={noticeRef} tabIndex={-1} className={styles.notice} role="alert">{ask.notice.text}</p> : null}
      <div className={styles.actions}>
        <FavoriteToggle pressed={favorite} aria-disabled={favoritePending} onPressedChange={changeFavorite} />
        {ask && !ask.notice?.unavailable
          ? <Button variant="primary" aria-disabled={ask.busy ? true : undefined} onClick={() => { if (!ask.busy) ask.onAsk() }}>{ask.label}</Button>
          : null}
      </div>
      {/* 대화를 여는 중임을 알린다. 알림 영역은 늘 두고 글만 바꿔야 스크린 리더가 읽는다. */}
      <p className={styles.srOnly} role="status">{ask?.busy ? ask.busyLabel : ''}</p>
      {/* 저장 결과를 스크린 리더에 알린다. 실패했을 때는 비워 두어 저장된 것처럼 읽히지 않는다. */}
      <p className={styles.srOnly} role="status">{favoriteFailed ? '' : favoriteMessage}</p>
    </>
  )
}
