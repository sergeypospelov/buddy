# Design

## Context

The renderer currently holds conversation turns in memory and sends text history to Go `/v1/replies`; there is no database, account middleware, or durable audio store. See proposal.md and specs/conversation-history/spec.md. Account identity and cross-device login come from prerequisite task 19.

## Goals / Non-Goals

**Goals:**
- Use authenticated account identity as the sole owner key for conversations, turns, and audio.
- Preserve ordering and source audio across devices, and make deletion immediately revoke all reads.
- Keep mic indicators and unsubmitted recordings local to the active client.

**Non-Goals:**
- Implementing OIDC login itself; this change consumes the authenticated principal from task 19.
- Syncing microphone settings, drafts, or in-progress recording buffers.
- Persisting cross-chat memory or analytics beyond the saved conversation data.

## Decisions

- Store accounts, conversations, and messages in PostgreSQL. Each conversation has `user_id`, and each message has `conversation_id`, monotonically increasing `sequence`, role, text, and optional `audio_object_key`. Enforce uniqueness for `(conversation_id, sequence)` and query turns by sequence. Store only turns from an explicitly saved conversation; after consent, subsequent submitted turns in that saved conversation are persisted automatically. This avoids repeated prompts while retaining the user's informed choice.
- Add owner-scoped API operations: list/create saved conversations, read a conversation, append a submitted turn, retrieve a user's original audio, and delete a conversation. The backend derives `user_id` only from the verified principal; request bodies and URLs cannot select an owner. Normal reply generation receives the saved ordered context from the server when continuing a saved conversation.
- Store audio in a private object bucket and keep only opaque object keys in PostgreSQL. Stream audio through an authenticated backend endpoint that checks the current owner and live message reference on every request; do not expose public or long-lived presigned URLs. This makes an old application URL fail immediately after deletion and prevents another account from replaying it.
- Save flow first shows the disclosure and asks for explicit confirmation. Upload audio only for submitted user turns. Use a staged write: create DB records in a pending state, upload private objects, then mark the conversation active; on partial failure, roll back database rows and clean uploaded objects. A later turn append follows the same transactional pattern.
- Delete flow first marks the conversation deleted in the database, so all list, context, and audio reads fail immediately. Then remove referenced objects and rows; retry object cleanup from a durable deletion queue if the store is temporarily unavailable. The UI confirms deletion only after access revocation is committed.
- Use a storage interface for S3-compatible private object storage, configured through server environment variables. Keep provider credentials out of Electron and logs. PostgreSQL and bucket provider can be selected for deployment without changing the owner-check API.

## Risks / Trade-offs

- [Database and object storage can fail independently] → Use staged writes, idempotent cleanup, and a deletion queue; expose incomplete saves as retryable and never show them as complete.
- [Audio transfer increases storage, bandwidth, and privacy impact] → Upload only after explicit consent, limit accepted media type/size, store privately, and provide deletion.
- [A client may send a forged order or duplicate turn] → Assign sequence numbers server-side and use request idempotency keys for turn append.
- [Task 19 is not yet implemented] → Keep handlers dependent on a verified principal interface and make unauthenticated access fail closed; integration tests use a controlled principal fixture until OIDC is available.

## Migration Plan

Create PostgreSQL tables and a private bucket without migrating existing conversations, because current history is ephemeral. Deploy the authenticated API and client save/restore flow after task 19 is available. If rolling back, disable new saves and retain existing database/object data until an explicit deletion or migration policy is applied; never make the bucket public as a rollback shortcut.
