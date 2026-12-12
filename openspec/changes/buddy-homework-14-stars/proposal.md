# Proposal

## Why

Buddy already proves the core voice dialogue, but the current MVP has no guided opening, message actions, conversation export, speaking-level control, partner choice, or feedback loop after practice. A focused 14-star homework set should make a completed conversation useful and turn the MVP into a richer practice experience without introducing account or deployment work.

## What Changes

- Add an English warm-up opener that can be generated in an empty conversation and replaced without selecting an unrelated topic.
- Add text-only copying for the user transcript and Buddy response.
- Export the current conversation as Markdown with author, text, and conversation order.
- Let a started conversation switch between simple and complex English while preserving history.
- Add at least two selectable conversation partners with distinct names, descriptions, avatars, and system prompts.
- Generate a post-conversation review with a good phrase and cited corrections.
- Extend the review with grammar, tense consistency, vocabulary, and coherence ratings or "Недостаточно данных".
- Start a focused practice attempt from a review difficulty and give feedback on repeated attempts.

## Capabilities

### New Capabilities
- `warmup-topic`: Generate and replace an English warm-up question in an empty conversation.
- `message-copy`: Copy each transcript or Buddy reply as plain text without author labels or neighboring messages.
- `conversation-export`: Download the open conversation as Markdown with only its own ordered messages.
- `speech-level`: Switch an active conversation between simple and complex English while retaining history.
- `conversation-partners`: Select partners and keep partner identity and system behavior visible in the active dialogue.
- `conversation-review`: Generate an on-demand final review containing a good phrase and grounded correction examples.
- `review-criteria`: Rate grammar, tense consistency, vocabulary, and coherence with evidence or insufficient-data status.
- `targeted-practice`: Create and retry an exercise based on a specific review difficulty.

### Modified Capabilities
- `spoken-dialogue`: Extend the existing conversation contract with partner, level, opener, review, and targeted-practice API inputs while preserving existing recording and retry behavior.

## Impact

- Electron/Next.js client: controls and panels for warm-up, copy, export, speaking level, partners, review, and practice.
- Electron main process: secure Markdown download behavior and plain-text clipboard integration.
- Go backend: partner and level turn parameters, warm-up/review/practice endpoints, strict JSON responses, and grounding checks.
- Groq integration: contextual prompt construction and structured review/practice responses.
- E2E tests: new stable scenario IDs and mock-AI fixtures; existing `SD-*` scenarios remain intact.
