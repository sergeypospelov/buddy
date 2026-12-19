# Tasks

## 1. Persist review findings for saved conversations

- [ ] 1.1 Add PostgreSQL review snapshot and finding tables linked to owner, conversation, and source message; migration/repository tests verify category, source ownership, and saved-conversation constraints.
- [x] 1.2 Persist the current task 13 review snapshot for a saved conversation and replace it atomically on re-review; tests verify a regenerated review replaces prior findings without duplicates and unsaved conversations do not enter statistics.

## 2. Account scoped aggregates and source API

- [x] 2.1 Implement the documented Unicode user-word counter and category aggregates; Go tests verify 5/500 = 1.0, 5/50 = 10.0, Buddy turns are excluded, and each user turn is counted once.
- [x] 2.2 Add owner-scoped statistics and category source endpoints; API tests verify principal isolation, source message links, zero-word handling, and that direct requests cannot select another `user_id`.
- [x] 2.3 Exclude deleted conversations from aggregate and source queries; repository tests verify counts, rates, and source rows update after a conversation is marked deleted.

## 3. Statistics interface

- [x] 3.1 Render category counts, user-word denominator, and rate per 100 words; component tests verify the displayed rate matches the API value and an empty account shows an empty state.
- [x] 3.2 Add navigation from a category to each counted finding's saved conversation and source user turn; client tests verify the selected turn is highlighted and unrelated turns are not presented as sources.

## 4. Cross device and account verification

- [x] 4.1 Add E2E coverage for two saved reviewed conversations from separate client sessions, another account, re-review, and deletion; verify the correct counts and source list after each action.
- [x] 4.2 Run relevant Go tests, client tests, lint, and build; verify no review finding or word count crosses account boundaries.

## Workflow follow-up

- Implement after task 11 (`conversation-history`) supplies saved owner-scoped transcripts and deletion behavior, and task 13 (`conversation-review`) supplies categorized findings with source message IDs.
