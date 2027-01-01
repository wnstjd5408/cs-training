import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import { goInApp } from './inApp.ts'

// MEG-289·MEG-318 단계별 지도 가이드(PRD v0.6 AC-1~AC-6, AC-8~AC-12). guides 프로젝트(4189)에서만 돈다.
// 그 서버는 가이드 플래그(VITE_GUIDES_ENABLED)를 켜고 시험용 목록(VITE_GUIDES_E2E, src/guides/fixtures/e2e)을 쓴다.
//  - sample-handshake: 목록 첫 번째 합성 예시(3단계: 준비 → 인사 → 답)
//  - sample-second~sample-fifth: 같은 내용에 제목만 다른 합성 예시. 5편이라 가이드 영역이 접힌다(4편 + 더 보기)
// 실제 노트 본문이나 검수 전 초안은 쓰지 않는다.

const GUIDE = '/guides/sample-handshake'
const TITLE = '예시: 인사 주고받기'
const STEPS = ['아직 아무것도 오가지 않았어요', '클라이언트가 인사를 보내요', '서버가 답하고 클라이언트가 확인해요']
// 개발 서버가 가이드 파일을 내주는 요청. 불러오기 실패(AC-10)를 만들 때 막는다.
const GUIDE_FILE = '**/sample-handshake.json*'

const stepHeading = (page: Page, n: number) => page.getByRole('heading', { level: 2, name: STEPS[n] })
const map = (page: Page) => page.getByRole('img', { name: /단계 지도:/ })
// 이전·다음(MEG-328: 진행 바 옆). 다음의 접근 이름은 「다음 단계: (이름)」이고, 마지막 칸에서는 「다음」이다.
const nextButton = (page: Page) => page.getByRole('button', { name: /^다음( 단계: .+)?$/ })
const prevButton = (page: Page) => page.getByRole('button', { name: '이전', exact: true })
// 진행 바(MEG-328): 단계 칩을 대신한다. 칸 이름은 「n 단계 이름」이다(숨김 「단계」 앞에서 낭독기가 띄어 읽는다).
const progress = (page: Page) => page.getByRole('navigation', { name: '단계' })
const currentChip = (page: Page) => progress(page).locator('[aria-current="step"]')
const guideArea = (page: Page) => page.getByRole('region', { name: '단계별 가이드' })
const guideLink = (page: Page, title = TITLE) => guideArea(page).getByRole('link', { name: title })
const moreButton = (page: Page) => guideArea(page).getByRole('button', { name: '가이드 1편 더 보기' })
const FIFTH = '예시: 다섯 번째 가이드'

async function openFromList(page: Page) {
  await page.goto('/')
  await expect(page.getByRole('heading', { level: 1, name: '과목' })).toBeVisible()
  await guideLink(page).click()
  await expect(page).toHaveURL(new RegExp(`${GUIDE}$`))
  await expect(stepHeading(page, 0)).toBeVisible()
}

// 지도와 글이 같은 단계를 가리키는지 본다. 지도 이름은 「n단계 지도: …」다.
// 예시는 전체 흐름을 마지막 단계에 둔다(sequence.placement: last_step). 그 단계의 그림은 시퀀스 다이어그램이다.
const LAST = STEPS.length - 1
const sequence = (page: Page) => page.getByRole('img', { name: `${TITLE} 전체 흐름 시퀀스 다이어그램`, exact: false })
async function expectStep(page: Page, n: number) {
  await expect(stepHeading(page, n)).toBeVisible()
  await expect(currentChip(page)).toHaveCount(1)
  await expect(currentChip(page)).toHaveText(new RegExp(`^${n + 1}단계 `))
  if (n === LAST) await expect(sequence(page)).toBeVisible()
  else await expect(map(page)).toHaveAttribute('aria-label', new RegExp(`^${n + 1}단계 지도:`))
}

test.describe('AC-1 지도와 단계 이동', () => {
  test('다음·이전·진행 바 칸으로 이동하면 지도와 글이 같은 단계를 가리키고 첫·마지막에서 막힌다', async ({ page }) => {
    await page.goto(GUIDE)
    await expect(page.getByRole('heading', { level: 1, name: TITLE })).toBeVisible()
    await expectStep(page, 0)
    await expect(prevButton(page)).toBeDisabled()

    for (const n of [1, 2]) {
      await nextButton(page).click()
      await expectStep(page, n)
    }
    await expect(nextButton(page)).toBeDisabled()
    await expect(page.getByText('예시 가이드는 여기까지예요.')).toBeVisible()

    await prevButton(page).click()
    await expectStep(page, 1)
    // 떨어진 단계로 바로 가기
    await progress(page).getByRole('button', { name: '1 단계 준비' }).click()
    await expectStep(page, 0)
    await progress(page).getByRole('button', { name: '3 단계 답' }).click()
    await expectStep(page, 2)
  })
})

test('AC-2 지금 단계는 색 말고도 진행 바 칸의 aria-current와 위치 글자로 구분된다', async ({ page }) => {
  await page.goto(GUIDE)
  await nextButton(page).click()
  await expectStep(page, 1)
  await expect(page.getByText(/2 \/ 3단계/).first()).toBeVisible()
  // 지도 이름에도 지금 단계 번호가 있다(색을 보지 않는 사용자용)
  await expect(map(page)).toHaveAttribute('aria-label', /^2단계 지도:/)
})

test.describe('AC-3 움직임 줄이기', () => {
  test('설정을 끄면 메시지가 움직이고 다시 보기 버튼이 있다', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    await page.goto(GUIDE)
    await nextButton(page).click()
    await expectStep(page, 1)
    await expect(map(page).locator('animateMotion')).not.toHaveCount(0)
    await expect(page.getByRole('button', { name: '움직임 다시 보기' })).toBeVisible()
  })

  test('설정을 켜면 움직임 없이 같은 단계 정보가 보인다', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await page.goto(GUIDE)
    await nextButton(page).click()
    await expectStep(page, 1)
    await expect(map(page).locator('animate, animateMotion')).toHaveCount(0)
    await expect(page.getByRole('button', { name: '움직임 다시 보기' })).toHaveCount(0)
    // 누가 누구에게 무엇을 보내는지는 지도 이름과 글 상자에 그대로 있다
    await expect(map(page)).toHaveAttribute('aria-label', /클라이언트 → 서버\. 인사 · 번호 100/)
    await expect(page.getByText('이 단계에서 오가는 것')).toBeVisible()
  })
})

test('AC-4 키보드만으로 노트 목록에서 들어가 모든 단계를 지나 닫고 돌아온다', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.goto('/')
  await expect(page.getByRole('heading', { level: 1, name: '전체 노트' })).toBeVisible() // 1200px 이상은 사이드바 배치(MEG-374)
  await guideLink(page).focus()
  await page.keyboard.press('Enter')
  await expect(stepHeading(page, 0)).toBeVisible()

  // 「다음」까지 Tab으로 간다. 포커스가 보이는지(2px 링) 함께 본다.
  for (let i = 0; i < 20 && !(await nextButton(page).evaluate((el) => el === document.activeElement)); i++) await page.keyboard.press('Tab')
  await expect(nextButton(page)).toBeFocused()
  expect(await nextButton(page).evaluate((el) => getComputedStyle(el).outlineWidth)).toBe('2px')
  await page.keyboard.press('Enter')
  await expectStep(page, 1)
  await page.keyboard.press('Enter')
  await expectStep(page, 2)
  // 마지막 단계에서 「다음」이 막히면 포커스는 「이전」으로 옮겨 간다
  await expect(prevButton(page)).toBeFocused()

  // 닫기까지 Shift+Tab으로 거슬러 간다
  const close = page.getByRole('button', { name: '닫기' })
  for (let i = 0; i < 30 && !(await close.evaluate((el) => el === document.activeElement)); i++) await page.keyboard.press('Shift+Tab')
  await expect(close).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(page).toHaveURL(/\/$/)
  await expect(guideLink(page)).toBeFocused()
})

test.describe('AC-5 지도를 그리지 못해도 글로 같은 내용을 읽고 빈 그림 자리가 없다', () => {
  // 지도 실패는 개발 미리보기의 failMap으로 만든다(제품 경로와 같은 GuidePage를 그린다).
  // 넓은 화면(지도 칸이 따로 있는 배치)과 좁은 화면을 모두 본다.
  for (const width of [390, 1280]) {
    test(`${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 800 })
      await page.goto('/dev/guide?slug=sample-handshake&failMap=1')
      await expect(page.getByRole('heading', { level: 2, name: STEPS[0] })).toBeVisible()
      await nextButton(page).click()
      await expect(page.getByRole('heading', { level: 2, name: STEPS[1] })).toBeVisible()
      await expect(page.getByRole('img', { name: /단계 지도:/ })).toHaveCount(0)
      await expect(page.getByRole('region', { name: '지도 칸' })).toHaveCount(0)
      await expect(page.getByRole('region', { name: /^지도/ })).toHaveCount(0)
      // 지도 대신 글 상자가 누가 누구에게 무엇을 보내는지 알려 준다
      await expect(page.getByText('이 단계에서 오가는 것')).toBeVisible()
      await expect(page.getByText('인사 · 번호 100').first()).toBeVisible()
      await expect(page.getByRole('heading', { level: 3, name: '무엇이 바뀌었나' })).toBeVisible()
    })
  }
})

test.describe('AC-6 화면 폭', () => {
  for (const width of [390, 1280]) {
    test(`${width}px에서 가로로 넘치지 않고 이동 버튼이 가려지지 않는다`, async ({ page }) => {
      await page.setViewportSize({ width, height: 800 })
      await page.goto(GUIDE)
      for (const n of [0, 1, 2]) {
        await expectStep(page, n)
        expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0)
        const target = n < 2 ? nextButton(page) : prevButton(page)
        await target.scrollIntoViewIfNeeded()
        // 버튼 가운데를 다른 요소가 덮고 있지 않다
        const covered = await target.evaluate((el) => {
          const r = el.getBoundingClientRect()
          const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
          return !(hit && (hit === el || el.contains(hit)))
        })
        expect(covered).toBe(false)
        if (n < 2) await nextButton(page).click()
      }
    })
  }

  test('1024px에서 지도 칸이 600px 이상이다', async ({ page }) => {
    await page.setViewportSize({ width: 1024, height: 800 })
    await page.goto(GUIDE)
    const column = page.getByRole('region', { name: '지도 칸' })
    await expect(column).toBeVisible()
    expect((await column.boundingBox())!.width).toBeGreaterThanOrEqual(600)
  })
})

test.describe('AC-8 노트 목록의 가이드 영역에서 열고 닫기', () => {
  test('목록 맨 위 영역에 목록 파일 순서대로 보이고, 과목을 바꿔도 그대로다', async ({ page }) => {
    await page.goto('/')
    await expect(guideArea(page)).toBeVisible()
    await expect(guideArea(page).getByRole('heading', { level: 2, name: '단계별 가이드' })).toBeVisible()
    await expect(guideArea(page).getByRole('link')).toHaveText([TITLE, '예시: 두 번째 가이드', '예시: 세 번째 가이드', '예시: 네 번째 가이드'])
    // 영역은 과목 제목보다 앞에 있다
    expect(await guideArea(page).evaluate((el) => {
      const heading = [...document.querySelectorAll('h1')].find((h) => h.textContent === '과목')!
      return Boolean(el.compareDocumentPosition(heading) & Node.DOCUMENT_POSITION_FOLLOWING)
    })).toBe(true)
    await page.getByRole('group', { name: '과목 선택' }).getByRole('button', { name: '네트워크' }).click()
    await expect(page).toHaveURL(/subject_id=1/)
    await expect(guideArea(page).getByRole('link')).toHaveCount(4)
    // 노트 본문에는 가이드 카드가 없다(PRD v0.6 AC-11)
    await page.goto('/notes/11')
    await expect(page.getByRole('heading', { level: 1, name: 'Example Note' })).toBeVisible()
    await expect(page.getByText('단계별 가이드', { exact: true })).toHaveCount(0)
  })

  test('닫으면 목록의 보던 위치와 과목으로 돌아오고 연 가이드에 포커스가 간다', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 400 })
    await page.goto('/?subject_id=1')
    await expect(guideLink(page)).toBeVisible()
    const target = await page.evaluate(() => Math.min(160, document.documentElement.scrollHeight - window.innerHeight))
    expect(target).toBeGreaterThan(80)
    await page.evaluate((y) => window.scrollTo(0, y), target)
    await expect.poll(() => page.evaluate(() => Math.round(window.scrollY))).toBe(target)
    // Playwright의 click은 대상을 화면 안으로 굴려 위치가 바뀔 수 있다. 위치를 그대로 두고 누른다.
    await guideLink(page).evaluate((el: HTMLElement) => el.click())
    await expect(stepHeading(page, 0)).toBeVisible()
    // 가이드 화면에서 위치를 바꿔 둔다. 돌아온 목록의 위치는 목록이 되살려야 한다.
    await page.evaluate(() => window.scrollTo(0, 0))

    await page.getByRole('button', { name: '닫기' }).click()
    await expect(page).toHaveURL(/\/\?subject_id=1$/)
    await expect.poll(() => page.evaluate(() => Math.round(window.scrollY))).toBe(target)
    await expect(guideLink(page)).toBeFocused()
  })

  test('브라우저 뒤로 가기도 보던 위치로 돌아온다', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 400 })
    await page.goto('/')
    await expect(guideLink(page)).toBeVisible()
    await page.evaluate(() => window.scrollTo(0, 40))
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(40)
    await guideLink(page).evaluate((el: HTMLElement) => el.click())
    await expect(stepHeading(page, 0)).toBeVisible()
    await page.goBack()
    await expect(page).toHaveURL(/\/$/)
    await expect.poll(() => page.evaluate(() => Math.round(window.scrollY))).toBe(40)
  })

  test('주소로 바로 들어와 닫으면 노트 목록 처음으로 가고 기록을 늘리지 않는다', async ({ page }) => {
    await page.goto(GUIDE)
    await expect(stepHeading(page, 0)).toBeVisible()
    const before = await page.evaluate(() => history.length)
    await page.getByRole('button', { name: '닫기' }).click()
    await expect(page).toHaveURL(/\/$/)
    await expect(page.getByRole('heading', { level: 1, name: '과목' })).toBeVisible()
    expect(await page.evaluate(() => history.length)).toBe(before)
    expect(await page.evaluate(() => window.scrollY)).toBe(0)
  })
})

test('사이드바를 접으면 오늘의 퀴즈가 가이드 제목 줄 오른쪽에 하나만 보이고 가이드 자리는 그대로다 (MEG-374)', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1520, height: 900 })
  await page.goto('/')
  const quiz = page.getByRole('button', { name: '오늘의 퀴즈' })
  const title = guideArea(page).getByRole('heading', { level: 2, name: '단계별 가이드' })
  await expect(guideLink(page)).toBeVisible()
  await expect(guideArea(page).getByRole('button', { name: '오늘의 퀴즈' })).toHaveCount(0)
  await expect(quiz).toHaveCount(1)
  const before = (await title.boundingBox())!
  await testInfo.attach('펼침', { body: await page.screenshot(), contentType: 'image/png' })
  await page.getByRole('button', { name: '사이드바', exact: true }).click()
  await expect(quiz).toHaveCount(1)
  const link = (await guideArea(page).getByRole('button', { name: '오늘의 퀴즈' }).boundingBox())!
  const after = (await title.boundingBox())!
  expect(after.y).toBe(before.y)
  expect(link.height).toBeGreaterThanOrEqual(44)
  expect(Math.abs(link.y + link.height / 2 - after.y - after.height / 2)).toBeLessThanOrEqual(4)
  await testInfo.attach('접음', { body: await page.screenshot(), contentType: 'image/png' })
  // 과목을 고른 채 가이드를 열었다 닫아도 과목·접은 상태·포커스가 돌아온다
  await page.goto('/?subject_id=1')
  await guideLink(page).click()
  await expect(stepHeading(page, 0)).toBeVisible()
  await page.getByRole('button', { name: '닫기' }).click()
  await expect(page).toHaveURL(/\?subject_id=1$/)
  await expect(guideLink(page)).toBeFocused()
  await expect(page.getByRole('button', { name: '사이드바', exact: true })).toHaveAttribute('aria-expanded', 'false')
})

test.describe('5편부터 접고 더 보기로 펼치기 (MEG-318 결정 ④)', () => {
  test('4편만 보이고, 더 보기를 누르면 같은 자리에서 펼쳐져 5번째 가이드에 포커스가 간다', async ({ page }) => {
    await page.goto('/')
    await expect(guideArea(page).getByRole('link')).toHaveCount(4)
    await expect(guideLink(page, FIFTH)).toHaveCount(0)
    await expect(moreButton(page)).toHaveAttribute('aria-expanded', 'false')
    await moreButton(page).click()
    await expect(guideArea(page).getByRole('link')).toHaveCount(5)
    await expect(guideLink(page, FIFTH)).toBeFocused()
    await expect(moreButton(page)).toHaveCount(0)
  })

  test('펼친 뒤 가이드를 열었다가 닫으면 펼친 상태가 그대로다', async ({ page }) => {
    await page.goto('/')
    await moreButton(page).click()
    await guideLink(page, FIFTH).click()
    await expect(page).toHaveURL(/\/guides\/sample-fifth$/)
    await page.getByRole('button', { name: '닫기' }).click()
    await expect(page).toHaveURL(/\/$/)
    await expect(guideArea(page).getByRole('link')).toHaveCount(5)
    await expect(guideLink(page, FIFTH)).toBeFocused()
  })

  test('펼치고 가이드를 열었다가 주소로 목록에 새로 들어오면 다시 접혀 있다', async ({ page }) => {
    await page.goto('/')
    await moreButton(page).click()
    await guideLink(page, FIFTH).click()
    await expect(page).toHaveURL(/\/guides\/sample-fifth$/)
    // 닫기·뒤로 가기가 아니라 주소로 새로 들어온다(새 기록 칸)
    await page.goto('/')
    await expect(guideArea(page).getByRole('link')).toHaveCount(4)
    await expect(moreButton(page)).toBeVisible()
    await expect(guideLink(page, FIFTH)).toHaveCount(0)
  })
})

test.describe('AC-9 공개 목록에 없는 가이드', () => {
  // sample-unlisted는 파일은 있지만 시험용 목록(fixtures/e2e/index.json)에 없다. 공개를 멈춘 가이드와 같은 상태다.
  for (const slug of ['sample-unlisted', 'no-such-guide']) {
    test(`${slug}: 제목과 내용 없이 볼 수 없다는 안내만 보이고 가이드 파일을 받지 않는다`, async ({ page }) => {
      const files: string[] = []
      page.on('request', (request) => {
        // 목록 파일(index.json)은 노트 화면 묶음에 들어 있어 늘 받는다. 가이드 파일 자체를 받는지만 본다.
        const url = request.url()
        if (/\/(content|fixtures)\/.+\.json/.test(url) && !url.includes('index.json')) files.push(url)
      })
      await page.goto(`/guides/${slug}`)
      await expect(page.getByRole('heading', { level: 1, name: '이 가이드는 지금 볼 수 없어요' })).toBeVisible()
      await expect(page.getByRole('link', { name: '노트 목록으로' })).toBeVisible()
      await expect(page.getByText('예시: 목록에 없는 가이드')).toHaveCount(0)
      await expect(progress(page)).toHaveCount(0)
      await expect(page.getByRole('img', { name: /단계 지도:/ })).toHaveCount(0)
      expect(files).toEqual([])
      await page.getByRole('link', { name: '노트 목록으로' }).click()
      await expect(page).toHaveURL(/\/$/)
    })
  }
})

test.describe('AC-10 가이드를 불러오지 못했을 때', () => {
  test('목록에서: 목록은 그대로이고 그 항목 자리에 오류와 다시 시도가 보이며, 다시 시도하면 열린다', async ({ page }) => {
    let blocked = false
    await page.route(GUIDE_FILE, (route) => {
      if (blocked) return route.continue()
      blocked = true
      return route.abort()
    })
    await page.goto('/')
    await guideLink(page).click()
    const retry = guideArea(page).getByRole('button', { name: `${TITLE} 다시 시도` })
    await expect(retry).toBeVisible()
    await expect(guideArea(page).getByRole('alert')).toContainText('오류: 가이드를 불러오지 못했어요')
    await expect(guideArea(page).getByRole('alert')).toContainText(TITLE)
    await expect(page).toHaveURL(/\/$/)
    await expect(page.getByRole('heading', { level: 1, name: '과목' })).toBeVisible()
    // 다른 가이드는 그대로 누를 수 있다
    await expect(guideLink(page, '예시: 두 번째 가이드')).toBeVisible()
    await expect(retry).toBeFocused()

    // 다시 시도. 브라우저가 실패한 모듈을 기억하면 두 번째 실패에서 페이지를 새로 고친다. 어느 쪽이든 결국 열려야 한다.
    await retry.click()
    await expect
      .poll(async () => {
        if (new URL(page.url()).pathname === GUIDE) return true
        const again = guideArea(page).getByRole('button', { name: `${TITLE} 다시 시도` })
        if (await again.isVisible().catch(() => false)) await again.click({ timeout: 500 }).catch(() => {})
        else if (await guideLink(page).isVisible().catch(() => false)) await guideLink(page).click({ timeout: 500 }).catch(() => {})
        return false
      }, { timeout: 15_000 })
      .toBe(true)
    await expect(stepHeading(page, 0)).toBeVisible()
  })

  test('여는 중에 다른 가이드를 누르면 나중에 누른 가이드가 열린다 (흐름 E8)', async ({ page }) => {
    // 두 가이드 파일을 모두 붙잡아 둔다. 먼저 누른 쪽을 먼저 풀어도 목록에 머물러야 한다.
    const gate = () => {
      let release: () => void = () => {}
      const held = new Promise<void>((resolve) => { release = resolve })
      return { held, release: () => release() }
    }
    const first = gate()
    const second = gate()
    await page.route(GUIDE_FILE, async (route) => { await first.held; await route.continue() })
    await page.route('**/sample-second.json*', async (route) => { await second.held; await route.continue() })
    const opening = (title: string) => guideArea(page).locator('[data-guide-target="link"]').filter({ hasText: title }).filter({ hasText: '여는 중…' })

    await page.goto('/')
    await guideLink(page).click()
    await expect(opening(TITLE)).toHaveCount(1)
    await guideLink(page, '예시: 두 번째 가이드').click()
    await expect(opening('예시: 두 번째 가이드')).toHaveCount(1)
    await expect(opening(TITLE)).toHaveCount(0)
    await expect(guideArea(page).getByRole('status')).toHaveText('예시: 두 번째 가이드 여는 중…')

    // 먼저 누른 가이드가 다 받아져도 이동하지 않는다
    first.release()
    await page.waitForTimeout(500)
    await expect(page).toHaveURL(/\/$/)
    await expect(opening('예시: 두 번째 가이드')).toHaveCount(1)

    second.release()
    await expect(page).toHaveURL(/\/guides\/sample-second$/)
    await expect(page.getByRole('heading', { level: 1, name: '예시: 두 번째 가이드' })).toBeVisible()
  })

  test('주소로 바로 들어와서: 닫기 막대와 오류, 다시 시도가 보이고, 다시 시도하면 열린다', async ({ page }) => {
    let blocked = false
    await page.route(GUIDE_FILE, (route) => {
      if (blocked) return route.continue()
      blocked = true
      return route.abort()
    })
    await page.goto(GUIDE)
    await expect(page.getByRole('heading', { name: '가이드를 불러오지 못했어요' })).toBeVisible()
    await expect(page.getByRole('button', { name: '닫기' })).toBeVisible()
    // 다시 시도를 누른 뒤 불러오는 동안에는 버튼이 없다. 보일 때만 짧게 누른다(없는 버튼을 기다리며 멈추지 않게).
    await expect
      .poll(async () => {
        if (await stepHeading(page, 0).isVisible().catch(() => false)) return true
        const retry = page.getByRole('button', { name: '다시 시도' })
        if (await retry.isVisible().catch(() => false)) await retry.click({ timeout: 500 }).catch(() => {})
        return false
      }, { timeout: 15_000 })
      .toBe(true)
  })
})

test('AC-10 주소로 바로 들어와 두 번 실패하면 다시 시도가 페이지를 새로 고쳐 연다 (MEG-305)', async ({ page }) => {
  // 처음 두 번은 가이드 파일 요청을 막는다. 같은 탭에서 다시 받아도 실패하는 경우를 흉내 낸다.
  // 새로 고쳤는지는 window에 남긴 표시가 사라졌는지로 본다(다시 부르기만 하면 표시가 남는다).
  let blocked = true
  let aborts = 0
  await page.route(GUIDE_FILE, (route) => {
    if (!blocked) return route.continue()
    aborts += 1
    return route.abort()
  })
  await page.goto(GUIDE)
  const failed = page.getByRole('heading', { name: '가이드를 불러오지 못했어요' })
  const retry = page.getByRole('button', { name: '다시 시도' })
  await expect(failed).toBeVisible()
  expect(aborts).toBe(1)
  await page.evaluate(() => {
    ;(window as { __beforeReload?: boolean }).__beforeReload = true
  })

  // 첫 실패 뒤: 새로 고치지 않고 다시 불러온다(그래도 막혀 있어 다시 실패한다)
  await retry.click()
  await expect.poll(() => aborts).toBe(2)
  await expect(failed).toBeVisible()
  expect(await page.evaluate(() => (window as { __beforeReload?: boolean }).__beforeReload)).toBe(true)

  // 두 번째 실패 뒤: 페이지를 새로 고치고, 이번에는 받아서 연다
  blocked = false
  await retry.click()
  await expect(stepHeading(page, 0)).toBeVisible()
  expect(await page.evaluate(() => (window as { __beforeReload?: boolean }).__beforeReload)).toBeUndefined()
  await expect(page).toHaveURL(new RegExp(`${GUIDE}$`))
})

test('불러오는 중에 과목을 바꾸면 다 받아도 가이드로 이동하지 않는다 (흐름 E7)', async ({ page }) => {
  let release: () => void = () => {}
  const held = new Promise<void>((resolve) => { release = resolve })
  await page.route(GUIDE_FILE, async (route) => { await held; await route.continue() })
  await page.goto('/')
  await guideLink(page).click()
  await expect(guideArea(page).locator('[data-guide-target="link"]').filter({ hasText: '여는 중…' })).toHaveCount(1)
  await page.getByRole('group', { name: '과목 선택' }).getByRole('button', { name: '네트워크' }).click()
  await expect(page).toHaveURL(/subject_id=1/)
  release()
  // 받은 뒤에도 목록에 머물고, 항목은 원래 모양으로 돌아온다
  await expect(guideArea(page).locator('[data-guide-target="link"]').filter({ hasText: '여는 중…' })).toHaveCount(0)
  await page.waitForTimeout(300)
  await expect(page).toHaveURL(/\/\?subject_id=1$/)
  await expect(guideLink(page)).toBeVisible()
  await expect(guideArea(page).getByRole('status')).toHaveText('')
})

test('불러오는 중에 과목을 바꿨다가 처음 과목으로 돌아와도 이동하지 않는다 (흐름 E7)', async ({ page }) => {
  let release: () => void = () => {}
  const held = new Promise<void>((resolve) => { release = resolve })
  await page.route(GUIDE_FILE, async (route) => { await held; await route.continue() })
  await page.goto('/')
  await guideLink(page).click()
  await expect(guideArea(page).locator('[data-guide-target="link"]').filter({ hasText: '여는 중…' })).toHaveCount(1)
  const chips = page.getByRole('group', { name: '과목 선택' })
  await chips.getByRole('button', { name: '네트워크' }).click()
  await expect(page).toHaveURL(/subject_id=1/)
  await chips.getByRole('button', { name: '전체' }).click()
  await expect(page).toHaveURL(/\/$/)
  release()
  await expect(guideArea(page).locator('[data-guide-target="link"]').filter({ hasText: '여는 중…' })).toHaveCount(0)
  await page.waitForTimeout(300)
  await expect(page).toHaveURL(/\/$/)
})

test('불러오는 중에 과목을 바꾼 뒤 실패하면 오류를 띄우지 않고 원래 모양으로 돌아온다 (흐름 E7)', async ({ page }) => {
  let release: () => void = () => {}
  const held = new Promise<void>((resolve) => { release = resolve })
  await page.route(GUIDE_FILE, async (route) => { await held; await route.abort() })
  await page.goto('/')
  await guideLink(page).click()
  await expect(guideArea(page).locator('[data-guide-target="link"]').filter({ hasText: '여는 중…' })).toHaveCount(1)
  const chip = page.getByRole('group', { name: '과목 선택' }).getByRole('button', { name: '네트워크' })
  await chip.click()
  await expect(page).toHaveURL(/subject_id=1/)
  release()
  await expect(guideArea(page).locator('[data-guide-target="link"]').filter({ hasText: '여는 중…' })).toHaveCount(0)
  await expect(guideArea(page).getByRole('alert')).toHaveCount(0)
  await expect(guideLink(page)).toBeVisible()
})

test('AC-10 목록에서 두 번 실패하면 다시 시도가 가이드 주소를 새로 불러와 연다 (MEG-305 대체 경로)', async ({ page }) => {
  let blocked = true
  let aborts = 0
  await page.route(GUIDE_FILE, (route) => {
    if (!blocked) return route.continue()
    aborts += 1
    return route.abort()
  })
  await page.goto('/')
  await page.evaluate(() => {
    ;(window as { __beforeReload?: boolean }).__beforeReload = true
  })
  const retry = guideArea(page).getByRole('button', { name: `${TITLE} 다시 시도` })
  await guideLink(page).click()
  await expect(retry).toBeVisible()
  expect(aborts).toBe(1)

  // 첫 실패 뒤: 같은 탭에서 다시 받는다(그래도 막혀 있어 다시 실패한다)
  await retry.click()
  await expect.poll(() => aborts).toBe(2)
  await expect(retry).toBeVisible()
  expect(await page.evaluate(() => (window as { __beforeReload?: boolean }).__beforeReload)).toBe(true)

  // 두 번째 실패 뒤: 가이드 주소를 새로 불러오고, 이번에는 받아서 연다
  blocked = false
  await retry.click()
  await expect(page).toHaveURL(new RegExp(`${GUIDE}$`))
  await expect(stepHeading(page, 0)).toBeVisible()
  expect(await page.evaluate(() => (window as { __beforeReload?: boolean }).__beforeReload)).toBeUndefined()
})

test('AC-11 가이드를 보는 동안 기록 요청을 보내지 않는다', async ({ page }) => {
  // 가짜 API를 거치지 않고 네트워크로 나가는 /api/ 요청도 함께 본다
  let guideOpen = false
  const network: string[] = []
  page.on('request', (request) => {
    if (guideOpen && new URL(request.url()).pathname.startsWith('/api/')) network.push(request.url())
  })
  await openFromList(page)
  guideOpen = true
  // 기록 장치가 동작하는지 먼저 본다: 노트 목록 화면은 E04를 불렀다
  expect(await page.evaluate(() => (globalThis as { __mockApiCalls?: string[] }).__mockApiCalls ?? [])).toEqual(expect.arrayContaining([expect.stringMatching(/^GET \/api\/notes/)]))
  // 목록 화면에서 부른 요청은 빼고, 가이드 화면에 들어온 뒤의 요청만 본다
  await page.evaluate(() => {
    ;(globalThis as { __mockApiCalls?: string[] }).__mockApiCalls = []
  })
  for (const n of [1, 2]) {
    await nextButton(page).click()
    await expectStep(page, n)
  }
  await progress(page).getByRole('button', { name: '1 단계 준비' }).click()
  await expectStep(page, 0)
  const calls = await page.evaluate(() => (globalThis as { __mockApiCalls?: string[] }).__mockApiCalls ?? [])
  expect(calls).toEqual([])
  expect(network).toEqual([])
})

// MEG-328 진행 바와 덩어리 형식(캔버스 G3, 2026-12-02 김준성 승인). 덩어리 형식 합성 예시(fixtures/valid/sample-blocks)는
// 개발 미리보기로 연다(공개 목록에 없는 예시라서). 예전 형식(sample-handshake)은 위 시험들이 그대로 확인한다.
test.describe('MEG-328 진행 바와 덩어리 형식', () => {
  const BLOCKS = '/dev/guide?slug=sample-blocks'
  const blockHeading = (page: Page, name: string) => page.getByRole('heading', { level: 2, name })

  test('AC-1·AC-9 칸을 누르면 그 단계로 가고 제목으로 초점이 가며, 지나온 칸을 화면 낭독기에도 알린다', async ({ page }) => {
    await page.setViewportSize({ width: 1366, height: 900 })
    await page.goto(BLOCKS)
    await expect(blockHeading(page, STEPS[0])).toBeVisible()
    await expect(progress(page).locator('ol').getByRole('button')).toHaveCount(4)
    await progress(page).getByRole('button', { name: '3 단계 답' }).click()
    await expect(blockHeading(page, STEPS[2])).toBeFocused()
    await expect(progress(page).locator('[aria-current="step"]')).toHaveCount(1)
    await expect(progress(page).locator('[aria-current="step"]')).toHaveAccessibleName('3 단계 답')
    await expect(progress(page).getByRole('button', { name: '1 단계 준비 (지나옴)' })).toBeVisible()
    await expect(progress(page).getByRole('button', { name: '부록 전체 흐름' })).not.toHaveAccessibleName(/지나옴/)
  })

  test('AC-3 아래 「다음: …」 링크로 넘기면 제목으로 초점이 가고, 마지막 칸에는 링크가 없으며 다음이 막힌다', async ({ page }) => {
    await page.goto(BLOCKS)
    const link = page.getByRole('button', { name: '다음: 인사' })
    await link.scrollIntoViewIfNeeded()
    await link.click()
    await expect(blockHeading(page, STEPS[1])).toBeFocused()
    await page.getByRole('button', { name: '다음: 답' }).click()
    await page.getByRole('button', { name: '다음: 전체 흐름' }).click()
    await expect(blockHeading(page, '1~3단계를 시간 순서로 다시 봐요')).toBeVisible()
    await expect(page.getByRole('button', { name: /^다음: / })).toHaveCount(0)
    await expect(nextButton(page)).toBeDisabled()
    await expect(prevButton(page)).toBeEnabled()
  })

  test('AC-4·AC-5 이번 상황·알아 둘 개념·용어 설명·직접 확인을 그린다', async ({ page }) => {
    await page.setViewportSize({ width: 1366, height: 900 })
    await page.goto(BLOCKS)
    // 1단계: 상황 2줄, 본문에 번호 목록이 없어 번호를 붙인다
    await expect(page.getByRole('heading', { level: 3, name: '이번 상황' })).toBeVisible()
    await expect(page.locator('ol').filter({ hasText: '클라이언트와 서버가 막 켜졌어요.' })).toHaveCount(1)
    await expect(page.getByRole('heading', { level: 3, name: '알아 둘 개념' })).toBeVisible()
    await expect(page.locator('strong', { hasText: '번호' }).first()).toBeVisible()
    const check = page.getByRole('complementary', { name: '예시 서버에서는?' })
    await expect(check).toContainText('직접 확인')
    await expect(check.locator('time')).toHaveAttribute('datetime', '2026-12-02')

    // 2단계: 장면 두 개, 본문에 번호 목록이 있어 상황은 번호 없는 줄. 용어 상자와 그림이 본문 사이에 온다
    await progress(page).getByRole('button', { name: '2 단계 인사' }).click()
    await expect(page.getByRole('heading', { level: 3, name: '이번 상황 · 장면 1 · 보내기 전' })).toBeVisible()
    await expect(page.getByRole('heading', { level: 3, name: '이번 상황 · 장면 2 · 보낸 뒤' })).toBeVisible()
    await expect(page.locator('ul').filter({ hasText: '서버에 인사가 닿았어요.' })).toHaveCount(1)
    await expect(page.locator('ol').filter({ hasText: '서버에 인사가 닿았어요.' })).toHaveCount(0)
    await expect(page.getByRole('heading', { level: 3, name: '알아 둘 개념(이어서)' })).toHaveCount(1)
    const term = page.getByRole('complementary', { name: '번호란?' })
    await expect(term).toContainText('용어 설명')
    await expect(term.locator('time')).toHaveCount(0)
    await expect(page.locator('li li', { hasText: '번호 100을 실어요.' })).toHaveCount(1)
  })

  for (const [width, narrow] of [[1366, false], [1200, false], [1199, true], [1024, true], [375, true]] as const) {
    test(`AC-2 ${width}px: 가로로 넘치지 않고 ${narrow ? '좁은' : '넓은'} 진행 바이며 칸과 버튼이 44px 이상이다`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 })
      await page.goto(BLOCKS)
      await expect(blockHeading(page, STEPS[0])).toBeVisible()
      const pos = progress(page).getByText('1 / 3단계 · 준비', { exact: true })
      if (narrow) await expect(pos).toBeVisible()
      else await expect(pos).toBeHidden()
      for (const n of [0, 1, 2, 3]) {
        if (n > 0) await nextButton(page).click()
        expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0)
      }
      // 마지막 칸으로 왔을 때 지금 칸이 진행 바 안에 보인다(좁은 화면은 가로로 밀어 보여 준다)
      const current = progress(page).locator('[aria-current="step"]')
      const inStrip = await current.evaluate((el) => {
        const strip = el.closest('ol')!.parentElement!.getBoundingClientRect()
        const r = el.getBoundingClientRect()
        return r.left >= strip.left - 1 && r.right <= strip.right + 1
      })
      expect(inStrip).toBe(true)
      for (const box of await progress(page).getByRole('button').evaluateAll((els) => els.map((el) => el.getBoundingClientRect().height))) {
        expect(box).toBeGreaterThanOrEqual(44)
      }
    })
  }

  // 320px: 칸 네 개(84px 이상)가 진행 바보다 넓어 가로로 밀린다. 부록까지 갔다가 첫 칸으로 돌아와도 지금 칸이 보여야 한다.
  test('AC-2 320px: 진행 바가 가로로 밀리고 지금 칸이 늘 보인다', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 800 })
    await page.goto(BLOCKS)
    await expect(blockHeading(page, STEPS[0])).toBeVisible()
    const strip = progress(page).locator('ol').locator('..')
    expect(await strip.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true)
    const currentInStrip = () =>
      progress(page)
        .locator('[aria-current="step"]')
        .evaluate((el) => {
          const s = el.closest('ol')!.parentElement!.getBoundingClientRect()
          const r = el.getBoundingClientRect()
          return r.left >= s.left - 1 && r.right <= s.right + 1
        })
    for (let n = 1; n <= 3; n++) {
      await nextButton(page).click()
      expect(await currentInStrip()).toBe(true)
    }
    expect(await strip.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0)
    for (let n = 1; n <= 3; n++) {
      await page.getByRole('button', { name: '이전' }).click()
      expect(await currentInStrip()).toBe(true)
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0)
  })
})

// MEG-400 가이드에도 로그인한 사용자의 계정 메뉴를 둔다(F4-6g).
const account = (page: Page) => page.getByRole('button', { name: /^내 계정/ })
async function login(page: Page, email: string) {
  await page.goto('/login')
  await page.getByLabel('이메일').fill(email)
  await page.getByLabel('비밀번호').fill('example-password')
  await page.getByRole('button', { name: '로그인' }).click()
  await expect(page).not.toHaveURL(/\/login$/)
}

for (const { who, email, items } of [
  { who: '운영자', email: 'operator@example.test', items: ['운영자 메뉴', '내 정보', '로그아웃'] },
  { who: '일반 사용자', email: 'member@example.test', items: ['내 정보', '로그아웃'] },
]) {
  test(`MEG-400 ${who}는 가이드와 볼 수 없는 가이드에서 계정 메뉴를 연다`, async ({ page }) => {
    await login(page, email)
    for (const path of [GUIDE, '/guides/not-listed']) {
      await goInApp(page, path)
      await account(page).click()
      await expect(page.getByRole('menuitem')).toHaveText(items)
      await page.keyboard.press('Escape')
      await expect(account(page)).toBeFocused()
    }
  })
}

test('MEG-400 방문자의 가이드에는 계정 아이콘이 없다', async ({ page }) => {
  await page.goto(GUIDE)
  await expect(stepHeading(page, 0)).toBeVisible()
  await expect(account(page)).toHaveCount(0)
})

test('MEG-400 방문자의 볼 수 없는 가이드는 PC에서도 헤더가 그대로다', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 })
  await page.goto('/guides/not-listed')
  await expect(page.getByRole('heading', { level: 1, name: '이 가이드는 지금 볼 수 없어요' })).toBeVisible()
  await expect(account(page)).toHaveCount(0)
  // 로그인한 사용자의 넓은 헤더(왼쪽 여백 16px)가 아니라 원래 여백이다.
  expect((await page.getByRole('banner').getByRole('link', { name: '목록' }).boundingBox())?.x).toBe(8)
})

test('MEG-400 가이드에서 내 정보를 다녀와도 닫기는 연 목록으로 돌아간다', async ({ page }) => {
  // 라우터의 기록 번호가 이어지도록 goInApp을 쓰지 않는다. 운영자는 로그인하면 바로 노트 목록으로 간다.
  await login(page, 'operator@example.test')
  await page.getByRole('group', { name: '과목 선택' }).getByRole('button', { name: '네트워크' }).click()
  await expect(page).toHaveURL(/subject_id=1/)
  await guideLink(page).click()
  await expect(stepHeading(page, 0)).toBeVisible()
  await account(page).click()
  await page.getByRole('menuitem', { name: '내 정보' }).click()
  await expect(page.getByRole('heading', { level: 1, name: '내 정보' })).toBeVisible()
  // 빠르게 두 번 눌러도 한 칸만 돌아간다
  await page.getByRole('link', { name: '돌아가기' }).evaluate((el: HTMLElement) => { el.click(); el.click() })
  await expect(stepHeading(page, 0)).toBeVisible()
  await page.getByRole('button', { name: '닫기' }).click()
  await expect(page).toHaveURL(/\/\?subject_id=1$/)
  await expect(guideLink(page)).toBeFocused()
})
