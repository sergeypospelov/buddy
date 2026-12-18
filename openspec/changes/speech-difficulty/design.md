# Design

## Context

The client sends a multipart `/v1/turns` request containing audio and the prior dialogue history. The Go handler invokes `TurnAI.Reply`, and `Groq.Reply` currently supplies one fixed system prompt. There is no persisted conversation record. See proposal.md and `specs/spoken-dialogue/spec.md` for the user-facing behavior.

## Goals / Non-Goals

**Goals:** Carry the selected level with each turn, preserve the current history and response shape, and keep clients that omit the new field working.

**Non-Goals:** Persist preferences across conversations or accounts, change transcription, or rewrite existing messages when the level changes.

## Decisions

- Keep `simple` / `advanced` as client state for the current conversation, initialized to `simple`. Do not block the first recording on a level choice; this preserves `SD-001`.
- Extend multipart `POST /v1/turns` with an optional `level` field. Accept only `simple` or `advanced`; treat an omitted field as `simple` for compatibility and reject any other value as `invalid_request` (HTTP 400). Keep the existing `{ transcript, reply }` response unchanged. If `/v1/live-turns` from the separate live-transcription change is already present, carry the same optional level in its start frame and use the same default and validation.
- Pass the parsed level to `TurnAI.Reply` and select the corresponding system instruction in `Groq.Reply`. Keep `history` unchanged: do not encode difficulty as a fake message or mutate earlier turns. The level is a per-request snapshot, so a later UI change affects only subsequent requests.
- Include the level in the saved failed-turn state and resend it on retry, so a retry uses the same style as the original request even if the user has since changed the control.
- Extend the E2E fake to record the received level and return deterministic style-specific replies. This verifies the contract without relying on nondeterministic wording from the live model.

## Risks / Trade-offs

- A language model may not follow style instructions consistently → make the prompts concrete about sentence length and vocabulary, and verify prompt selection through the fake plus representative provider checks.
- A new multipart field can break older clients if required → default missing values to `simple` and keep the JSON response unchanged.
- A retry could use the current control instead of the failed turn's level → snapshot the level with the audio and history when sending begins.

## Migration Plan

No stored data migration is needed. Deploy the server with the optional field first, then the client. Old clients continue to receive simple-style responses; rollback consists of removing the client control and server field handling.
