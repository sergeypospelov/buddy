# Design

## Context

See `proposal.md` for the motivation. The client currently keeps the open conversation and speech level in `desktop/app/page.tsx`, then posts transcript and history to `/v1/replies`. The Go handler validates that request and `Groq.Reply` currently builds one general-partner system prompt. The application serves the static client and API from the same loopback origin.

## Goals / Non-Goals

**Goals:** Keep one canonical list of selectable partner IDs; display each partner's profile in the conversation; apply a role-specific prompt to the next reply while retaining conversation history and the selected speech level.

**Non-Goals:** User-created characters, profile synchronization across devices, or changing the existing recording/transcription pipeline.

## Decisions

- Keep a server-side allowlist of partner IDs with a name, description, local avatar path, and role instructions. Add `GET /v1/partners` to return only public profile fields. The renderer uses this catalog for its picker and message labels; system prompt text never leaves the server.
- Start with `teacher` and `barista`. The teacher helps practise conversational English without correcting the user. The barista role plays ordering and serving coffee. Both prompts preserve prior dialogue context and the selected simple/advanced response style.
- Add optional `partner_id` to `POST /v1/replies`. Missing IDs default to `teacher` for compatibility with existing clients. Unknown IDs return `400`; the field accepts an ID only and is never interpolated as prompt text. Keep `/v1/turns` compatible and use the teacher default there.
- Let the user switch partners whenever the conversation is ready. Disable the selector while recording, transcription, or reply generation is active. Snapshot the selected ID at recording start and preserve it on reply retry, so asynchronous changes cannot mislabel or alter a pending turn. Changing partner does not rewrite existing messages.
- Store the partner ID on each Buddy message in the in-memory conversation model. Render that message's own profile instead of applying the latest selection to the whole history.
- Bundle both avatars with the desktop UI and use stable asset paths in the catalog. Display the selected partner's name and avatar on each Buddy message; keep the existing Buddy wordmark as application branding.
- The API validates the partner before calling the AI provider. Tests cover catalog output, default behavior, unknown IDs, prompt separation, dialogue continuity, and client request snapshots. The E2E fake provider returns distinct role-based answers without external API calls.

## Risks / Trade-offs

- A server/client catalog mismatch could make a profile unavailable. Serving the public catalog from the Go allowlist keeps IDs, names, descriptions, and asset paths in one place.
- Role prompts may drift from the character shown in the UI. E2E tests assert that a coffee-order prompt produces different teacher and barista behavior while retaining the topic.
- A missing avatar file could leave a broken profile image. Bundle the assets and verify each catalog path in the build/E2E checks.

## Migration Plan

Deploy the additive catalog route and optional `partner_id` handling with the client. Older clients omit the field and continue using the teacher-style default. Rollback can remove the picker while retaining the server default and existing `/v1/replies` contract.
