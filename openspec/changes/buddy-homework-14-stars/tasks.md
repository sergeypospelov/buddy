# Tasks

## 1. Backend Contract

- [x] 1.1 Extend turn request handling with optional partner and speech-level fields, preserving existing defaults and history; verify Go unit tests cover valid and invalid values.
- [x] 1.2 Add an opener endpoint that returns a unique English warm-up question and verify mock-provider tests reject repeated questions.
- [x] 1.3 Add review and practice endpoints with strict structured JSON; verify tests validate grounded quotes, insufficient-data criteria, and repeat attempts.
- [x] 1.4 Extend Groq prompt construction for two partner prompts and two speech levels; verify generated prompts and response parsing in Go tests.

## 2. Electron Bridge

- [x] 2.1 Add clipboard and Markdown download methods to the Electron main/preload bridge; verify node policy tests allow plain-text copy and create only `.md` downloads.
- [x] 2.2 Keep a copy/export allowlist and active-conversation guard in the bridge; verify exports cannot include messages from another conversation.

## 3. Warm-up, Copy, Export

- [x] 3.1 Add empty-conversation warm-up and replacement controls; verify TOP-001..TOP-003 E2E scenarios.
- [x] 3.2 Add copy actions to transcript and Buddy reply rows; verify CPY-001 and CPY-002 E2E or DOM tests.
- [x] 3.3 Add export action and Markdown formatting for only the active conversation; verify EXP-001 and EXP-002 E2E scenarios.

## 4. Speaking Level and Partners

- [x] 4.1 Add simple/complex speech-level controls that preserve active history; verify LVL-001 and LVL-002 E2E scenarios.
- [x] 4.2 Add at least two partner cards with name, description, avatar, and selection state; verify PER-001 and PER-002 E2E scenarios.
- [x] 4.3 Pass partner and level through every turn without clearing existing messages; verify turn payload tests and voice regression SD-001..SD-008.

## 5. Review and Targeted Practice

- [x] 5.1 Add on-demand review panel with good phrase and grounded correction examples; verify REV-001..REV-003 E2E scenarios.
- [x] 5.2 Add separate grammar, tense, vocabulary, and coherence results with sufficient-data rules; verify CRT-001 and CRT-002.
- [x] 5.3 Add difficulty-to-practice flow and repeat-attempt feedback; verify DRL-001 and DRL-002.

## 6. Final Verification

- [x] 6.1 Run Go tests, desktop build, specification coverage, and Playwright E2E without Groq credentials; verify all results pass.
- [x] 6.2 Run OpenSpec strict validation and update the README with new controls and test commands; verify validation and documentation checks pass.
