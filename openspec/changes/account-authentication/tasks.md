# Tasks

## 1. OIDC provider and identity verification

- [x] 1.1 Add server-side Google OIDC configuration for issuer, web client ID/secret, public Electron client ID, and exact redirect origins; config tests reject missing production settings and keep the web secret out of renderer/build configuration.
- [x] 1.2 Implement web Authorization Code flow with one-time state, nonce, PKCE S256, exact redirect matching, and maintained OIDC verification; fake-provider tests reject invalid signature, issuer, audience, expiry, nonce, and state.
- [x] 1.3 Implement Electron sign-in through the system browser with PKCE S256 and a random loopback callback; tests cover cancellation, mismatched/replayed state and verifier, and prove provider tokens never enter renderer storage or logs.

## 2. Account records and revocable sessions

- [ ] 2.1 Add PostgreSQL migrations and repository tests for canonical accounts, unique `(issuer, subject)` identities, profile fields, portable settings, one-time auth transactions, and hashed session records with expiry/revocation.
- [x] 2.2 Add session creation and same-origin `Secure`, `HttpOnly`, `SameSite` cookie handling plus CSRF checks; handler tests verify cookie attributes, CSRF rejection, expiry, and session-store failure closed.
- [x] 2.3 Add logout revocation and cookie clearing; tests verify an old cookie and direct protected-resource request are rejected immediately after logout.

## 3. Verified principal and account APIs

- [x] 3.1 Wire the session store into the existing verified-principal middleware for account-owned routes; API tests prove missing, expired, and revoked sessions fail and request-supplied owner IDs cannot select another account.
- [x] 3.2 Add owner-scoped `GET /v1/account` and `PUT /v1/account/settings`; repository/API tests verify `(iss, sub)` reuse, changed email does not fork an account, and a second session restores saved profile and portable preferences while microphone IDs stay local.
- [x] 3.3 Apply the owner guard to protected conversation, review, and audio resource routes; tests using two fake principals verify direct resource URLs reveal no other account's data. Keep stateless guest endpoints unchanged.

## 4. Electron account controls

- [x] 4.1 Add signed-out, signing-in, signed-in, retry, and sign-out UI states to Electron and the narrow main-process auth callback bridge; client tests verify identity/settings load after login and account state clears on logout or account switch.
- [x] 4.2 Exercise the Electron package with non-secret sentinels; build tests verify no OAuth client secret, provider token, or backend credential appears in client assets, requests, or application logs.

## 5. Integration and deployment configuration

- [x] 5.1 Add E2E scenarios for one account across two clients, two separate accounts, preference restoration, logout revocation, and direct-link isolation; tests use a local fake OIDC provider and seeded private resources.
- [x] 5.2 Document Google web/desktop client registration, exact task 18 HTTPS redirect configuration, runtime environment variables, and local fake-provider tests; verify documented commands do not require real OAuth or LLM secrets.

## Workflow follow-up

- Task 19 depends on task 18's HTTPS backend. Task 11, task 12, and task 20 consume the verified principal/session created here.
- This change owns the canonical account and external-identity table. The dependent conversation-history migration must reference that account ID rather than create a parallel account table.
