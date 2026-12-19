# Design

## Context

The desktop currently transcribes locally in `speech-recognition.worker.ts` with `whisper-tiny.en` and keeps only text after submission; it discards the `MediaRecorder` Blob. The Go server also has a Groq path using `verbose_json`, but currently returns only text and segment-level no-speech data. Source recordings are not persisted. The review response from task 13 supplies stable error categories and source message IDs. See proposal.md and specs/word-level-feedback/spec.md.

## Goals / Non-Goals

**Goals:**
- Preserve the source message and token occurrence through review generation, audio timing, API, and client playback.
- Use timestamps derived from the same original recording that supports the review, and do not send it to cloud STT until the user requests audio-linked feedback after disclosure.
- Fall back to the full turn whenever the provider cannot support a reliable precise interval.

**Non-Goals:**
- Live transcription/interim rendering; this is post-conversation feedback.
- Replacing the product's TTS provider or scoring overall pronunciation from an isolated ASR transcript.
- Making a word timestamp itself proof that a pronunciation was wrong.

## Decisions

- Retain the original `MediaRecorder` Blob in active conversation state keyed by message ID; clear it when a conversation is discarded or the app closes. This deliberately does not require task 11 or persist audio. When the user requests word-linked review, disclose the configured cloud STT provider and send only the source recording required for timestamp analysis. If the user does not request it, keep review text-only and offer any local full-turn replay available.
- Compare Groq Whisper, ElevenLabs STT, and Yandex SpeechKit before finalizing the STT adapter. Groq documents word-level timestamp granularity with `verbose_json` ([Groq Speech-to-Text](https://console.groq.com/docs/speech-to-text)); the current backend already has a Groq client, though it does not yet request words. ElevenLabs documents word start/end times ([ElevenLabs STT](https://elevenlabs.io/docs/overview/capabilities/speech-to-text/)). Verify Yandex English and word timing support rather than assuming it. Record English transcription quality, timestamp reliability, interim results, latency, and STT prices; compare TTS pricing separately from STT. Choose Groq if it meets the acceptance corpus, to reuse the existing server adapter; otherwise select the best measured alternative before implementation. Do not use runtime provider failover that could silently change timestamp behavior.
- **Provider comparison (documentation checked 2026-12-19; USD list pricing, excluding account-specific discounts and taxes):**

  | Provider | English, timestamps, confidence | Interim results / latency | STT list price | TTS list price |
  | --- | --- | --- | --- | --- |
  | Groq Whisper Large v3 Turbo | Multilingual; `verbose_json` returns word and segment timestamps. Segment `avg_logprob` and `no_speech_prob` are available, not calibrated word confidence. Vendor reports 12% WER on its published benchmark. | Batch endpoint; docs report 216x real-time speed factor, not an app latency measurement. No interim partials in this endpoint. | $0.04/audio hour; direct uploads are limited to 25 MB on the free tier and 100 MB on the developer tier. | No Groq TTS in the current integration; Buddy uses ElevenLabs. |
  | ElevenLabs Scribe v3 / v3 Live | English and 90+ languages; precise word timestamps. Vendor says v3 has 27% fewer word errors than v2 on FLEURS; no word confidence threshold is documented here. | Batch and real-time products; vendor lists about 150 ms for the realtime product, not measured in Buddy. | $0.20/audio hour batch; $0.22/audio hour realtime; API accepts up to 5 GB and 15 hours in standard mode. | $0.04–$0.08 per 1,000 characters, depending on model. |
  | Yandex SpeechKit API v3 | English (`en-US`); analysis can return word/phrase start and end times. The cited material does not give a comparable English WER or calibrated word confidence. | Streaming API returns intermediate results; no comparable end-to-end latency number found. | Synchronous/streaming: $0.0013327867 per 15-second unit (rounded up); synchronous files are limited to 1 MB/30 sec, while API v3 asynchronous requests allow up to 60 MB/4 hours. | API v1: $10.99999824 per million characters; API v3: $0.0013327867 per request unit. |

  Sources: [Groq STT capabilities and pricing](https://console.groq.com/docs/speech-to-text), [ElevenLabs STT features](https://elevenlabs.io/docs/overview/capabilities/speech-to-text/), [ElevenLabs API pricing](https://elevenlabs.io/pricing/api), [Yandex English models](https://staging.aistudio.yandex.cloud/en/docs/speechkit/stt/models), [Yandex word timing](https://staging.aistudio.yandex.cloud/en/docs/speechkit/stt/analysis), [Yandex pricing](https://staging.aistudio.yandex.cloud/en/docs/speechkit/pricing).

  We do not have configured provider credentials or a labeled acceptance corpus in this workspace, so we did not measure comparative English WER, timestamp boundary error, or app latency. The implementation uses the existing Groq adapter as a provisional provider behind the `WordTranscriber` boundary. Treat empirical provider selection and calibration as a release blocker; do not describe the selected provider as benchmark-validated until those measurements run.
- Extend the internal transcript representation with ordered word tokens, offsets, provider confidence metadata when available, and a boundary reliability flag. Keep original message IDs stable. Every review error carries source message ID and exact quote; the server maps the quote to a specific token occurrence, and rejects ambiguity unless the model identifies the occurrence. Return a word span only when start/end are finite, ordered, within recording duration, and reliable; otherwise return a full-turn playback target.
- Treat recognition confidence conservatively. Use provider confidence where available and calibrated segment confidence as a fallback; flag low or absent confidence as uncertain. A transcript or timestamp alone does not establish a pronunciation error. When reliability cannot be established, display the uncertainty and offer the full recording without an asserted pronunciation correction.
- Add word-span metadata to review output: `sourceMessageId`, token index, occurrence index, `startMs`, `endMs`, and either a precise span or full-turn fallback. Intervals are start-inclusive/end-exclusive and relative to the original recording. Never include a cloud object URL in review JSON; playback uses the Blob retained locally for that message.
- Use browser audio decoding to seek to the nearest audio sample at the requested offsets, then stop at the end offset. This keeps playback tied to the same source and avoids a second provider-generated crop. If decoding or seeking fails, play the whole local turn and show the fallback state.

## Risks / Trade-offs

- [Provider word boundaries may be inaccurate even when present] → Validate English recordings with repeated words, pauses, and varied speaking rates; use full-turn fallback when boundary reliability checks fail.
- [Provider confidence may be segment-level rather than word-level] → Calibrate conservative thresholds on a labeled test set and flag the whole affected segment when confidence cannot distinguish individual words.
- [Browser decoding may vary by codec] → Test supported recording formats and stop playback at decoded sample boundaries; retain full-turn replay as a fallback.
- [A reload clears ephemeral recordings before review] → Keep this capability scoped to the active client conversation; task 11 separately provides durable recordings if cross-session audio review is later required.
- [Provider pricing and capabilities can change] → Store the comparison date and official provider links in the task's evaluation note; keep provider choice behind the existing STT adapter.

## Migration Plan

No persisted audio migration is needed. After task 13 is available, retain active-session recordings, extend the STT response model and review payload, then add word-level UI. Older reviews without timing continue to offer whole-turn playback. Rollback removes word controls and falls back to existing full-turn/audio behavior without deleting recordings from a future history feature.
