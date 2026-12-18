import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  BUDDY_ORIGIN,
  isTrustedAudioPermission,
  isTrustedClipboardWritePermission,
  isTrustedNavigation,
} from './permission-policy';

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

const trustedClipboardWrite = {
  permission: 'clipboard-sanitized-write',
  origin: `${BUDDY_ORIGIN}/`,
  isMainFrame: true,
};

// Electron 38 delivers `clipboard-sanitized-write` to the permission check handler
// (e.g. for `navigator.permissions.query({ name: 'clipboard-write' })`) with the
// requesting URL and main-frame flag; the permission request handler receives the
// same fields, so both paths share this one policy.
test('allows clipboard write for the main frame of the Buddy origin via both handler shapes', () => {
  assert.equal(isTrustedClipboardWritePermission(trustedClipboardWrite), true);
  assert.equal(
    isTrustedClipboardWritePermission({ permission: 'clipboard-sanitized-write', origin: BUDDY_ORIGIN, isMainFrame: true }),
    true,
  );
});

test('denies clipboard write outside the Buddy origin or main frame', () => {
  for (const origin of ['http://localhost:8080', 'http://127.0.0.1:8081', 'https://example.com', '', 'not a url']) {
    assert.equal(isTrustedClipboardWritePermission({ ...trustedClipboardWrite, origin }), false, origin);
  }
  assert.equal(isTrustedClipboardWritePermission({ ...trustedClipboardWrite, isMainFrame: false }), false);
});

test('denies clipboard reads and other permissions', () => {
  for (const permission of ['clipboard-read', 'media', 'geolocation', 'notifications', 'openExternal', 'unknown']) {
    assert.equal(isTrustedClipboardWritePermission({ ...trustedClipboardWrite, permission }), false, permission);
  }
});

test('navigation stays on the Buddy origin', () => {
  assert.equal(isTrustedNavigation(BUDDY_ORIGIN), true);
  assert.equal(isTrustedNavigation(`${BUDDY_ORIGIN}/some/path`), true);
  assert.equal(isTrustedNavigation('https://example.com'), false);
  assert.equal(isTrustedNavigation('about:blank'), false);
});
