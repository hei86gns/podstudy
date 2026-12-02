import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testDir: 'tests',
  timeout: 30_000,
  fullyParallel: false,
  workers: 1, // 模擬サーバーの状態を共有するので1つずつ
  reporter: [['list']],
  use: {
    baseURL: 'http://localhost:4321',
    serviceWorkers: 'allow',
  },
  webServer: {
    command: 'node tests/server.mjs',
    url: 'http://localhost:4321/index.html',
    reuseExistingServer: true, // 画面確認用に起動中のサーバーがあれば使う
  },
  projects: [
    { name: 'chromium-iphone', use: { ...devices['Pixel 7'], viewport: { width: 390, height: 844 } } },
    { name: 'webkit-iphone', use: { ...devices['iPhone 14'] }, testMatch: /smoke\.spec\.mjs/ },
    { name: 'chromium-desktop', use: { ...devices['Desktop Chrome'] }, testMatch: /smoke\.spec\.mjs/ },
  ],
});
