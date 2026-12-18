# End-to-end call tests

Playwright drives two browsers with a fake microphone against the real backend and frontend,
and checks the call lifecycle:

| Test | What it guards |
| --- | --- |
| both sides hear each other, on any tab, until hang-up | audio arrives both ways; the caller's audio keeps playing off the Calls tab; hang-up ends the call |
| cancelling before an answer closes the callee incoming screen | the callee is told when the caller gives up |
| an unanswered call ends after the ring timeout | ringing calls do not stay `active` |
| the call ends when the other side disconnects | a closed tab ends the call for the peer |
| a denied microphone shows an error and does not leave the callee ringing | the caller gets feedback |

Each test registers its own users with random names, so tests do not depend on each other.

## Run

You need a running Postgres and an **empty, throwaway** database for the tests:
the backend applies migrations to it and the tests create users there.

```bash
docker exec dip_postgres psql -U postgres -c 'create database dip_e2e;'
```

```bash
cd tests/e2e
npm install
E2E_DATABASE_URL=postgresql://postgres:postgres@localhost:5432/dip_e2e npm test
```

Playwright starts the backend on port 3100 and the frontend on port 3101 and stops them afterwards.
The whole run takes about a minute and a half, mostly server start-up.

- **Browser.** Either install Playwright's Chromium (`npx playwright install chromium`)
  or use an installed Chrome: `E2E_CHROME_PATH=/usr/bin/google-chrome`.
- **Database safety.** `E2E_DATABASE_URL` is required and must be on localhost
  (set `E2E_ALLOW_REMOTE_DB=1` to override). The backend's own `.env` is never used for the tests.
- **Short timeouts.** The tests start the backend with `CALL_RING_TIMEOUT_MS=4000`,
  `CALL_DISCONNECT_GRACE_MS=3000` and `CALL_CLEANUP_INTERVAL_MS=1000` (defaults: 30s, 15s, 10s).
- **Ports.** Override with `E2E_BACKEND_PORT` and `E2E_FRONTEND_PORT`.
- **Debugging.** `npm run test:headed` shows the browsers; failed tests keep a trace,
  open it with `npx playwright show-trace test-results/<test>/trace.zip`.
