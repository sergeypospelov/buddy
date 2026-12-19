# Tasks

## 1. Review contract and API

- [x] 1.1 Define request/response types for ordered source turns and review examples with source message IDs and stable error categories; verify JSON contract tests cover valid and malformed payloads and all supported categories.
- [x] 1.2 Add `POST /v1/reviews` and dedicated server-side review generation; verify handler tests prove it does not call or mutate the live reply path.
- [x] 1.3 Validate source IDs and exact quoted spans in generated review output; verify tests omit unsupported corrections and reject an unusable positive example.
- [x] 1.4 Add provider-failure and oversized-input handling that leaves the transcript untouched; verify API tests return a retryable error response.

## 2. Client review flow

- [x] 2.1 Add an explicit post-conversation review action and loading state; verify it is unavailable while a turn is still being composed or sent.
- [x] 2.2 Render a supported strong phrase and each evidenced correction with its explanation; verify UI tests cover errors and an empty correction list without fabricated examples.
- [x] 2.3 Preserve dialogue on review failure and provide retry; verify an end-to-end test retries successfully without adding an error or review as a conversation turn.

## 3. Integration verification

- [x] 3.1 Run the relevant Go unit/API tests, client tests, lint, and build; verify successful review, no unsolicited live correction, source-grounded quotations, and retry behavior against the spec scenarios.
