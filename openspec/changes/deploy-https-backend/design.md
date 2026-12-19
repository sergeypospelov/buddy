# Design

## Context

The Go process currently serves the statically exported Next.js UI and API on one local origin. Electron hard-codes that loopback origin, API fetches are relative, and `ffmpeg` is invoked by the Go speech path. See proposal.md and specs/https-backend/spec.md.

## Goals / Non-Goals

**Goals:** Make the same-origin UI and API available from a remotely hosted HTTPS origin, preserve local development, and make the production image self-contained for audio validation.

**Non-Goals:** Selecting a cloud provider, creating paid cloud resources, implementing user authentication, or changing the speech and reply APIs.

## Decisions

- Keep UI and API on one origin. The exported UI will be served by the Go process in the container, so existing relative `/v1/...` requests continue to work without a client API-key or CORS configuration. A separate static host and API origin was considered but would add CORS and deployment configuration without helping this single-service deployment.
- Read the Electron origin from a runtime setting in the Electron main process. Accept HTTPS for remote origins and HTTP only for loopback development. Reject malformed origins and remote HTTP before loading the renderer; the existing navigation and microphone permission checks use the same validated origin. This keeps the setting out of the web bundle.
- Build the exported UI and Go binary in separate build stages, then copy only those outputs and `ffmpeg` into a small runtime image. The container listens on its internal HTTP port; the hosting platform must terminate TLS and route its public HTTPS origin to that port. This avoids embedding platform-specific certificates in the application.
- Supply Groq and optional ElevenLabs credentials only as runtime environment secrets at the host. Do not define Docker build arguments for provider credentials, copy `.env` files, print environment values, or return credentials in API responses. Keep health checks independent of provider credentials.
- Validate the local container and client configuration with no provider key. A live voice smoke test must use the chosen host's HTTPS URL and a runtime Groq key; it cannot be claimed from a local container test.

## Risks / Trade-offs

- [The hosting platform may require a different internal port or startup contract] → Keep the listen address explicit in the container command and document the expected port and HTTP health path.
- [Misconfigured remote HTTP origin could expose microphone requests] → Reject remote HTTP in Electron and cover loopback exceptions and HTTPS origins in policy tests.
- [A container can be healthy without a speech credential] → Keep `/healthz` usable and return the existing generic speech error on voice requests; document the required runtime secret for the voice smoke test.
- [No cloud target is selected] → Prepare a provider-neutral container and deployment instructions; leave the live deployment check open until the user supplies a provider and environment access.

## Migration Plan

Build and run the container locally first, then configure the chosen host to serve it behind HTTPS and inject provider secrets at runtime. Point Electron at the resulting HTTPS origin and run the voice smoke test. Rollback by returning Electron to its loopback origin and the prior local launch workflow; no client or database data migration is needed.
