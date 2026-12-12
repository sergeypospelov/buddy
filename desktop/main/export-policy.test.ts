import assert from 'node:assert/strict';
import test from 'node:test';

import { buildConversationMarkdown, isCopyAllowed } from './export-policy';

test('copy allows only bounded plain text', () => {
  assert.equal(isCopyAllowed('I like practicing English'), true);
  assert.equal(isCopyAllowed(''), false);
  assert.equal(isCopyAllowed('x'.repeat(16_385)), false);
  assert.equal(isCopyAllowed({ text: 'wrong type' }), false);
});

test('Markdown export contains only supplied active messages', () => {
  const markdown = buildConversationMarkdown([
    { role: 'user', text: 'I practice every day.' },
    { role: 'buddy', text: 'That is a good routine!' },
  ]);
  assert.match(markdown ?? '', /\*\*You:\*\* I practice every day\./);
  assert.match(markdown ?? '', /\*\*Buddy:\*\* That is a good routine!/);
  assert.equal(buildConversationMarkdown([]), null);
});
