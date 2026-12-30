import { expect, test, type Page } from '@playwright/test'

// MEG-344 배포로 옛 화면 조각을 찾지 못하면(vite:preloadError) 한 번만 새로고침한다(src/staleChunkReload.ts).
// 개발 서버는 이 이벤트를 내지 않는다. 운영 빌드의 Vite가 내는 것과 같은 이름의 이벤트를 직접 보낸다.
const KEY = 'cs-training:stale-chunk-reload'

function failToLoadChunk(page: Page): Promise<boolean> {
  return page.evaluate(() => {
    const event = new Event('vite:preloadError', { cancelable: true })
    window.dispatchEvent(event)
    return event.defaultPrevented
  })
}

async function openHome(page: Page) {
  await page.goto('/')
  await expect(page.getByRole('heading', { level: 1, name: '과목' })).toBeVisible()
}

test('화면 조각을 못 불러오면 한 번 새로고침하고, 곧바로 또 실패하면 새로고침하지 않는다', async ({ page }) => {
  let loads = 0
  page.on('load', () => { loads += 1 })
  await openHome(page)
  expect(loads).toBe(1)

  const reloaded = page.waitForEvent('load')
  expect(await failToLoadChunk(page)).toBe(true)
  await reloaded
  await expect(page.getByRole('heading', { level: 1, name: '과목' })).toBeVisible()
  expect(loads).toBe(2)
  expect(Number(await page.evaluate((key) => sessionStorage.getItem(key), KEY))).toBeGreaterThan(0)

  // 새 화면도 깨진 경우: 오류를 그대로 두고(기본 동작), 다시 새로고침하지 않는다.
  expect(await failToLoadChunk(page)).toBe(false)
  await page.waitForTimeout(1000)
  expect(loads).toBe(2)
})

test('저장하지 않은 변경이 있는 화면은 새로고침하지 않는다', async ({ page }) => {
  let loads = 0
  page.on('load', () => { loads += 1 })
  await openHome(page)
  // 노트 편집 화면처럼 떠나기를 막는다(NoteEditPage의 beforeunload).
  await page.evaluate(() => window.addEventListener('beforeunload', (event) => event.preventDefault()))

  expect(await failToLoadChunk(page)).toBe(false)
  await page.waitForTimeout(1000)
  expect(loads).toBe(1)
  expect(await page.evaluate((key) => sessionStorage.getItem(key), KEY)).toBeNull()
})

test('onbeforeunload가 문자열을 돌려주는 화면도 새로고침하지 않는다', async ({ page }) => {
  let loads = 0
  page.on('load', () => { loads += 1 })
  await openHome(page)
  await page.evaluate(() => { window.onbeforeunload = () => '저장하지 않은 변경이 있어요' })

  expect(await failToLoadChunk(page)).toBe(false)
  await page.waitForTimeout(1000)
  expect(loads).toBe(1)
})

test('조각 여러 개가 한꺼번에 실패해도 새로고침은 한 번이고 오류를 내지 않는다', async ({ page }) => {
  await openHome(page)
  const reloaded = page.waitForEvent('load')
  const prevented = await page.evaluate(() => [1, 2, 3].map(() => {
    const event = new Event('vite:preloadError', { cancelable: true })
    window.dispatchEvent(event)
    return event.defaultPrevented
  }))
  await reloaded
  expect(prevented).toEqual([true, true, true])
})

test('지난 새로고침이 1분보다 오래됐으면 다시 한 번 새로고침한다', async ({ page }) => {
  await openHome(page)
  await page.evaluate((key) => sessionStorage.setItem(key, String(Date.now() - 61_000)), KEY)

  const reloaded = page.waitForEvent('load')
  expect(await failToLoadChunk(page)).toBe(true)
  await reloaded
})
