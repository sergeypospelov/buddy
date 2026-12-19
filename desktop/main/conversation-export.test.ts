import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { formatConversation, isExportHistory, writeConversation } from './conversation-export';
import type { ExportMessage } from './conversation-export';

test('preserves Markdown symbols and line breaks inside a text fence', () => {
  const text = '# Title\n\n````\n<script>text</script>\n';
  assert.equal(formatConversation([{ role: 'user', text }]),
    '## Вы\n\n`````text\n# Title\n\n````\n<script>text</script>\n`````\n');
});

test('exports Alex as the author and rejects unknown partner IDs', () => {
  const messages = [{ role: 'buddy', text: 'What can I get you?', partner: 'alex' }] as const;
  assert.ok(isExportHistory(messages));
  assert.match(formatConversation([...messages]), /^## Alex\n/);
  assert.equal(isExportHistory([{ ...messages[0], partner: 'constructor' }]), false);
});

test('does not replace a file whose extension was added after the dialog', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'buddy-export-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const selected = join(directory, 'conversation');
  const messages: ExportMessage[] = [{ role: 'buddy', text: 'Hello!' }];

  await writeConversation(selected, messages);
  assert.equal(await readFile(`${selected}.md`, 'utf8'), formatConversation(messages));

  await writeFile(`${selected}.md`, 'Existing conversation', 'utf8');
  await assert.rejects(writeConversation(selected, messages), { code: 'EEXIST' });
  assert.equal(await readFile(`${selected}.md`, 'utf8'), 'Existing conversation');
});
