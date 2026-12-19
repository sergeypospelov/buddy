# Spec Delta

## Purpose

Adds an evidence-based rubric to the requested conversation review, helping learners distinguish strengths and gaps in grammar, tense consistency, vocabulary, and coherence.

## ADDED Requirements

### Requirement: Review rates the four speech criteria separately
An assessment in the requested review SHALL report grammar, tense consistency, vocabulary, and coherence as separate criteria, each with a score from 1 to 5 or the insufficient-data state.

#### Scenario: [SA-001] Conversation supports all criteria
- **WHEN** a requested review has enough user speech to assess all four criteria
- **THEN** it displays a separate 1-to-5 score for grammar, tense consistency, vocabulary, and coherence

#### Scenario: [SA-002] Assessment appears only in requested review
- **WHEN** the user is still practicing and has not requested a completed-conversation review
- **THEN** Buddy does not display or speak criterion scores during the conversation

### Requirement: Every numeric criterion score has evidence
For every numeric criterion score, Buddy SHALL show a source example from the conversation and explain how that example supports the score.

#### Scenario: [SA-003] Scored criterion includes supporting example
- **WHEN** Buddy displays a numeric criterion score
- **THEN** the same criterion displays a user example and an explanation tied to that criterion

### Requirement: Insufficient evidence is not scored
When the conversation does not provide enough evidence for a criterion, Buddy SHALL display «Недостаточно данных» instead of a numeric score.

#### Scenario: [SA-004] One criterion lacks enough evidence
- **WHEN** a conversation has insufficient evidence for tense consistency but enough evidence for vocabulary
- **THEN** tense consistency shows «Недостаточно данных» while vocabulary can show a score with its supporting example
