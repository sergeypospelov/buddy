# Design

## Context

Buddy is an Electron and Next.js client with a Go REST backend and Groq integration. The existing dialogue contract sends a recording and history to `POST /v1/turns` and renders transcript plus English response. The 14-star change extends that contract and adds structured post-turn features while preserving `SD-*` behavior.

## Goals / Non-Goals

**Goals:**
- Keep voice recording and history flow unchanged.
- Preserve active conversation history while changing partner or speaking level.
- Use strict structured backend responses for review and practice.
- Reject review and practice data not grounded in the user's transcript.

**Non-Goals:**
- Accounts, cross-device persistence, OAuth, HTTPS deployment, or web-client support.
- Live transcription, microphone selection, and spoken answer playback.
- Long-term server-side memory or error statistics.

## Decisions

- Extend `POST /v1/turns` with optional `partner`, `level`, and `opener` fields. Default values preserve the existing request shape and behavior.
- Define stable partner IDs and server-owned partner prompts. The client sends only an ID; Groq credentials remain server-only.
- Send one copy/export action as local UI behavior. Copy uses Electron main-process clipboard access; export serializes only the active in-memory conversation.
- Add `POST /v1/opener`, `POST /v1/review`, and `POST /v1/practice/{attempt}` endpoints. Responses use strict JSON and bounded free text.
- Include the active user/assistant history in review and practice requests, but never include messages from another conversation.
- For review grounding, the backend validates each quote and correction against successful user transcripts. Unsupported citations are discarded rather than shown as established errors.
- If fewer than 15 user words are available for criteria review, the backend returns `insufficient_data` for criteria rather than invented estimates.
- Targeted practice keeps the selected difficulty and exercise state in the active client session until the user leaves it.

## Risks / Trade-offs

- Groq availability or malformed structured output → Retry the existing turn contract; for review/practice return an explicit recoverable error and keep conversation text visible.
- Partner or level prompt drift → Server-side allowlists and tests for prompts prevent arbitrary client instructions.
- Clipboard or export restrictions in Electron → Electron main process owns both operations, and the renderer receives explicit success/error states.
- Export includes unsaved content → Serialize the same active-message list used by the UI.

## Migration Plan

1. Add optional turn fields and strict partner/level allowlists.
2. Add warm-up, review, and practice endpoints with unit tests.
3. Add client controls and panels behind the existing voice UI.
4. Add E2E fixtures and run against no-key mock Groq mode.
5. Archive the OpenSpec change only after all acceptance scenarios pass.
