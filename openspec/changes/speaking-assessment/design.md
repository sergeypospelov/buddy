# Design

## Context

The client currently stores turns in memory and requests replies from Go `/v1/replies`; no review or scoring API exists. Task 13 introduces a user-requested review with source message IDs and validated quotes. See proposal.md and specs/speaking-assessment/spec.md.

## Goals / Non-Goals

**Goals:**
- Add four independent criterion results to the existing review response.
- Keep each score explainable with source evidence and avoid fabricated numeric ratings when evidence is sparse.
- Use one stable score scale that can be compared between conversations.

**Non-Goals:**
- Live corrections, speaking interruption, or a single overall English score.
- Persistent progress analytics; task 16 handles account-wide recurring-error statistics.
- Treating ASR-uncertain wording as reliable grammar or vocabulary evidence.

## Decisions

- Extend the task 13 review response with an `assessment` object keyed by `grammar`, `tense_consistency`, `vocabulary`, and `coherence`. Each criterion is either `{score: 1..5, evidence: [{sourceMessageId, quote}], explanation}` or `{status: "insufficient_data"}`. The client localizes that status as «Недостаточно данных». A single 1–5 scale is simpler to read than CEFR labels or a 0–100 percentage; it is rubric-based rather than a claim of standardized proficiency.
- Anchor the 1–5 scale consistently: 1 = frequent difficulty that obscures meaning; 2 = basic control with frequent issues; 3 = generally understandable with noticeable gaps; 4 = strong control with occasional issues; 5 = consistently effective and appropriate use. Assess grammar for sentence structure and forms, tense consistency for time reference across clauses, vocabulary for range and precision, and coherence for logical connection and topic flow. Do not combine criteria into one total.
- Require at least two independent pieces of evidence for a numeric score. For tense consistency, evidence must include at least two clauses with clear time references; for coherence, at least two linked user turns or a sustained narrative. If a criterion cannot meet its evidence rule, return `insufficient_data` independently of the other criteria. This is more conservative than allowing a fluent-sounding model guess from one short phrase.
- Run assessment as part of the task 13 on-demand review request, never inside `/v1/replies`. Keep the assessment separate from corrections and positive phrase data. This avoids a second provider call and ensures the rubric sees the same complete user-turn sequence.
- Validate every evidence message ID against the submitted user turns and every quote as an exact span in that turn. Reject the numeric score for a criterion if its evidence is invalid or missing; do not fail the whole review unless the response structure itself is malformed. Client rendering hides the score and shows insufficient data for that criterion.
- Render a four-row rubric in the review screen. Each row shows the criterion name, score or insufficient-data state, evidence quote, and explanation. Keep each row independently readable on narrow screens and do not display a score before review completion.

## Risks / Trade-offs

- [A 1–5 score can feel more precise than the evidence supports] → Show criterion-specific evidence and explanation beside every score; use insufficient data when evidence is sparse.
- [The model may produce plausible but unsupported examples] → Validate IDs and exact quotes against user turns and suppress invalid criterion scores.
- [The model may conflate grammar and tense consistency] → Define separate anchors in the system rubric and add contrastive fixtures where one criterion is strong and the other weak.
- [A short conversation may receive few scores] → Explain the insufficient-data state as a deliberate result and allow the learner to request another review after more practice.

## Migration Plan

No database migration is needed. Add the assessment field to the task 13 response and render it only when present; older review responses remain valid without scores. Deploy server and client together. Rollback removes the rubric field and UI while preserving the base review operation.
