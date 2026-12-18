import { APIRequestContext, Browser, BrowserContext, Page, expect } from '@playwright/test';
import { randomBytes } from 'crypto';

const BACKEND_PORT = Number(process.env.E2E_BACKEND_PORT || 3100);
export const API = `http://localhost:${BACKEND_PORT}/api/v1`;

/** Short call timeouts passed to the backend so the timeout cases finish in seconds. */
export const RING_TIMEOUT_MS = 4_000;
export const DISCONNECT_GRACE_MS = 3_000;
export const CLEANUP_INTERVAL_MS = 1_000;

export type TestUser = { id: string; username: string; password: string; token: string };

/** Keeps every RTCPeerConnection the page creates, so tests can read its stats. */
function trackPeerConnections() {
  const w = window as unknown as { __pcs: RTCPeerConnection[] };
  w.__pcs = [];
  const Original = window.RTCPeerConnection;
  const Tracked = function (this: unknown, ...args: ConstructorParameters<typeof RTCPeerConnection>) {
    const pc = new Original(...args);
    w.__pcs.push(pc);
    return pc;
  } as unknown as typeof RTCPeerConnection;
  Tracked.prototype = Original.prototype;
  window.RTCPeerConnection = Tracked;
}

/** Audio bytes received over the page's latest peer connection. */
export function receivedAudioBytes(page: Page): Promise<number> {
  return page.evaluate(async () => {
    const pcs = (window as unknown as { __pcs: RTCPeerConnection[] }).__pcs;
    const pc = pcs[pcs.length - 1];
    if (!pc) return 0;
    let bytes = 0;
    (await pc.getStats()).forEach((report) => {
      if (report.type === 'inbound-rtp' && report.kind === 'audio') bytes += report.bytesReceived || 0;
    });
    return bytes;
  });
}

/** Registers a fresh, uniquely named user so tests never depend on each other's data. */
export async function createUser(request: APIRequestContext, prefix: string): Promise<TestUser> {
  const username = `e2e_${prefix}_${randomBytes(4).toString('hex')}`;
  const password = `${randomBytes(8).toString('hex')}Aa1!`;

  const registered = await request.post(`${API}/auth/register`, { data: { username, password } });
  expect(registered.ok(), `register ${username}: ${await registered.text()}`).toBeTruthy();
  const { id } = await registered.json();

  const login = await request.post(`${API}/auth/login`, { data: { username, password } });
  expect(login.ok(), `login ${username}`).toBeTruthy();
  const { accessToken } = await login.json();

  return { id, username, password, token: accessToken };
}

/** Opens the app in its own browser context (separate storage) and signs the user in. */
export async function openApp(
  browser: Browser,
  user: TestUser,
  options: { microphone?: boolean } = {},
): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({
    permissions: options.microphone === false ? [] : ['microphone'],
  });
  const page = await context.newPage();
  await page.addInitScript(trackPeerConnections);
  await page.goto('/');
  await page.getByPlaceholder('Enter your username').fill(user.username);
  await page.getByPlaceholder('Enter your password').fill(user.password);
  await page.locator('button[type=submit]').click();
  await expect(page.getByText(`Logged in as ${user.username}`)).toBeVisible();
  return { context, page };
}

export async function openTab(page: Page, name: 'Contacts' | 'Calls') {
  await page.locator(`button:has-text("${name}")`).first().click();
}

/** Calls `callee` from the Contacts list, waiting until they show up as online. */
export async function startCall(caller: Page, callee: TestUser) {
  await openTab(caller, 'Contacts');
  const callButton = caller.getByTitle(`Call ${callee.username}`);
  await expect(callButton).toBeEnabled();
  await callButton.click();
}

export function incomingCall(page: Page) {
  return page.getByText('Incoming Call');
}

export async function acceptCall(callee: Page) {
  const accept = callee.getByRole('button', { name: /Accept/ });
  // Enabled once the caller's offer has arrived.
  await expect(accept).toBeEnabled();
  // The button pulses forever, so Playwright never sees it as "stable".
  await accept.click({ force: true });
}

export function endCallButton(page: Page) {
  return page.locator('button[class*="endButton"]').first();
}

/** Number of <audio> elements that are actually playing a remote stream. */
export function playingAudioCount(page: Page) {
  return page.evaluate(
    () => [...document.querySelectorAll('audio')].filter((a) => a.srcObject && !a.paused).length,
  );
}

export async function waitForConnected(page: Page) {
  await expect(page.getByText(/Connected/)).toBeVisible({ timeout: 20_000 });
}

/** Status of the caller's most recent call, read from the API ("active", "ended", ...). */
export async function lastCallStatus(request: APIRequestContext, caller: TestUser): Promise<string | undefined> {
  const res = await request.get(`${API}/calls/history`, {
    headers: { Authorization: `Bearer ${caller.token}` },
  });
  expect(res.ok()).toBeTruthy();
  const calls: Array<{ status: string }> = await res.json();
  return calls[0]?.status;
}
