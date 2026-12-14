import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';

import { uniqueDownloadPath } from './download-policy';

test('keeps the requested Markdown name when it is free', () => {
  assert.equal(
    uniqueDownloadPath('/downloads', 'buddy-conversation-2026-12-14-1010.md', () => false),
    join('/downloads', 'buddy-conversation-2026-12-14-1010.md'),
  );
});

test('adds a numeric suffix instead of overwriting', () => {
  const taken = new Set([
    join('/downloads', 'buddy-conversation.md'),
    join('/downloads', 'buddy-conversation-2.md'),
  ]);
  assert.equal(
    uniqueDownloadPath('/downloads', 'buddy-conversation.md', (path) => taken.has(path)),
    join('/downloads', 'buddy-conversation-3.md'),
  );
});

test('strips a directory from the page-provided file name', () => {
  assert.equal(
    uniqueDownloadPath('/downloads', '../outside.md', () => false),
    join('/downloads', 'outside.md'),
  );
});
