# Proposal

## Why

Buddy currently starts its Go service on the same computer as Electron and serves the exported UI from that process. A production backend reachable over HTTPS lets the desktop client work without a locally running Go process while keeping speech-provider credentials on the server.

## What Changes

- Package the Go service, exported desktop UI, and `ffmpeg` in a production container suitable for an HTTPS-capable hosting platform.
- Let Electron load Buddy from a configured backend origin, requiring HTTPS for remote origins while preserving the local development origin.
- Document runtime-only provider configuration and a deployment smoke check for speech transcription and reply generation.

## Capabilities

### New Capabilities

- `https-backend`: serving the Buddy desktop experience and voice API through a configured HTTPS backend without exposing provider credentials to the client.

### Modified Capabilities

None.

## Impact

- Go server startup and container packaging, including `ffmpeg` in the runtime image.
- Electron origin and permission policy configuration.
- Deployment documentation and local configuration tests.
- A live HTTPS smoke check requires a hosting provider, runtime secrets, and access to the target environment; no cloud provider is selected by this change.
