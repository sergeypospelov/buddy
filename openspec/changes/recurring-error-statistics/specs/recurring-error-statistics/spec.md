# Spec Delta

## Purpose

Aggregates a learner's recurring language errors across saved, reviewed conversations and links every statistic back to the source utterances that support it.

## ADDED Requirements

### Requirement: Statistics include only the authenticated account's saved reviewed conversations
Buddy SHALL calculate statistics from saved conversations with a completed review and SHALL isolate every query to the authenticated account owner.

#### Scenario: [RES-001] Two reviewed conversations on different devices are included
- **WHEN** the same account has saved and reviewed conversations from two devices
- **THEN** its statistics include findings and user words from both conversations

#### Scenario: [RES-002] Another account's review is excluded
- **GIVEN** accounts A and B have saved reviewed conversations
- **WHEN** account A reads its statistics
- **THEN** no finding or word from account B contributes

### Requirement: Statistics show error counts and frequency per 100 user words
For each stable error category, Buddy SHALL show the number of findings and its frequency as `100 × category findings ÷ user words` across the included conversations.

#### Scenario: [RES-003] Frequency is calculated over a longer conversation set
- **WHEN** a category has 5 findings across 500 user words
- **THEN** Buddy shows 5 findings and a rate of 1.0 per 100 words

#### Scenario: [RES-004] Frequency is calculated over a shorter conversation set
- **WHEN** a category has 5 findings across 50 user words
- **THEN** Buddy shows 5 findings and a rate of 10.0 per 100 words

### Requirement: Category statistics link to their source utterances
Buddy SHALL let the user open the saved source user turns and review findings included in a selected category statistic.

#### Scenario: [RES-005] User opens a category's source examples
- **WHEN** the user selects an error category in the statistics view
- **THEN** Buddy lists the source conversation, user turn, and finding for each counted error

### Requirement: Deleting a conversation removes its statistical contribution
Buddy SHALL exclude a deleted conversation's findings and user words from subsequent statistics and source lists.

#### Scenario: [RES-006] Statistics refresh after a source conversation is deleted
- **WHEN** the owner deletes a saved reviewed conversation and reloads statistics
- **THEN** its findings and words no longer affect counts, rates, or source examples

### Requirement: Statistics update from a completed review without double counting
Buddy SHALL include a saved conversation's findings after a review completes and SHALL count each current finding only once if that review is requested again.

#### Scenario: [RES-007] User requests the same review again
- **WHEN** the owner regenerates a review for an already reviewed saved conversation
- **THEN** statistics reflect the current review once rather than adding a duplicate copy
