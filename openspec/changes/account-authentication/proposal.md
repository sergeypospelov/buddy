# Proposal

## Why

Buddy currently has no verified account identity or server-side profile, so it cannot safely restore a user's preferences across devices or protect private account data. Add an OIDC-based account layer before implementing saved conversations, cross-chat memory, and browser access.

## What Changes

- Add Google OpenID Connect sign-in, using Authorization Code with PKCE in the Electron system browser and a server-side web callback for browser sessions.
- Verify ID tokens on the Go backend and map identities by the exact `(iss, sub)` pair; do not treat OAuth authorization alone or an email address as identity.
- Issue revocable server sessions and a verified `Principal`; scope account profile, settings, and every account-owned conversation, review, or audio resource to that principal.
- Persist the account profile and portable preferences across devices. Keep microphone device selection local to each device.
- Add sign-in, sign-out, and account-state UI for the current desktop client. Keep provider secrets on the server and out of Electron assets.

## Capabilities

### New Capabilities

- `account-access`: verified sign-in, account-bound sessions, profile and preference sync, and owner checks for private account resources.

### Modified Capabilities

None.

## Impact

- Go OIDC callbacks, token verification, session middleware, account/profile APIs, and PostgreSQL migrations.
- Electron main-process system-browser flow and narrow callback handoff; shared account controls in the desktop UI.
- Runtime-only OIDC configuration for the deployed HTTPS origin. The production host is not selected by this change; its redirect URI must match the host selected for task 18.
- Depends on task 18's HTTPS backend. Tasks 11, 12, and 20 consume the verified principal and account session created here.
