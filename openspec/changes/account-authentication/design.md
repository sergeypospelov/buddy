# Design

## Context

The Go server has no database or authentication middleware. `server/principal.go` provides a fail-closed principal seam for later features, but `newMux` does not use it. Electron loads the UI from the configured backend origin with no preload bridge; account preferences currently live only in React state. Tasks 11 and 12 already plan PostgreSQL ownership around this principal, and task 18 supplies the HTTPS origin. See proposal.md and `specs/account-access/spec.md`.

Google's OpenID Connect documentation distinguishes verified identity from OAuth authorization and requires checking signed ID-token claims. Its desktop-app guidance treats installed apps as public clients, uses the system browser and loopback redirect, and recommends PKCE. Its web-server flow is designed for a confidential server. References: [OpenID Connect](https://developers.google.com/identity/openid-connect/openid-connect), [OAuth for Desktop Apps](https://developers.google.com/identity/protocols/oauth2/native-app), [OAuth for Web Server Applications](https://developers.google.com/identity/protocols/oauth2/web-server).

## Goals / Non-Goals

**Goals:**

- Establish a stable account identity from a backend-verified OIDC issuer and subject.
- Provide revocable Buddy sessions, server-owned profile/preferences, and a principal for account-scoped APIs.
- Support the existing Electron client without placing a confidential OAuth secret or provider token in renderer code.

**Non-Goals:**

- Implementing conversation persistence, memory extraction, or review persistence from tasks 11–13; those features consume the principal and owner-scoped repository boundary.
- Linking multiple external identities to one Buddy account or importing data from another identity provider.
- Requiring sign-in for existing stateless guest practice. Only account data and owner-scoped resources require a session.

## Decisions

- **Use OIDC for identity and Google as the first provider.** A maintained OIDC/OAuth library will discover provider metadata and verify the ID-token signature and claims; Buddy will not decode an unverified token as authentication. Request only `openid`, `profile`, and `email` claims needed for account display. Store the provider identity under a unique `(issuer, subject)` key. Email and display name are mutable profile attributes and never identify or automatically merge accounts. A provider adapter leaves room for another OIDC issuer later without implementing account linking now.
- **Use separate client registrations for web and Electron.** The web callback is a confidential server flow. `OIDC_WEB_CLIENT_SECRET` is read only by the Go process. Electron uses a public desktop client ID, Authorization Code with PKCE S256, the system browser, and a random loopback redirect port. Electron main generates and checks state, keeps the PKCE verifier out of renderer storage, and handles the callback. It sends the verified-flow result and one-time server transaction to the Go backend; the backend independently verifies the ID token and consumes the transaction before issuing its own session. The renderer never receives or stores the provider token. A custom embedded login window was rejected because it exposes credentials to the app webview and is not the installed-app flow recommended by Google.
- **Use a first-party server session, not a Google access token, for Buddy APIs.** Create an opaque high-entropy Buddy session, persist only its hash, and set it as a `Secure`, `HttpOnly`, `SameSite=Lax` cookie on the backend origin. The Electron main-process handoff installs the same server-issued cookie in Electron's session partition. The browser flow uses the normal HTTPS response cookie. State-changing cookie-authenticated requests also validate CSRF and same-origin `Origin`; private responses use `Cache-Control: no-store`. The session record has server-enforced expiry and revocation so logout closes access immediately; provider refresh tokens are not requested or stored.
- **Persist identity and portable preferences in PostgreSQL.** The migration owns the canonical account row, external identity key, server sessions, one-time auth transactions, profile fields, and portable settings. Settings initially include Buddy response difficulty and selected conversation partner. Microphone device IDs remain local because they are hardware-specific. The existing conversation-history migration must reference this account ID instead of introducing a second account identity table; owner IDs in request bodies, headers, or URLs are never trusted.
- **Adapt the existing principal seam and guard private routes.** Middleware validates the Buddy cookie against the session store and places the account ID in `Principal`. Missing, expired, revoked, or unavailable session storage fails closed for account/profile/history/review/audio resources. Existing stateless guest voice and review operations stay available without an account until a feature explicitly stores data. Every future owner-scoped endpoint uses the same middleware and repository owner predicate, including direct resource paths.
- **Keep account APIs same-origin.** `GET /v1/account` returns the verified display profile and portable preferences; `PUT /v1/account/settings` updates only the current principal's allow-listed settings; `POST /v1/auth/logout` revokes the current session and expires the cookie. The browser callback and Electron handoff are separate entry paths but produce the same Buddy session contract. OIDC errors, provider timeouts, and database failures return generic retryable errors without claims, tokens, cookies, or provider credentials in logs.
- **Keep secrets and deployment configuration explicit.** Runtime configuration includes the OIDC issuer and web client ID/secret, public Electron client ID, allowed callback origins, `DATABASE_URL`, and session/cookie policy. The desktop bundle may contain only the public desktop client ID. Register the actual task 18 HTTPS callback origin after a hosting provider is chosen; no provider is selected in this plan.

## Risks / Trade-offs

- [OIDC state, nonce, or PKCE mistakes can permit account takeover] → Use a maintained library, one-time server-side login transactions, exact redirect URI checks, and tests for invalid signature, issuer, audience, expiration, nonce, state, and verifier.
- [Email-based linking can merge different people or break after an address change] → Use `(iss, sub)` as the only external identity key and require a separate explicit account-linking change if that is ever needed.
- [A lost or revoked database session could expose stale client state] → Revoke server-side immediately, clear account UI state on logout/account switch, use no-store responses, and test replay of the old session and direct resource paths.
- [Task 11 currently describes creating an accounts table even though it depends on task 19] → Task 19 owns the canonical account/identity table; task 11's implementation must reference it. Preserve task 11 acceptance criteria while avoiding duplicate identities.
- [The hosting provider and production OAuth credentials are not selected] → Keep callback origins and client credentials as runtime configuration; use a fake OIDC provider for tests and leave production redirect registration for deployment setup.

## Migration Plan

1. Apply the account, identity, session, transaction, and settings migrations to the PostgreSQL instance selected for task 18.
2. Register separate Google web and desktop OAuth clients and allow only the configured HTTPS callback and desktop loopback callback. Configure the web client secret only in the backend runtime.
3. Deploy backend validation and session middleware, then the Electron sign-in UI. Keep protected APIs closed when configuration or session storage is missing.
4. Verify same-account sign-in on two clients, settings restoration, logout revocation, and direct cross-account resource requests with test accounts before enabling account-backed tasks 11 and 12.
5. On rollback, disable account sign-in and protected account routes; do not make account data public or delete identity/session rows without an explicit retention decision.
