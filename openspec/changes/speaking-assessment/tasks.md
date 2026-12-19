# Tasks

## 1. Assessment contract and rubric

- [x] 1.1 Add the four rubric criteria and anchored 1–5 scale to the review response contract; Go contract tests verify every criterion has either a valid score or `insufficient_data`.
- [x] 1.2 Add criterion-specific evidence thresholds and prompt guidance; fixture tests verify grammar, tense consistency, vocabulary, and coherence are assessed independently, including a short sample with only one criterion assessable.
- [x] 1.3 Validate every score against its exact user-turn evidence and explanation; Go tests verify invalid quotes or missing evidence suppress only the affected score and never create invented examples.

## 2. Review screen

- [x] 2.1 Render four separate criterion rows with score or «Недостаточно данных»; component tests verify all four criteria remain distinct and no combined score is displayed.
- [x] 2.2 Show exact source examples and criterion-specific explanations for every scored row; component tests verify each displayed example is associated with its criterion and source turn.
- [x] 2.3 Keep the rubric inside the requested post-conversation review state; UI tests verify no score appears during live dialogue or before review completes.

## 3. Integration verification

- [x] 3.1 Add E2E cases for a sufficiently detailed conversation and for criterion-specific insufficient evidence; verify one criterion can show «Недостаточно данных» while another shows a supported score.
- [x] 3.2 Run relevant Go tests, client tests, lint, and build; verify review generation failures preserve the conversation and the score schema matches the spec.

## Workflow follow-up

- Implement after task 13 (`conversation-review`) provides the on-demand review endpoint and source-turn evidence.
