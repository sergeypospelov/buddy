# Tasks

## 1. Browser recording and shared voice path

- [x] 1.1 Add an explicit HTTPS browser mode that sends the original MediaRecorder Blob and ordered context to `/v1/turns`; browser tests verify the returned server transcript/reply are displayed and neither local Whisper nor `/v1/replies` is used.
- [x] 1.2 Check secure context, `getUserMedia`, `MediaRecorder`, and required audio APIs before recording state starts; tests verify unsupported or insecure cases produce no recording and no backend request.
- [x] 1.3 Handle browser permission denial with browser-neutral site-settings and retry instructions; permission tests verify denial leaves the conversation unchanged, sends no audio, and a later grant can start recording.

## 2. Account session in the browser

- [x] 2.1 Connect browser sign-in and sign-out controls to task 19's same-origin OIDC callback and HttpOnly Buddy session; client/API tests verify the renderer never receives provider secrets or stores session tokens.
- [x] 2.2 Load the signed-in account profile and portable preferences from task 19 after callback and clear account-only state on logout; tests verify settings apply in the browser and device-specific microphone selection remains local.

## 3. Browser end-to-end coverage and instructions

- [x] 3.1 Add Chromium E2E coverage against a local HTTPS proxy and fake Go provider for loading Buddy without Electron or a client-side Go process, granting microphone access, submitting one turn, and showing the backend transcript/reply.
- [x] 3.2 Add E2E cases for denied microphone permission, unavailable microphone APIs, site-setting guidance, retry after permission is granted, and account sign-in/sign-out; verify denied attempts never POST audio.
- [x] 3.3 Document the HTTPS browser entry point, supported browser prerequisites, sign-in flow, and mic-permission recovery; verify the instructions use the task 18 origin and expose no client provider keys.
- [x] 3.4 Run Go tests, browser/client tests, lint, production build, scenario coverage, and `openspec validate browser-client --strict`; verify tests use fake OIDC/STT/reply services and no real credentials.

## Workflow follow-up

- This change depends on task 19 for verified account sessions. Task 19 depends on task 18's deployed HTTPS backend, which serves the static UI and voice API on the same origin.
- Complete a public-host browser voice smoke test only after task 18's host is selected and configured; local HTTPS proxy tests are not a live deployment verification.
