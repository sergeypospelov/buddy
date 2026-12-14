import assert from 'node:assert/strict';
import test from 'node:test';

import { conversationMarkdown, exportFileName } from '../app/export.ts';

test('keeps the text, author and order of every line', () => {
  const markdown = conversationMarkdown(
    [
      { author: 'Вы', text: 'I like to practice English' },
      { author: 'Mia', text: 'What can I get for you today?' },
    ],
    'Mia',
    new Date(2026, 11, 14, 10, 5),
  );
  assert.match(markdown, /^# Разговор с Mia/m);
  assert.ok(markdown.indexOf('### 1. Вы') < markdown.indexOf('### 2. Mia'));
  assert.ok(markdown.indexOf('I like to practice English') < markdown.indexOf('What can I get for you today?'));
  assert.doesNotMatch(markdown, /Тема для разминки|Скопировать/);
});

test('file names are sortable and end in .md', () => {
  const name = exportFileName(new Date(2026, 11, 14, 9, 7));
  assert.equal(name, 'buddy-conversation-2026-12-14-0907.md');
  assert.ok(name.endsWith('.md'));
});
