import { useCallback, useRef, useState } from 'react'
import { apiFetch } from '../api/client.ts'
import type { GlossaryResponse } from '../api/types.ts'

type GlossaryImage = GlossaryResponse['images'][number]

// 만료된 사전 이미지(5분 서명 URL)를 다시 불러온다(MEG-351). 이미지가 실패하면 E06(읽기)으로 URL을 새로 받는다.
// 실패 한 번에 한 번만 새로 받는다(retried). 이미지가 열리면(onImageLoad) 기록을 지워, 새 URL이 나중에 또 만료돼도 다시 받는다.
// 열리지 않고 이어서 실패하면 더 받지 않는다. E06이 진행 중일 때 함께 실패한 이미지는 그 응답을 나눠 쓰고,
// 끝난 뒤에 처음 실패한 이미지는 E06을 다시 부른다(앞서 받은 URL은 그 사이 만료됐을 수 있다).
// 새 URL도 실패하거나, 요청이 실패하거나, 새 응답에 그 이미지가 없거나, URL이 그대로면 대체 글로 둔다(isBroken).
// 실패한 이미지의 URL만 바꾼다. 응답의 설명·이미지 목록은 쓰지 않아 화면의 다른 내용(작성 중인 입력 등)은 그대로다.
export function useImageRefresh(termId: number | null) {
  const [freshUrls, setFreshUrls] = useState<ReadonlyMap<number, string>>(new Map())
  const [brokenImages, setBrokenImages] = useState<ReadonlySet<number>>(new Set())
  const retried = useRef(new Set<number>())
  const request = useRef<Promise<GlossaryResponse> | null>(null)

  const onImageError = useCallback((imageId: number, failedUrl: string) => {
    const fail = () => setBrokenImages((previous) => new Set(previous).add(imageId))
    if (termId === null || retried.current.has(imageId)) return fail()
    retried.current.add(imageId)
    request.current ??= apiFetch<GlossaryResponse>(`/api/glossary/${termId}`).finally(() => { request.current = null })
    request.current.then((response) => {
      const next = response.images.find((image) => image.id === imageId)
      // URL이 같으면 img의 src가 그대로라 다시 불러오지 않으므로 실패로 닫는다.
      if (!next || next.url === failedUrl) return fail()
      setFreshUrls((previous) => new Map(previous).set(imageId, next.url))
    }, fail)
  }, [termId])

  const onImageLoad = useCallback((imageId: number) => { retried.current.delete(imageId) }, [])

  return {
    urlOf: (image: GlossaryImage) => freshUrls.get(image.id) ?? image.url,
    isBroken: (image: GlossaryImage) => brokenImages.has(image.id),
    onImageError,
    onImageLoad,
  }
}
