import { test } from 'node:test';
import assert from 'node:assert/strict';

import { BUDDY_ORIGIN, isTrustedAudioPermission, isTrustedClipboardWrite, isTrustedDownload, isTrustedNavigation, uniqueFileName } from './permission-policy';

const trustedAudio = {
  permission: 'media',
  origin: `${BUDDY_ORIGIN}/`,
  isMainFrame: true,
  mediaTypes: ['audio'],
};

test('allows audio capture for the main frame of the Buddy origin', () => {
  assert.equal(isTrustedAudioPermission(trustedAudio), true);
});

test('denies video and mixed media requests', () => {
  assert.equal(isTrustedAudioPermission({ ...trustedAudio, mediaTypes: ['video'] }), false);
  assert.equal(isTrustedAudioPermission({ ...trustedAudio, mediaTypes: ['audio', 'video'] }), false);
  assert.equal(isTrustedAudioPermission({ ...trustedAudio, mediaTypes: ['unknown'] }), false);
  assert.equal(isTrustedAudioPermission({ ...trustedAudio, mediaTypes: [] }), false);
});

test('denies non-media permissions', () => {
  for (const permission of ['geolocation', 'notifications', 'display-capture', 'openExternal']) {
    assert.equal(isTrustedAudioPermission({ ...trustedAudio, permission }), false, permission);
  }
});

test('denies media requests outside the Buddy origin', () => {
  for (const origin of ['http://localhost:8080', 'http://127.0.0.1:8081', 'https://example.com', '', 'not a url']) {
    assert.equal(isTrustedAudioPermission({ ...trustedAudio, origin }), false, origin);
  }
});

test('denies media requests from sub frames', () => {
  assert.equal(isTrustedAudioPermission({ ...trustedAudio, isMainFrame: false }), false);
});

test('navigation stays on the Buddy origin', () => {
  assert.equal(isTrustedNavigation(BUDDY_ORIGIN), true);
  assert.equal(isTrustedNavigation(`${BUDDY_ORIGIN}/some/path`), true);
  assert.equal(isTrustedNavigation('https://example.com'), false);
  assert.equal(isTrustedNavigation('about:blank'), false);
});

test('allows clipboard writes only for the Buddy main frame', () => {
  const write = { permission: 'clipboard-sanitized-write', origin: `${BUDDY_ORIGIN}/`, isMainFrame: true };
  assert.equal(isTrustedClipboardWrite(write), true);
  assert.equal(isTrustedClipboardWrite({ ...write, isMainFrame: false }), false);
  assert.equal(isTrustedClipboardWrite({ ...write, origin: 'https://example.com' }), false);
  assert.equal(isTrustedClipboardWrite({ ...write, permission: 'clipboard-read' }), false);
  assert.equal(isTrustedAudioPermission({ ...write, mediaTypes: ['audio'] }), false);
});

test('downloads are accepted only from the Buddy page', () => {
  assert.equal(isTrustedDownload(`${BUDDY_ORIGIN}/`), true);
  assert.equal(isTrustedDownload('https://example.com/'), false);
});

test('download names never overwrite existing files', () => {
  const taken = new Set(['talk.md', 'talk (1).md']);
  assert.equal(uniqueFileName('new.md', (name) => taken.has(name)), 'new.md');
  assert.equal(uniqueFileName('talk.md', (name) => taken.has(name)), 'talk (2).md');
  assert.equal(uniqueFileName('../evil.md', () => false), '.._evil.md');
});
