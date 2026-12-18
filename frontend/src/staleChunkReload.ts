// 배포로 옛 화면 파일이 사라지면, 열어 둔 탭이 나중에 불러오는 화면 조각(가이드, 편집기, 다이어그램)을 찾지 못한다(MEG-344).
// Vite는 그때 vite:preloadError를 보낸다(https://vite.dev/guide/build#load-error-handling). 한 번만 새로고침해 새 화면을 받는다.
// 새로고침 뒤 1분 안에 또 실패하면 새 버전도 깨진 것이다. 계속 새로고침하지 않고 오류를 그대로 둔다.
// 저장하지 않은 변경이 있는 화면(노트 편집)은 새로고침하지 않는다. 각 화면의 기존 오류 처리에 맡긴다.
export const STALE_CHUNK_RELOAD_KEY = 'cs-training:stale-chunk-reload'
const RETRY_WINDOW_MS = 60_000

// 화면이 떠나기를 막는지(beforeunload에서 preventDefault) 미리 물어본다. 막으면 새로고침이 "나가시겠습니까?" 창을 띄운다.
function pageWouldBlockLeaving(target: Window): boolean {
  const probe = new Event('beforeunload', { cancelable: true })
  target.dispatchEvent(probe)
  return probe.defaultPrevented
}

export function installStaleChunkReload(target: Window = window): void {
  target.addEventListener('vite:preloadError', (event) => {
    if (pageWouldBlockLeaving(target)) return
    try {
      const last = Number(target.sessionStorage.getItem(STALE_CHUNK_RELOAD_KEY)) || 0
      if (Date.now() - last < RETRY_WINDOW_MS) return
      target.sessionStorage.setItem(STALE_CHUNK_RELOAD_KEY, String(Date.now()))
    } catch {
      // 저장소를 쓸 수 없으면 새로고침 횟수를 셀 수 없다. 끝없이 새로고침하지 않게 그냥 둔다.
      return
    }
    event.preventDefault()
    target.location.reload()
  })
}
