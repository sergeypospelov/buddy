import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { activeSpecs, checkCoverage, checkCoverageAcrossSpecs, resolveSpec, run } from './spec-coverage.mjs';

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

test('scopes selected-spec coverage without treating other specs as unknown', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'buddy-spec-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const spec = join(root, 'browser/spec.md');
  const e2e = join(root, 'e2e');
  await mkdir(dirname(spec), { recursive: true });
  await mkdir(e2e, { recursive: true });
  await writeFile(spec, '#### Scenario [WEB-001]');
  await writeFile(join(e2e, 'browser.spec.ts'), 'test [WEB-001] and another spec [ACCT-001]');
  await run([spec], e2e);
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

test('documents HTTPS browser entry and mic recovery without provider keys', async () => {
  const docs = await readFile(new URL('../docs/browser-client.md', import.meta.url), 'utf8');
  assert.match(docs, /task 18 origin/);
  assert.match(docs, /`\/v1\/turns`/);
  assert.match(docs, /`navigator\.mediaDevices\.getUserMedia`/);
  assert.match(docs, /site settings/);
  assert.match(docs, /`OIDC_WEB_REDIRECT_URI=https:\/\/buddy\.example\/v1\/auth\/callback`/);
  assert.match(docs, /--spec \.\.\/openspec\/changes\/browser-client\/specs\/browser-client\/spec\.md/);
  assert.doesNotMatch(docs, /OIDC_WEB_CLIENT_SECRET|GOOGLE_ACCESS_TOKEN|GROQ_API_KEY|ELEVENLABS_API_KEY/);
});

test('documents OAuth registration and backend-only runtime credentials', async () => {
  const docs = await readFile(new URL('../docs/account-authentication.md', import.meta.url), 'utf8');
  for (const name of ['BUDDY_PUBLIC_ORIGIN', 'OIDC_WEB_CLIENT_ID', 'OIDC_WEB_CLIENT_SECRET', 'OIDC_ELECTRON_CLIENT_ID', 'OIDC_WEB_REDIRECT_URI', 'DATABASE_URL']) {
    assert.ok(docs.includes(name), `missing ${name} in account authentication docs`);
  }
  assert.match(docs, /`https:\/\/buddy\.example\/v1\/auth\/callback`/);
  assert.match(docs, /fake OIDC providers/);
  assert.match(docs, /do not require Google credentials, PostgreSQL, Groq, or ElevenLabs/);
});
