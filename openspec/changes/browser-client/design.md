# Design

## Context

The Go server already serves the statically exported Next.js UI and APIs from one origin, and task 18 prepares that origin for HTTPS. The page uses relative API URLs. In the current recorder path, however, `getUserMedia` is followed by the local recognition worker even on HTTPS, and the permission error tells users to change macOS settings. Browser `getUserMedia` requires a secure context and can reject when permission is denied or no microphone is available. See proposal.md and `specs/browser-client/spec.md`. Reference: [MDN `getUserMedia`](https://developer.mozilla.org/en-US/docs/Web/API/MediaDevices/getUserMedia).

## Goals / Non-Goals

**Goals:**

- Use the static UI and voice APIs on the same published HTTPS origin.
- Make the browser's server transcript and reply authoritative, without requiring local Go or downloading a local transcription model.
- Make permission denial and unsupported browser APIs fail before any recording is submitted.
- Reuse task 19's first-party session cookie and protected account APIs.

**Non-Goals:**

- Selecting or deploying a hosting provider; task 18 owns that deployment.
- Supporting insecure remote origins or storing account tokens in browser storage.
- Replacing the backend transcription/reply providers or adding another browser-specific voice API.

## Decisions

- **Keep UI and API on the same origin.** The task 18 Go service serves `desktop/out` and `/v1/...` together. The browser opens the published HTTPS root, so relative requests and the HttpOnly account cookie stay same-origin without CORS. A separate static host was rejected because it would add CORS and credential configuration without a user-visible benefit.
- **Use one remote voice path in browser mode.** After a successful browser recording, send the original `MediaRecorder` Blob and current conversation context directly to `/v1/turns`. Display the returned server transcript and reply, and do not start or require the local Whisper worker or call `/v1/replies` in this mode. This fixes the current HTTPS path, which waits for local transcription before posting audio and can fail if the local model cannot load.
- **Integrate account access as a same-origin session.** The page asks the task 19 backend to begin sign-in, follows its HTTPS OIDC redirect, and returns with the backend-issued HttpOnly session cookie. Renderer JavaScript does not receive provider client secrets, ID tokens, or long-lived Buddy tokens. Sign-out calls the account endpoint, then clears in-memory account state and returns to the signed-out view.
- **Request microphone access only from the user's record action.** Check `isSecureContext`, `navigator.mediaDevices.getUserMedia`, and the recording APIs before changing UI state or starting a worker/recorder. If the browser rejects the request, stop any partial tracks, keep the conversation unchanged, send no `/v1/turns` request, and show browser site-permission steps plus a retry action. For an insecure remote page, explain that microphone access requires the published HTTPS URL. Do not display macOS-specific instructions in a browser.
- **Keep unavailable-browser behavior explicit.** If `getUserMedia`, `MediaRecorder`, or the required audio APIs are absent, do not begin recording. The UI shows that this browser or origin cannot provide microphone access and offers an HTTPS/recent-browser remedy. Playwright tests grant and deny permission with a fake microphone; no real device is required.
- **Do not choose a cloud host here.** Tests use local HTTPS and a fake Go AI service. Production OIDC callback URLs and voice smoke tests use the eventual HTTPS origin from task 18. Render cold starts or Cloud Run scale-to-zero behavior do not change the browser API contract; report first-request latency and current pricing only when the hosting provider is selected.

## Risks / Trade-offs

- [A browser build could accidentally continue using local transcription] → Assert that web mode sends one `/v1/turns` request, displays its server transcript, and makes no `/v1/replies` request or model download.
- [Browser permission errors differ by browser and operating system] → Handle rejection by capability/error class, use browser-neutral guidance, and keep recording state inactive until stream acquisition succeeds.
- [A static HTTPS page could be published without its matching backend] → Serve the UI and API from the same task 18 Go origin and test the health check and voice route together.
- [The chosen host may have cold-start latency or a different callback origin] → Keep errors retryable, measure on the actual host, and register the exact deployed HTTPS callback when completing task 18.

## Migration Plan

1. Keep the existing Electron/local loopback behavior intact while adding an explicit remote HTTPS browser mode.
2. Deploy the static UI and APIs together using task 18, configure task 19's browser OIDC redirect for the deployed origin, and serve the page only over HTTPS.
3. Run browser permission-allow, permission-deny, login/logout, and voice-turn tests against a local HTTPS proxy and fake AI provider.
4. After a host is selected, verify the browser on that public HTTPS origin without a local Go process and confirm the server returns the transcript and reply.
5. Roll back by disabling the browser entry point while retaining Electron's existing backend origin; do not weaken the HTTPS or permission checks.
