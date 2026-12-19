# Proposal

## Why

Buddy currently opens its exported interface inside Electron. Serving the same interface from the published HTTPS backend will let users practise from a browser without installing Electron or running Go locally, while the browser's secure-context microphone permission protects audio capture.

## What Changes

- Make the Buddy conversation interface usable from the backend's HTTPS origin in a supported desktop browser.
- Reuse the deployed Go backend's `/v1/turns` voice flow so recording, transcript, and reply come from the same service as Electron; do not require a local Go process or client-side provider key.
- Integrate the account-access flow from task 19 so users can sign in and account settings come from the server.
- Explain denied or unavailable microphone permission in browser terms, allow retry, and do not create or upload a turn when access is denied.
- Add browser E2E coverage for sign-in state, microphone allow/deny, and a complete voice turn against a fake backend.

## Capabilities

### New Capabilities

- `browser-client`: opening Buddy in a browser over HTTPS, signing in, capturing voice with browser permission, and using the shared backend.

### Modified Capabilities

None.

## Impact

- The exported Next.js UI and its browser-only runtime path; Go's existing same-origin static UI and voice API deployment.
- Browser account-session handling from task 19 and mic permission errors in the conversation screen.
- Playwright browser tests using fake microphone input and fake AI services; no real provider keys are needed for tests.
- Depends on task 19; task 19 depends on the HTTPS backend in task 18. No hosting provider is selected here, and browser sign-in redirect configuration must use the eventual HTTPS origin.
