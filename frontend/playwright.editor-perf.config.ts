import { defineConfig } from '@playwright/test'

// MEG-225 속도 목표 시험(입력 반응 200ms 이하, 1만 자 넘는 본문의 미리보기 반영 2초 이하). 로컬 전용이다.
// 운영 빌드(vite build + preview)를 다른 시험 없이 혼자 띄워 잰다. 개발 서버·병렬 실행에서는 값이 흔들려 기본 스위트에서 뺐다.
// 실행: npx playwright test -c playwright.editor-perf.config.ts
export default defineConfig({
  testDir: './tests',
  testMatch: ['markdownEditorPerf.spec.ts'],
  workers: 1,
  retries: 0,
  reporter: [['list']],
  use: { baseURL: 'http://127.0.0.1:4190', browserName: 'chromium', trace: 'retain-on-failure' },
  webServer: {
    command: 'npx vite build --outDir dist-perf && npx vite preview --outDir dist-perf --host 127.0.0.1 --port 4190 --strictPort',
    url: 'http://127.0.0.1:4190',
    env: { VITE_API_MOCK: 'false', VITE_CS_AGENT_DISABLED: '1' },
    reuseExistingServer: false,
    timeout: 180_000,
  },
})
