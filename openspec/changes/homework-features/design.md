# Design

## API

- `POST /v1/turns` — form-fields: `audio`, `history`, optional `difficulty`, `persona`.
- `POST /v1/topic` — JSON `{historyTopics?: string[]}` → `{topic: string}`.
- `POST /v1/review` — JSON `{history: Message[]}` → scores + notes.

## Client

- State: messages, difficulty, persona, devices, level, draft transcript, review, errorStats (localStorage).
- Mic level via AnalyserNode; device via `getUserMedia({ deviceId })`.
- Live draft: optional partial via MediaRecorder timeslice + best-effort client hint (full live ASR requires streaming API; UI supports draft placeholder).

## Personas

- Buddy (default), Barista, Teacher — different system prompts and avatars.
