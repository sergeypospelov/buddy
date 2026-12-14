import { test } from 'node:test';
import assert from 'node:assert/strict';

import { BUDDY_ORIGIN, isTrustedAudioPermission, isTrustedClipboardPermission, isTrustedNavigation } from './permission-policy';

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

test('allows clipboard writes for the main frame of the Buddy origin', () => {
  for (const permission of ['clipboard-sanitized-write', 'clipboard-write']) {
    assert.equal(isTrustedClipboardPermission({ ...trustedAudio, permission, mediaTypes: [] }), true, permission);
  }
});

test('denies clipboard reads, sub frames and other origins', () => {
  assert.equal(isTrustedClipboardPermission({ ...trustedAudio, permission: 'clipboard-read', mediaTypes: [] }), false);
  assert.equal(isTrustedClipboardPermission({ ...trustedAudio, permission: 'clipboard-sanitized-write', isMainFrame: false }), false);
  assert.equal(isTrustedClipboardPermission({ ...trustedAudio, permission: 'clipboard-sanitized-write', origin: 'https://example.com' }), false);
});
