# Design

## Context

The client currently keeps dialogue turns in memory and sends ordinary conversation replies to `/v1/replies`. Task 13 adds review findings with stable category, source message ID, quote, and correction. There is no exercise state or practice endpoint. See proposal.md and specs/targeted-practice/spec.md.

## Goals / Non-Goals

**Goals:**
- Start a focused practice flow from one specific review finding.
- Preserve the selected learning target across attempts and return feedback about that target.
- Keep exercise turns separate from the original conversation and its review.

**Non-Goals:**
- Account-level exercise history or cross-device continuation; the dependency graph requires only task 13.
- Replacing the normal conversation reply path or evaluating every aspect of an exercise answer.
- Exercises selected independently of a review finding.

## Decisions

- Add separate practice endpoints instead of adding a mode to `/v1/replies`: `POST /v1/practice/exercises` accepts the selected review finding and returns an exercise prompt plus an opaque exercise ID and target skill; `POST /v1/practice/exercises/{id}/attempts` accepts the answer and current attempt context and returns target-specific feedback plus retry availability. A separate path prevents ordinary Buddy responses from being mistaken for correction-focused exercise feedback.
- Map the finding's stable category and evidence into a concrete learning target. For `tense_consistency`, use the exact tense issue in the finding and elicit speech about a matching time period; a past-tense issue can prompt the learner to describe yesterday. For grammar, vocabulary, coherence, and `other`, derive a single target from the correction and quote. If the finding cannot be mapped to a teachable target, disable the exercise action with an explanation rather than generate a generic prompt.
- Keep exercise state in the client for this change: finding ID, category, target skill, current prompt, attempt number, and prior answer summaries. Send that state with each request so retries survive navigation within the active exercise without a database migration. Do not append exercise prompts or feedback to the source conversation. The API validates request size and enum values; server AI credentials remain server-side.
- Use a dedicated exercise prompt and structured response containing `exercise_id`, `target_skill`, `prompt`, feedback status, explanation, and `can_retry`. Evaluate only the selected skill and cite the user's exercise answer when explaining feedback. Offer retry after each response; retry keeps the same target and issue context while producing an equivalent prompt or allowing a revised answer. Do not introduce unrelated corrections.
- If exercise generation or feedback fails, keep the exercise state and original review unchanged, show a clear retry action, and do not record a failed operation as an attempt. For a malformed model response, return a retryable API error rather than displaying unvalidated feedback.

## Risks / Trade-offs

- [The model may drift into generic tutoring] → Include the target category and exact finding evidence in every exercise request and validate that the response names the same target.
- [Client-provided exercise state can be edited] → Treat it as untrusted input, enforce strict size limits, and validate target/category fields; no account data or privileged action is authorized by this state.
- [A repeated prompt may not help the learner] → Keep the learning target stable but allow an equivalent prompt on retry; fixture tests verify the issue is unchanged.
- [Exercise state is lost if the app closes] → This matches the root task's retry scope; persistent practice history can be added separately if requested.

## Migration Plan

No database migration is needed. Add the separate endpoint and client state after task 13 is available. Existing conversation replies remain unchanged. Rollback removes the exercise action and endpoints; the original review and conversation continue to work.
