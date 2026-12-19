# Spec Delta

## Purpose

Connects a language-learning remark to a specific word occurrence in the user's original audio, so the learner can verify the evidence by replaying the right moment.

## ADDED Requirements

### Requirement: Word-level remarks identify their source occurrence
Every word-level remark SHALL identify the source user message, the word occurrence, and its start and end offsets in milliseconds from the beginning of that message's original recording.

#### Scenario: [WLF-001] Remark points to one occurrence of a repeated word
- **WHEN** a remark concerns the second occurrence of a word repeated in one user turn
- **THEN** it identifies that turn, the second occurrence, and its precise millisecond interval

#### Scenario: [WLF-002] Timestamp interval is returned
- **WHEN** a word boundary is reliable
- **THEN** the remark provides a start-inclusive and end-exclusive interval in milliseconds from the original recording start

### Requirement: Selecting a word remark replays its source audio
Buddy SHALL replay the audio interval identified by the selected remark from the original recording for its source user message.

#### Scenario: [WLF-003] User selects a repeated word occurrence
- **WHEN** the user selects a remark for one occurrence of a repeated word
- **THEN** playback starts and ends at that occurrence's interval in the correct original recording

### Requirement: Unreliable word boundaries fall back to the full turn
When word boundaries are missing or unreliable, Buddy SHALL offer replay of the full source utterance and SHALL NOT present guessed offsets as precise timestamps.

#### Scenario: [WLF-004] Word boundary confidence is insufficient
- **WHEN** a remark refers to a word whose audio boundaries are unreliable
- **THEN** Buddy offers playback of the full source utterance and does not expose a fabricated word interval

### Requirement: Uncertain recognition is labeled as uncertain
Buddy SHALL mark uncertain speech recognition as uncertain and SHALL NOT present it as an established pronunciation error without reliable evidence.

#### Scenario: [WLF-005] Recognized word is uncertain
- **WHEN** speech recognition cannot reliably distinguish a word in the source audio
- **THEN** the remark labels the recognition as uncertain and does not claim the user mispronounced the word

### Requirement: User is informed before audio is sent for timestamp analysis
Before sending a recording to a cloud STT provider to produce word timestamps, Buddy SHALL tell the user that the recording will be sent to that provider and SHALL send it only after the user requests the audio-linked review.

#### Scenario: [WLF-006] User requests audio-linked review
- **WHEN** the user requests word-level feedback after seeing the provider disclosure
- **THEN** Buddy sends only the submitted source recording needed for that review to the configured STT provider

#### Scenario: [WLF-007] User does not request audio-linked review
- **WHEN** the user declines or does not request audio-linked feedback
- **THEN** Buddy does not send the recording to the STT provider for timestamp analysis
