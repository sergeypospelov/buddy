# Design

## Context

The current UI records WebM/Opus and sends the completed file to `/v1/turns`, where the Go server calls Groq's file-based Whisper endpoint. That path cannot return interim text. Electron 38 also does not provide a dependable built-in speech recognizer. The selected design runs recognition locally in the sandboxed renderer and keeps the existing server responsible only for Buddy's text reply.

## Goals / Non-Goals

**Goals:** Show cumulative interim hypotheses and corrections from the selected microphone while recording; commit one final transcript before requesting a reply; allow reply retries from text alone; keep recorded audio on the device.

**Non-Goals:** Add a hosted speech API, make speech recognition depend on Groq credentials, or remove `/v1/turns` for older clients.

## Decisions

- Run `@huggingface/transformers` in a dedicated Web Worker with the quantized English Whisper ONNX model `onnx-community/whisper-tiny.en`. The app downloads public model files on first use and the browser cache reuses them; inference runs on-device. No speech-service key is required. The UI explains the first model download and reports loading or recognition errors.
- Feed the worker 16 kHz PCM frames from the same `MediaStream` used by the recorder and meter. The selected `deviceId` is applied to `getUserMedia` before either consumer sees the stream. The worker keeps one recognizer alive for the conversation and resets only per-turn audio buffers.
- Run inference on cumulative audio snapshots as enough samples arrive. Each result is the complete current hypothesis, so the UI replaces the text in one draft and allows Whisper to correct earlier words. On stop, run a final pass over the complete captured audio. Pauses do not finalize or send a turn; cancel terminates the current recognition session and clears its buffers and draft.
- Keep speech audio out of the Go API. After the worker emits a final transcript, commit one user message and call `POST /v1/replies` with `{history, transcript, level}`. The server validates the text and level, then uses the existing reply provider. Preserve `/v1/turns` for older clients. A failed reply retains the committed transcript and retry sends the same text and prior history without audio.
- In E2E, replace the Worker with a test recognizer that consumes actual audio frames from the fake input device, emits a sequence of cumulative hypotheses including a correction, and chooses its final result from the observed signal and frame count. It must not emit a final transcript when it receives no usable audio.

## Risks / Trade-offs

- The first recognition use requires an internet connection to fetch model files; subsequent use relies on the browser cache. Model download or cache failure is reported and the user can try again.
- CPU inference may take longer than the speaker's pace, especially on older devices. The Worker serializes inference and the final pass uses all captured audio; interim results remain a best-effort preview.
- A browser or OS may not support 16 kHz audio contexts. The client resamples frames before passing them to the model.
- A dropped window or cancelled recording can leave inference in progress. Per-session identifiers reject late events, and cancellation clears session audio before another turn starts.

## Migration Plan

No server deployment or stored-data migration is required. Ship the worker and `/v1/replies` with the UI, preserve `/v1/turns` for compatibility, and let the local model populate its browser cache on first use.
