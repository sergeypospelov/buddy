# Buddy in a browser

## Entry point and requirements

Open the published task 18 origin in a desktop browser, for example `https://buddy.example/`. Browser mode uses the static interface and voice API on that same HTTPS origin. It does not start a Go process on the user's computer.

Recording requires a secure HTTPS context and a browser that provides `navigator.mediaDevices.getUserMedia`, `MediaRecorder`, `AudioContext`, and an `audio/webm` recording type. The current Chromium E2E suite exercises this path. Buddy checks these capabilities when the user presses **Записать**; it does not request microphone access while the page loads. The original recording and ordered dialogue history go directly to the same-origin `/v1/turns` endpoint, which returns the transcript and reply.

Sign-in opens the same-origin `/v1/auth/login` flow and uses the HttpOnly Buddy session cookie. Session credentials and provider secrets are not stored in `localStorage` or embedded in client assets. The account's portable preferences are restored after sign-in. Microphone selection remains in local page state on each device.

## Recover microphone access

1. Open browser site settings for the Buddy HTTPS origin and allow microphone access.
2. Return to the conversation and press **Повторить после разрешения** (or **Записать** if the page has been refreshed).
3. If the browser does not support the required recording APIs, use a current desktop browser that supports secure microphone capture and WebM audio.

On a remote HTTP origin or when `getUserMedia` is unavailable, Buddy does not start recording or send audio. Use the HTTPS link configured for task 18. The backend origin and callback must match: `BUDDY_PUBLIC_ORIGIN=https://buddy.example` and `OIDC_WEB_REDIRECT_URI=https://buddy.example/v1/auth/callback`.

## Local checks

Install the project's Node, Go, and Playwright dependencies, then run:

```sh
npm run build --prefix desktop
npm test --prefix e2e -- --grep 'WEB-'
npm run check:spec --prefix e2e -- --spec ../openspec/changes/browser-client/specs/browser-client/spec.md
```

The browser E2E tests create a local HTTPS proxy and fake server, grant and deny a fake Chromium microphone, and use fake AI/OIDC services. They need no Google, Groq, ElevenLabs, or database credentials. They verify the browser's `/v1/turns` request path and do not count as a public-host smoke test.
