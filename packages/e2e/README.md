# Browser tests

Google Chrome, driven by [Playwright](https://playwright.dev), against a real Dendrop server,
the way people use it. Each test makes its own accounts, so they run in parallel.

| File | What it checks |
| --- | --- |
| `tests/sign-in.spec.ts` | Making an account, signing out and back in, a wrong password, a taken username |
| `tests/dm.spec.ts` | Friend requests, a DM arriving live both ways, history after a reload |
| `tests/encrypted-dm.spec.ts` | Encrypted DMs read on both sides, only ciphertext from the server's API, unlocking on a new device, a wrong passphrase |
| `tests/kept-messages.spec.ts` | Messages kept on the device: sealed on disk, opening without the server (plain and encrypted chats), off by default in a browser, deleted on sign-out |
| `tests/disappearing.spec.ts` | Turning disappearing messages on and off from the chat header, seen by both people, and new messages getting the timer |
| `tests/calls.spec.ts` | An encrypted voice call ringing, being answered, connecting with both people and hanging up |

## Running them

```sh
npm run build        # the server and web client the tests start
npm run test:e2e
```

`start-server.mjs` starts the built server on 127.0.0.1:18555 with a new, empty data folder
(deleted afterwards) and open sign-up; `global-setup.ts` makes the admin account. The page is
served from 127.0.0.1, which browsers treat as secure, so encryption works without HTTPS.

The tests use your installed Google Chrome (`channel: "chrome"`). Without it, run
`npx playwright install chrome` once.

**Calls** need a LiveKit server binary. Without one the call test is skipped. CI downloads the
same version the Docker image ships; to run it locally:

```sh
curl -fsSL https://github.com/livekit/livekit/releases/download/v1.9.12/livekit_1.9.12_linux_amd64.tar.gz | tar xz -C /tmp
DENDROP_LIVEKIT_BIN=/tmp/livekit-server npm run test:e2e
```

Chrome gets a fake microphone and camera, so nothing real is recorded.

When a test fails, `packages/e2e/test-results/` has a screenshot and a trace
(`npx playwright show-trace <trace.zip>`); in CI they're attached to the run as
`browser-test-report`.
