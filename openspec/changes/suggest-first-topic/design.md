# Design

## Context

`desktop/app/page.tsx` currently renders a static empty-dialog message and keeps conversation history in `messages`. Voice turns send that history to `/v1/turns`. See proposal.md for the motivation and `specs/spoken-dialogue/spec.md` for the behavior contract.

## Goals / Non-Goals

**Goals:** Keep the prompt available only while the conversation is empty, make replacements predictable to test, and leave the existing recording path independent.

**Non-Goals:** Generate personalized prompts with an AI service or persist prompts across conversations or app restarts.

## Decisions

- Keep a small curated English question list in the client. A local list avoids provider latency and a new endpoint; model-generated questions were considered but add network failure and duplicate handling without being required by the scenarios.
- Store only the current prompt as UI state, separate from `messages`. Choose the next item so it differs from the immediately previous item. Never add the prompt to the `history` field sent to `/v1/turns`.
- Keep the prompt while the conversation remains empty, including while recording or after an unusable recording. Clear it once a successful turn adds messages; a new conversation starts with no current prompt.
- Render the prompt and request/replace action in the empty state, while leaving the record button enabled. Keep the prompt outside `.message` elements so exports and history selectors cannot mistake it for a dialogue turn.

## Risks / Trade-offs

- A curated list can feel repetitive over time → include enough varied prompts and only guarantee that consecutive prompts differ, as required.
- A prompt could accidentally enter conversation context if it is modeled as a message → keep prompt state separate and assert the posted history in E2E coverage.

## Migration Plan

No persisted data or API migration is needed. The change can be reverted by removing the empty-state prompt controls and state.
