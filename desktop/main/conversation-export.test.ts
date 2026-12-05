import { test } from 'node:test';
import assert from 'node:assert/strict';

import { buildConversationMarkdown, exportFileName } from './conversation-export';

test('keeps message order and author labels', () => {
  const markdown = buildConversationMarkdown(
    [
      { role: 'user', text: 'I like to practice English' },
      { role: 'buddy', text: 'That sounds great!' },
    ],
    new Date(2026, 11, 5, 14, 30),
  );

  assert.equal(
    markdown,
    [
      '# Conversation with Buddy',
      '',
      'Exported: 2026-12-05 14:30',
      '',
      '**You:** I like to practice English',
      '',
      '**Buddy:** That sounds great!',
      '',
    ].join('\n'),
  );
});

test('builds default file name from local date and time', () => {
  assert.equal(exportFileName(new Date(2026, 0, 2, 9, 5)), 'buddy-2026-01-02-09-05.md');
});
