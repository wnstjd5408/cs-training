import { defineConfig } from '@playwright/test'

// MEG-225 AC-5.5: 되돌리기 시험을 Firefox에서도 돌린다. 로컬 전용이다(CI 브라우저 추가는 별도 검토 대상).
// 처음 한 번 `npx playwright install firefox`가 필요하다.
export default defineConfig({
  testDir: './tests',
  testMatch: ['markdownEditorApply.spec.ts', 'markdownEditor.spec.ts'],
  workers: 1,
  retries: 0,
  reporter: [['list']],
  use: { baseURL: 'http://127.0.0.1:4189', browserName: 'firefox', trace: 'retain-on-failure' },
  webServer: {
    command: 'npm run dev -- --host 127.0.0.1 --port 4189 --strictPort',
    url: 'http://127.0.0.1:4189/dev/mockup',
    env: { VITE_API_MOCK: 'true', VITE_CS_AGENT_DISABLED: '1', VITE_CS_AGENT_WIKI_ENABLED: '' },
    reuseExistingServer: false,
  },
})
