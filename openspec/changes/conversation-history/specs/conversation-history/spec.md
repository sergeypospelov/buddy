# Spec Delta

## Purpose

Stores a user's submitted conversations and original voice recordings privately so the same account can resume practice and replay its turns across devices.

## ADDED Requirements

### Requirement: User is informed before saving a conversation
Buddy SHALL require an explicit save action and clearly disclose that the account's submitted audio recordings, transcripts, and Buddy replies will be stored on the server before saving them.

#### Scenario: [HST-001] User confirms saving
- **WHEN** the user confirms the save notice for a conversation
- **THEN** Buddy stores its submitted user audio, transcripts, and replies in that account

#### Scenario: [HST-002] User declines saving
- **WHEN** the user declines or dismisses the save notice
- **THEN** Buddy does not upload or retain the conversation as server history

#### Scenario: [HST-003] Turns continue to save after confirmation
- **GIVEN** the user has explicitly saved a conversation
- **WHEN** the user submits another turn in that conversation
- **THEN** Buddy stores the submitted recording, transcript, and reply in the same conversation

### Requirement: Saved conversation is restored in order for its owner
Buddy SHALL make a saved conversation available to its owner on another authenticated device in its original turn order and provide its turns as context when the owner continues that conversation.

#### Scenario: [HST-004] Owner opens saved conversation on another device
- **WHEN** the owner signs in on another device and opens the saved conversation
- **THEN** all saved turns appear in their original order

#### Scenario: [HST-005] Owner continues a saved conversation
- **GIVEN** a saved turn says the user mentioned a guitar
- **WHEN** the owner continues the same conversation on another device and asks which instrument they mentioned
- **THEN** Buddy answers using the saved conversation context

### Requirement: User can replay their original submitted recording
Buddy SHALL let the owner play the original audio recording for each submitted user turn, independently of any synthesized Buddy speech.

#### Scenario: [HST-006] Owner replays a user turn
- **WHEN** the owner selects replay for one of their saved turns
- **THEN** Buddy plays the audio originally submitted for that turn

### Requirement: Saved conversation and audio are private to the owner
Buddy SHALL authorize every conversation and recording read against the authenticated owner, including requests made through a previously obtained direct audio URL.

#### Scenario: [HST-007] Another account requests conversation or recording
- **GIVEN** a conversation and recording belong to account A
- **WHEN** account B requests the conversation or its audio by API or direct URL
- **THEN** the server denies access without returning conversation or audio data

### Requirement: Deleting a conversation revokes its recordings
When the owner deletes a saved conversation, Buddy SHALL remove it from history and deny access to its recordings, including through URLs obtained before deletion.

#### Scenario: [HST-008] Deletion is observed on another device
- **WHEN** the owner deletes a conversation and refreshes history on another device
- **THEN** the conversation is absent and each prior audio URL is no longer playable

### Requirement: Only submitted turns are synchronized
Buddy SHALL store only turns the user submits and SHALL NOT synchronize microphone-level indicators or unfinished recordings.

#### Scenario: [HST-009] User cancels an unfinished recording
- **WHEN** the user cancels recording before submitting a turn
- **THEN** the unfinished audio is not added to server history
