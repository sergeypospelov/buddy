# Tasks

## 1. Conversation persistence and owner scoped API

- [x] 1.0 Define a fail-closed verified-principal context boundary with a controlled authenticator test fixture; this is only an integration seam and does not implement login or claim account access is available.
- [ ] 1.1 Add PostgreSQL migrations and repository models for accounts, conversations, ordered messages, save state, and audio object references; repository tests verify stable order and uniqueness of sequence numbers.
- [ ] 1.2 Add conversation list/read/create/append APIs using only the verified principal as owner; Go API tests prove unauthenticated access fails and one principal cannot read another principal's history.
- [ ] 1.3 Load saved turns from the server when continuing a saved conversation and append new turns with server-assigned order; API tests verify the guitar context survives a second client session.

## 2. Consent and private audio storage

- [ ] 2.1 Add a private object-storage adapter and authenticated audio streaming endpoint; tests verify owner-only reads, unsupported media rejection, and no public object URLs.
- [ ] 2.2 Implement explicit save confirmation and staged upload of submitted recordings, transcripts, and Buddy replies; client/API tests verify the notice names all stored data, declining does not upload, and canceled drafts are excluded.
- [ ] 2.3 Implement delete-state revocation and retryable object cleanup; tests verify every previously obtained audio route fails immediately after deletion, including when object cleanup is delayed.

## 3. History and replay interface

- [ ] 3.1 Add history list, ordered conversation view, and resume action; client tests verify restored turn order and that only the selected account's conversations are shown.
- [ ] 3.2 Add replay controls that fetch each user's original submitted recording; client tests distinguish source recording playback from Buddy speech playback.
- [ ] 3.3 Add delete confirmation and refresh behavior across sessions; E2E tests verify deletion on one client removes history on another and invalidates the old audio route.

## 4. Cross device and security verification

- [ ] 4.1 Add E2E coverage with two authenticated accounts and two sessions for the same account; verify restore, continuation context, replay, direct-link isolation, and deletion behavior from the spec scenarios.
- [ ] 4.2 Run relevant Go tests, client tests, lint, and build; verify PostgreSQL and object-storage tests use local fakes and do not require production credentials.

## Workflow follow-up

- This change depends on task 19 providing authenticated account principals; deploy the history API only after that prerequisite is available.
- Use task 18's HTTPS backend deployment for cross-device access.
