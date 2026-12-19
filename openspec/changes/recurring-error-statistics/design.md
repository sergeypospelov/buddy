# Design

## Context

Conversation turns are currently in client memory; task 11 introduces owner-scoped PostgreSQL conversation and message storage, and task 13 introduces review findings with stable categories and source message IDs. See proposal.md and specs/recurring-error-statistics/spec.md.

## Goals / Non-Goals

**Goals:**
- Compute account-scoped aggregates from saved conversations with a completed review.
- Keep every counted finding traceable to its saved source utterance.
- Make counts and rates consistent after review regeneration and conversation deletion.

**Non-Goals:**
- Counting unsaved conversations, Buddy turns, or memory facts.
- Predicting future errors or combining the four criteria from task 15 into a score.
- Requiring word timestamps from task 14; the denominator uses finalized transcript text.

## Decisions

- Extend the task 11 PostgreSQL schema with the current review snapshot for each saved conversation and its findings. Store `conversation_id`, `user_id`, review version, stable finding ID, category, `source_message_id`, and exact user quote. Enforce that source message and conversation have the same owner. Use the existing saved-conversation consent; unsaved conversations may still have a local review but do not enter cross-device statistics.
- Replace a conversation's prior review snapshot atomically when its review is regenerated. This avoids duplicate counting while ensuring counts always match the current findings. Use stable IDs within one review and preserve category codes from task 13 (`grammar`, `tense_consistency`, `vocabulary`, `coherence`, `other`).
- Compute aggregates from active saved conversations with a current review. Numerator is the number of current findings in a category. Denominator is the number of words in all user turns in those conversations, counting each source turn once regardless of review count or number of findings. Exclude Buddy turns, deleted conversations, unsaved conversations, and unfinished recording data.
- Count a word as a run of Unicode letters or digits, allowing an internal apostrophe as part of one word and treating hyphens as separators. Return exact integer counts and round the display rate to one decimal place with `100 * findings / words`. If the denominator is zero, return the category counts with a `rate_available=false` state rather than divide by zero.
- Add owner-scoped endpoints: `GET /v1/statistics/errors` returns categories, finding counts, total user words, and rates; `GET /v1/statistics/errors/{category}/sources` returns only counted findings with conversation ID, source message ID, quote, and category. Obtain `user_id` only from the verified account principal. Never accept an owner ID from request data.
- Filter both aggregate and source queries by owner and active conversation status in SQL. Conversation deletion marks records unavailable immediately; task 11's cleanup removes linked audio and rows, and subsequent aggregate queries exclude the deleted conversation. Use database transactions for review snapshot replacement so a concurrent stats request sees either the prior snapshot or the new one.
- The client shows one row per stable category, including zero-count categories when there are reviewed words, and navigates to the source conversation with the exact source turn highlighted. If no saved reviewed conversations exist, show an empty state instead of fabricated zero history.

## Risks / Trade-offs

- [Transcript tokenization may differ from a learner's intuitive word count] → Use the documented Unicode tokenizer consistently on the server and verify the 5/500 and 5/50 examples.
- [A category may be renamed or split in a later review prompt] → Keep stable category codes in the task 13 contract and add an explicit migration when taxonomy changes.
- [Review and conversation deletion can race] → Store findings with foreign keys and replace snapshots transactionally; filter deleted conversations at query time.
- [Saved history is required for cross-device aggregation] → Explain that only explicitly saved and reviewed conversations contribute; do not silently persist unsaved text for analytics.

## Migration Plan

After task 11 tables and task 13 review output are available, add review snapshot and finding tables with owner-preserving foreign keys. Existing conversations have no historical reviews and therefore start outside the aggregates until reviewed. Deploy server queries and the statistics screen together. Rollback disables the statistics endpoints and UI while retaining review snapshots for a later redeploy; deleting the tables is a separate data migration.
