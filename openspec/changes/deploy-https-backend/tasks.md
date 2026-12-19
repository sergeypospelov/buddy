# Tasks

## 1. Production image

- [ ] 1.1 Add a multi-stage production container that serves the exported UI and Go API, listens on the deployment port, and includes `ffmpeg`; verify it builds and answers `/healthz` with no provider key.
- [x] 1.2 Keep provider credentials out of build context and image configuration; verify the Docker ignore rules and built client assets contain no injected provider key using a non-secret sentinel.

## 2. Electron backend origin

- [x] 2.1 Read the configured backend origin at Electron runtime and allow only HTTPS remote origins or loopback HTTP; unit tests verify valid origins, rejected remote HTTP, and malformed values.
- [x] 2.2 Use the validated origin for navigation and microphone permission checks; Electron policy tests verify the configured HTTPS host is trusted and unrelated hosts remain denied.

## 3. Deployment instructions and live verification

- [ ] 3.1 Document image build, platform HTTPS termination, runtime-only provider configuration, Electron origin configuration, and failure behavior; verify each documented local command is reproducible without secrets.
- [ ] 3.2 Deploy to a selected HTTPS host and run a voice request from a computer without a local Go process; verify the returned transcript and reply and confirm provider keys are absent from client assets and requests.
