import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { activeSpecs, checkCoverage, checkCoverageAcrossSpecs, resolveSpec } from './spec-coverage.mjs';

test('selects the active delta before archive and the main spec afterwards', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'buddy-spec-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const delta = join(root, 'openspec/changes/new-feature/specs/nested/example/spec.md');
  const main = join(root, 'openspec/specs/nested/example/spec.md');
  const archive = join(root, 'openspec/changes/archive/date-new-feature/specs/nested/example/spec.md');
  for (const path of [archive, delta]) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, '');
  }
  assert.equal(await resolveSpec(root), delta);
  await rm(delta);
  await assert.rejects(resolveSpec(root), /No active or main specification/);
  await mkdir(dirname(main), { recursive: true });
  await writeFile(main, '');
  assert.equal(await resolveSpec(root), main);
  await writeFile(delta, '');
  await assert.rejects(resolveSpec(root), /Multiple specs/);
});

test('loads main and active delta specs while excluding archived changes', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'buddy-spec-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const main = join(root, 'openspec/specs/spoken-dialogue/spec.md');
  const delta = join(root, 'openspec/changes/copy-message/specs/spoken-dialogue/spec.md');
  const archive = join(root, 'openspec/changes/archive/2026-01-01-old/specs/spoken-dialogue/spec.md');
  for (const [path, content] of [[main, '[SD-001]'], [delta, '[CM-001]'], [archive, '[OLD-001]']]) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content);
  }
  assert.deepEqual(await activeSpecs(root), [main, delta].sort());
});

test('accepts complete scenario coverage', () => {
  assert.deepEqual(checkCoverage('## [SD-001]\n## [SD-002]', 'test [SD-001] test [SD-002]'), []);
});

test('reports missing and unknown IDs', () => {
  assert.deepEqual(checkCoverage('[SD-001]\n[SD-002]', 'test [SD-001] test [SD-999]'), [
    'missing E2E coverage for scenario: SD-002',
    'unknown scenario ID in E2E annotations: SD-999',
  ]);
});

test('reports duplicate IDs in the spec', () => {
  assert.deepEqual(checkCoverage('[SD-001]\n[SD-001]', 'test [SD-001]'), [
    'duplicate scenario ID in spec: SD-001',
  ]);
});

test('allows an unchanged scenario ID to appear in separate main and delta specs', () => {
  assert.deepEqual(checkCoverageAcrossSpecs(['[SD-005]', '[SD-005]'], 'test [SD-005]'), []);
});

test('reports duplicate IDs in E2E annotations', () => {
  assert.deepEqual(checkCoverage('[SD-001]', 'test [SD-001][SD-001]'), [
    'duplicate scenario ID in E2E annotations: SD-001',
  ]);
});

test('documents server-side ElevenLabs setup without exposing credentials to the client', async () => {
  const [readme, envExample, client] = await Promise.all([
    readFile(new URL('../README.md', import.meta.url), 'utf8'),
    readFile(new URL('../.env.example', import.meta.url), 'utf8'),
    readFile(new URL('../desktop/app/page.tsx', import.meta.url), 'utf8'),
  ]);
  for (const name of ['ELEVENLABS_API_KEY', 'ELEVENLABS_VOICE_ID', 'ELEVENLABS_MODEL_ID']) {
    assert.ok(envExample.includes(`${name}=`), `missing ${name} in .env.example`);
    assert.ok(readme.includes(name), `missing ${name} in README`);
  }
  assert.match(readme, /`POST \/v1\/speech`/);
  assert.match(readme, /только текст выбранного ответа Buddy/);
  assert.match(readme, /не включайте его в клиентскую сборку/);
  assert.doesNotMatch(client, /ELEVENLABS_(?:API_KEY|VOICE_ID|MODEL_ID)/);
});
