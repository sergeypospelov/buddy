# Design

## Context

The desktop client currently keeps turns in memory and posts dialogue history to the Go `/v1/replies` endpoint. There is no review endpoint or persistent conversation store. See proposal.md for motivation and specs/conversation-review/spec.md for the behavior contract.

## Goals / Non-Goals

**Goals:**
- Generate review data on demand from the ordered turns supplied by the current conversation.
- Preserve source turn identity in the result so later review capabilities can attach timestamps, categories, and practice actions.
- Keep review failures independent from the dialogue and its existing replies.

**Non-Goals:**
- Persisting or syncing conversations; that is covered by conversation-history.
- Ratings, word timestamps, cross-conversation analytics, or targeted exercises; those are follow-up changes.
- Correcting or rewriting prior turns in the live dialogue.

## Decisions

- Add `POST /v1/reviews` as a separate server operation. The request contains ordered turns with stable client message IDs and role/text. The response has a positive example and an array of error examples, each carrying a source message ID, exact quote, suggested correction, explanation, and stable category (`grammar`, `tense_consistency`, `vocabulary`, `coherence`, or `other`). This keeps review generation out of normal reply latency and lets the client preserve the existing transcript on failure. An alternative was to add a review mode to `/v1/replies`; that would mix two different operations and risk changing the live dialogue path.
- Use a dedicated server-side review prompt and structured response parsing. Validate that each referenced ID exists and each quoted span occurs verbatim in that user turn before returning it. Invalid error entries are omitted; if the positive example is invalid, reject the review as unusable so the client can offer retry. This favors grounded examples over plausible but unsupported feedback.
- Keep the review result in the current client conversation state for this change. A later history change can persist the same stable IDs and review structure. Do not send audio or Buddy turns as evidence for learner-language corrections.
- On request failure, leave all turns untouched, show a clear retryable error, and keep the review action available. Do not add a failure as a Buddy dialogue turn.

## Risks / Trade-offs

- [The model may return paraphrased or ambiguous quotes] → Validate IDs and exact source text on the server and omit ungrounded items.
- [Long conversations may exceed provider context limits] → Bound the review input using an explicit request-size limit and return a clear error without changing the transcript; preserve chronological order when selecting any supported window.
- [In-memory state is lost when the app closes] → This matches current conversation behavior; conversation persistence is a separate planned change.

## Migration Plan

No database migration is needed. Deploy the new Go endpoint and client review UI together. Rollback by removing the client action and endpoint; existing reply behavior and transcript state are unaffected.
