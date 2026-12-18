import { defineConfig } from '@playwright/test';
import { CLEANUP_INTERVAL_MS, DISCONNECT_GRACE_MS, RING_TIMEOUT_MS } from './specs/helpers';

/**
 * Starts the real backend and frontend and drives two browsers against them.
 *
 * E2E_DATABASE_URL must point at a throwaway Postgres database: the backend applies
 * migrations to it and the tests create users there. It is never taken from backend/.env.
 */
const databaseUrl = process.env.E2E_DATABASE_URL;
if (!databaseUrl) {
  throw new Error(
    'Set E2E_DATABASE_URL to a throwaway Postgres database, e.g.\n' +
      '  E2E_DATABASE_URL=postgresql://postgres:postgres@localhost:5432/dip_e2e npm test',
  );
}
const dbHost = new URL(databaseUrl).hostname;
if (!['localhost', '127.0.0.1', '::1'].includes(dbHost) && process.env.E2E_ALLOW_REMOTE_DB !== '1') {
  throw new Error(`E2E_DATABASE_URL points at "${dbHost}". Use a local database, or set E2E_ALLOW_REMOTE_DB=1.`);
}

const BACKEND_PORT = Number(process.env.E2E_BACKEND_PORT || 3100);
const FRONTEND_PORT = Number(process.env.E2E_FRONTEND_PORT || 3101);

export default defineConfig({
  testDir: './specs',
  // Calls between browsers are timing-sensitive; run one test at a time.
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  timeout: 60_000,
  expect: { timeout: 15_000 },
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  use: {
    baseURL: `http://localhost:${FRONTEND_PORT}`,
    viewport: { width: 1280, height: 800 },
    trace: 'retain-on-failure',
    launchOptions: {
      executablePath: process.env.E2E_CHROME_PATH || undefined,
      args: ['--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'],
    },
  },
  webServer: [
    {
      command: 'npm run start',
      cwd: '../../backend',
      url: `http://localhost:${BACKEND_PORT}/api/docs`,
      timeout: 180_000,
      reuseExistingServer: false,
      stdout: 'ignore',
      stderr: 'pipe',
      env: {
        DATABASE_URL: databaseUrl,
        PORT: String(BACKEND_PORT),
        JWT_SECRET: 'e2e-only-secret-not-used-anywhere-else',
        ENFORCE_SECURE_SIGNALING: 'false',
        CALL_RING_TIMEOUT_MS: String(RING_TIMEOUT_MS),
        CALL_DISCONNECT_GRACE_MS: String(DISCONNECT_GRACE_MS),
        CALL_CLEANUP_INTERVAL_MS: String(CLEANUP_INTERVAL_MS),
      },
    },
    {
      command: 'npm run start',
      cwd: '../../frontend',
      url: `http://localhost:${FRONTEND_PORT}`,
      timeout: 180_000,
      reuseExistingServer: false,
      stdout: 'ignore',
      // The dev proxy (frontend/src/setupProxy.js, ws: true) also forwards the hot-reload
      // socket to the backend and logs noisy ECONNRESET errors that do not affect tests.
      stderr: 'ignore',
      env: {
        PORT: String(FRONTEND_PORT),
        BROWSER: 'none',
        REACT_APP_BACKEND_PORT: String(BACKEND_PORT),
      },
    },
  ],
});
