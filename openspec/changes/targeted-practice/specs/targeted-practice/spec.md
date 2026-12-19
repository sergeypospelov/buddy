# Spec Delta

## Purpose

Turns an evidenced issue from a conversation review into a focused practice exercise, so the learner can try the correction and receive feedback on that same skill.

## ADDED Requirements

### Requirement: Exercise starts from a specific review finding
Buddy SHALL let the user start an exercise from a selected review finding and SHALL derive its learning target from that finding's category and evidence.

#### Scenario: [TP-001] User starts from a tense error
- **WHEN** the user starts practice from a past-tense finding
- **THEN** Buddy gives a prompt that elicits past-tense speech, such as describing what the user did yesterday

#### Scenario: [TP-002] Exercise retains finding identity
- **WHEN** the user starts practice from one of several findings
- **THEN** the exercise remains linked to the selected finding and its learning target

### Requirement: Exercise feedback addresses the selected difficulty
After each exercise answer, Buddy SHALL give feedback on the linked learning target and SHALL not replace that feedback with an unrelated general conversation response.

#### Scenario: [TP-003] User answers a focused exercise
- **WHEN** the answer contains evidence relevant to the selected learning target
- **THEN** Buddy explains whether the target skill was used successfully and gives a focused next step

### Requirement: User can retry the same exercise
After feedback, Buddy SHALL offer another attempt that retains the same learning target without requiring the user to select the original finding again.

#### Scenario: [TP-004] User retries after feedback
- **WHEN** the user chooses to try again
- **THEN** Buddy presents another attempt for the same difficulty and evaluates the new answer against that difficulty

### Requirement: Exercise does not rewrite the reviewed conversation
Buddy SHALL keep exercise turns and feedback separate from the source conversation and its completed review.

#### Scenario: [TP-005] Exercise is completed
- **WHEN** the user starts and answers an exercise from a review
- **THEN** the original conversation and review remain unchanged
