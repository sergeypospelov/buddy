# Tasks

## 1. STT provider and timing contract

- [ ] 1.1 Compare Groq Whisper, ElevenLabs STT, and Yandex SpeechKit for English accuracy, word timestamps, interim results, latency, and documented limits; record the chosen STT option and compare STT and TTS prices separately in a dated provider matrix.
- [x] 1.2 Extend the selected STT adapter to return ordered words, millisecond offsets, recording duration, and available confidence metadata; Go contract tests verify valid words, missing boundaries, out-of-range values, and provider errors.
- [x] 1.3 Add a conservative boundary/confidence classifier and map review quotes to one source token occurrence; unit tests cover repeated words, ambiguous quotes, low confidence, and the full-turn fallback.

## 2. Source audio retention and disclosure

- [ ] 2.1 Retain each submitted `MediaRecorder` Blob in active conversation state keyed by user message ID; client tests verify cancel, conversation reset, and app teardown clear the corresponding audio.
- [x] 2.2 Show the configured STT provider disclosure before word-linked analysis and send audio only after the user requests it; API/UI tests verify declining sends no audio and requesting analysis sends only the source turns needed by the review.
- [ ] 2.3 Return timestamp evidence linked to stable source message IDs from the review flow; Go tests verify no recording is written to persistent storage or included in application logs.

## 3. Word review and audio playback

- [x] 3.1 Render each remark with its source user turn, word occurrence, and millisecond interval; component tests verify the second occurrence is distinguished when the same word appears twice.
- [x] 3.2 Implement playback of the selected interval from the matching local source Blob; browser tests verify playback starts and stops at the selected offsets and uses the matching message audio.
- [x] 3.3 Render full-turn replay when boundaries are missing or unreliable and mark uncertain recognition; component tests verify no precise interval or asserted pronunciation error is shown for uncertain words.

## 4. End-to-end verification

- [x] 4.1 Add E2E scenarios for repeated-word playback, unreliable-boundary fallback, uncertain recognition, provider disclosure, and declining audio analysis; verify each behavior against the spec scenarios.
- [x] 4.2 Run relevant Go tests, client tests, lint, and build; verify provider credentials remain server-side and tests use a fake STT provider unless an explicitly configured provider comparison is being run.

## Workflow follow-up

- Implement after task 13 (`conversation-review`) provides stable review items and source message IDs.
- This change operates on recordings in the active client conversation; task 11 is only needed if audio-linked reviews must survive closing or switching devices.
