# Spec Delta

## Purpose

Provides verified account sign-in, revocable sessions, cross-device profile preferences, and owner checks for private Buddy data.

## ADDED Requirements

### Requirement: Buddy verifies an OpenID Connect identity
Buddy SHALL accept an account identity only after the backend validates the OpenID Connect ID token against the configured issuer, audience, signature, expiration, and login nonce.

#### Scenario: [ACCT-001] User signs in with a valid Google identity
- **WHEN** a user completes Google OpenID Connect sign-in with a valid ID token
- **THEN** the backend creates or resumes the Buddy account associated with that verified identity and establishes a Buddy session

#### Scenario: [ACCT-002] Invalid or replayed identity response is rejected
- **WHEN** a sign-in response has an invalid signature, issuer, audience, expiration, nonce, state, or PKCE verifier
- **THEN** Buddy creates no session and returns no account data

#### Scenario: [ACCT-003] Email changes do not create a second account
- **GIVEN** a Google identity has already been linked to a Buddy account
- **WHEN** the provider returns a changed email address for the same `(iss, sub)` identity
- **THEN** Buddy resumes the original account and does not use email as the account key

### Requirement: Electron sign-in uses a public-client flow
The Electron client SHALL complete provider sign-in in the system browser with PKCE and SHALL NOT contain an OAuth client secret.

#### Scenario: [ACCT-004] User signs in from Electron
- **WHEN** the user starts sign-in in Electron
- **THEN** the provider page opens in the system browser, the authorization code is protected with PKCE, and Electron receives only a Buddy session after backend verification

#### Scenario: [ACCT-005] Desktop package contains no provider secret
- **WHEN** Electron is built with configured public client identifiers
- **THEN** the build contains no provider client secret or backend credential

### Requirement: A Buddy session can be revoked
Buddy SHALL bind protected account requests to a server-issued session and SHALL revoke that session when the user signs out.

#### Scenario: [ACCT-006] User signs out
- **GIVEN** the user has an active Buddy session
- **WHEN** the user signs out
- **THEN** the session is revoked, account data is cleared from the active client, and the old session cannot retrieve protected data

### Requirement: Profile and portable settings follow the account
Buddy SHALL load and update account profile and portable preferences from server storage after sign-in.

#### Scenario: [ACCT-007] Same account signs in on a second device
- **GIVEN** the account has a profile, response difficulty, and selected conversation partner
- **WHEN** the same verified account signs in on another device
- **THEN** Buddy restores that profile and those preferences without manual import

#### Scenario: [ACCT-008] Device-specific microphone choice stays local
- **GIVEN** the account has a saved profile and portable preferences
- **WHEN** Buddy restores them on another device
- **THEN** the new device keeps its own microphone selection rather than applying a device ID from another computer

### Requirement: Private account resources are owner-scoped
Buddy SHALL authorize every protected conversation, review, profile, setting, and recording request using the verified session owner, including requests made by direct resource URL.

#### Scenario: [ACCT-009] Another account requests a private resource
- **GIVEN** account A owns a protected conversation, review, or recording
- **WHEN** account B requests that resource by its direct URL
- **THEN** Buddy denies the request without returning account A's data

#### Scenario: [ACCT-010] Client cannot choose the resource owner
- **GIVEN** a request is authenticated as account A
- **WHEN** it supplies account B's identifier in a body, query, path, or header
- **THEN** Buddy ignores or rejects the supplied owner and returns no data belonging to account B
