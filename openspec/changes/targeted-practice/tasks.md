# Tasks

## 1. Exercise API and focused generation

- [x] 1.1 Define validated exercise state for source finding ID, category, quote, correction, and target skill; Go contract tests verify known categories, size limits, and rejection of missing finding context.
- [x] 1.2 Add separate exercise generation and answer-feedback handlers with a dedicated prompt; handler tests verify they do not call or mutate ordinary `/v1/replies` dialogue history.
- [x] 1.3 Add category-to-target guidance and a past-tense exercise fixture; prompt tests verify a past-tense finding produces a prompt such as describing yesterday and feedback evaluates the same tense target.
- [x] 1.4 Preserve exercise ID, target, and attempt context across retries and keep failures retryable; API tests verify a second attempt requires no new finding selection and failed calls do not advance attempt state.

## 2. Client exercise flow

- [x] 2.1 Add a «Потренировать» action to each supported review finding and start a separate exercise view; component tests verify the selected finding ID and target remain attached to the exercise.
- [x] 2.2 Render the prompt, answer input, target-specific feedback, and retry action; component tests verify feedback stays on target and retry preserves the learning objective.
- [x] 2.3 Keep exercise turns outside the original conversation and review; client tests verify starting, answering, and retrying an exercise does not modify either source view.

## 3. End-to-end verification

- [x] 3.1 Add E2E cases for starting from a past-tense remark, receiving focused feedback, and retrying without reselecting; verify the original dialogue and review remain unchanged.
- [x] 3.2 Run relevant Go tests, client tests, lint, and build; verify malformed provider responses show a retryable error and do not lose the active exercise target.

## Workflow follow-up

- Implement after task 13 (`conversation-review`) provides stable finding IDs, categories, quotes, and corrections.
