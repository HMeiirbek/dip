import { BrowserContext, Page, expect, test } from '@playwright/test';
import {
  DISCONNECT_GRACE_MS,
  RING_TIMEOUT_MS,
  TestUser,
  acceptCall,
  createUser,
  endCallButton,
  incomingCall,
  lastCallStatus,
  openApp,
  openTab,
  playingAudioCount,
  receivedAudioBytes,
  startCall,
  waitForConnected,
} from './helpers';

/**
 * Call lifecycle between two real browsers with a fake microphone:
 * the caller ("alice") calls the callee ("bob") from the Contacts list.
 */
test.describe('calls', () => {
  let alice: TestUser;
  let bob: TestUser;
  let aliceCtx: BrowserContext;
  let bobCtx: BrowserContext;
  let alicePage: Page;
  let bobPage: Page;

  test.beforeEach(async ({ browser, request }) => {
    alice = await createUser(request, 'alice');
    bob = await createUser(request, 'bob');
    ({ context: aliceCtx, page: alicePage } = await openApp(browser, alice));
    ({ context: bobCtx, page: bobPage } = await openApp(browser, bob));
  });

  test.afterEach(async () => {
    await aliceCtx?.close();
    await bobCtx?.close();
  });

  test('both sides hear each other, on any tab, until hang-up', async ({ request }) => {
    await startCall(alicePage, bob);
    // The caller is taken to the call screen, where hang-up is available.
    await expect(endCallButton(alicePage)).toBeVisible();

    await acceptCall(bobPage);
    await waitForConnected(alicePage);
    await waitForConnected(bobPage);

    // Audio keeps arriving on both sides.
    const aliceBefore = await receivedAudioBytes(alicePage);
    const bobBefore = await receivedAudioBytes(bobPage);
    await expect.poll(() => receivedAudioBytes(alicePage)).toBeGreaterThan(aliceBefore);
    await expect.poll(() => receivedAudioBytes(bobPage)).toBeGreaterThan(bobBefore);

    // Remote audio plays for both, and keeps playing when the caller leaves the Calls tab.
    await expect.poll(() => playingAudioCount(alicePage)).toBe(1);
    await expect.poll(() => playingAudioCount(bobPage)).toBe(1);
    await openTab(alicePage, 'Contacts');
    await expect.poll(() => playingAudioCount(alicePage)).toBe(1);

    await openTab(alicePage, 'Calls');
    await endCallButton(alicePage).click();

    await expect(endCallButton(bobPage)).toBeHidden();
    await expect.poll(() => playingAudioCount(alicePage)).toBe(0);
    await expect.poll(() => lastCallStatus(request, alice)).toBe('ended');
  });

  test('cancelling before an answer closes the callee incoming screen', async ({ request }) => {
    await startCall(alicePage, bob);
    await expect(incomingCall(bobPage)).toBeVisible();

    await endCallButton(alicePage).click();

    await expect(incomingCall(bobPage)).toBeHidden();
    await expect.poll(() => lastCallStatus(request, alice)).toBe('ended');
  });

  test('an unanswered call ends after the ring timeout', async ({ request }) => {
    await startCall(alicePage, bob);
    await expect(incomingCall(bobPage)).toBeVisible();

    const timeout = RING_TIMEOUT_MS + 10_000;
    await expect(incomingCall(bobPage)).toBeHidden({ timeout });
    await expect(endCallButton(alicePage)).toBeHidden({ timeout });
    await expect.poll(() => lastCallStatus(request, alice)).toBe('ended');
  });

  test('the call ends when the other side disconnects', async ({ request }) => {
    await startCall(alicePage, bob);
    await acceptCall(bobPage);
    await waitForConnected(alicePage);

    await bobCtx.close(); // the callee's tab is gone for good

    const timeout = DISCONNECT_GRACE_MS + 10_000;
    await expect.poll(() => lastCallStatus(request, alice), { timeout }).toBe('ended');
    await expect(endCallButton(alicePage)).toBeHidden({ timeout });
  });
});

test('a denied microphone shows an error and does not leave the callee ringing', async ({ browser, request }) => {
  const alice = await createUser(request, 'alice');
  const bob = await createUser(request, 'bob');
  const caller = await openApp(browser, alice, { microphone: false });
  const callee = await openApp(browser, bob);
  try {
    await startCall(caller.page, bob);

    await expect(caller.page.getByText('Нет доступа к микрофону')).toBeVisible();
    await expect(incomingCall(callee.page)).toBeHidden();
    await expect.poll(() => lastCallStatus(request, alice)).toBe('ended');
  } finally {
    await caller.context.close();
    await callee.context.close();
  }
});
