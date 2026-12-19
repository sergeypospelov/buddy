# Spec Delta

## Purpose

Provides an on-demand review of a completed practice conversation. Reviews help learners understand what they said well and how to improve, without interrupting the conversation with corrections.

## ADDED Requirements

### Requirement: Review is requested after a conversation
The system SHALL generate a review only after the user requests one for a completed conversation, and SHALL NOT insert corrections into the live dialogue.

#### Scenario: [REV-001] User requests a completed conversation review
- **WHEN** the user requests a review after a conversation has ended
- **THEN** the system returns a review separate from the conversation turns

#### Scenario: [REV-002] Conversation is still in progress
- **WHEN** the user has not ended the conversation
- **THEN** Buddy continues the dialogue without unsolicited review corrections

### Requirement: Review includes a supported successful phrase
The system SHALL identify a successful phrase from the user's conversation and explain what was effective about it.

#### Scenario: [REV-003] User has a successful phrase
- **WHEN** a review is generated for a conversation containing an effective user phrase
- **THEN** the review quotes that phrase and explains its strength

### Requirement: Review explains evidenced errors
For each error included in a review, the system SHALL provide the user's original wording, a suggested correction, and an explanation grounded in the conversation.

#### Scenario: [REV-004] Conversation contains an evidenced error
- **WHEN** a review identifies an error in a user turn
- **THEN** the review includes the exact source wording, a correction, and an explanation

#### Scenario: [REV-005] Conversation contains no evidenced errors
- **WHEN** a review finds no supported errors
- **THEN** the review reports no corrections and does not invent an example

### Requirement: Review evidence must refer to source turns
The system SHALL associate each quoted phrase and correction with the user turn that supports it, and SHALL not present unsupported or altered wording as a quotation.

#### Scenario: [REV-006] Model returns a quote that is not present in the conversation
- **WHEN** review output includes quoted wording that cannot be matched to the source user turn
- **THEN** the system omits or rejects that item instead of presenting it as a quote

#### Scenario: [REV-007] Review generation fails
- **WHEN** review generation fails or returns unusable evidence
- **THEN** the conversation remains available and the user receives a clear error with an option to retry

### Requirement: Each correction has a stable error category
The system SHALL attach one stable category to each correction so later reviews and account statistics can refer to the same kind of issue consistently.

#### Scenario: [REV-008] Error receives a supported category
- **WHEN** a correction is included in a review
- **THEN** it carries one category from `grammar`, `tense_consistency`, `vocabulary`, `coherence`, or `other`
