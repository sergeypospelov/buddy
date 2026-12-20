import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  BUDDY_ORIGIN,
  configureBuddyOrigin,
  isTrustedAudioPermission,
  isTrustedClipboardWrite,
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
  for (const permission of ['geolocation', 'notifications', 'display-capture', 'openExternal', 'clipboard-read']) {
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

test('allows clipboard writes only from the main frame of the Buddy origin', () => {
  const trusted = { ...trustedAudio, permission: 'clipboard-sanitized-write', mediaTypes: [] };
  assert.equal(isTrustedClipboardWrite(trusted), true);
  assert.equal(isTrustedClipboardWrite({ ...trusted, origin: 'https://example.com' }), false);
  assert.equal(isTrustedClipboardWrite({ ...trusted, isMainFrame: false }), false);
  assert.equal(isTrustedClipboardWrite({ ...trusted, permission: 'clipboard-read' }), false);
  assert.equal(isTrustedClipboardWrite({ ...trusted, permission: 'media' }), false);
});

test('allows Google sign-in navigation but not other external pages', () => {
  assert.equal(isTrustedNavigation('https://accounts.google.com/o/oauth2/v2/auth'), true);
  assert.equal(isTrustedNavigation('https://example.com/'), false);
});

test('follows a configured HTTPS deployment origin', () => {
  configureBuddyOrigin('https://buddy.example.com/app');
  const attempt = { ...trustedAudio, origin: 'https://buddy.example.com/' };
  assert.equal(isTrustedAudioPermission(attempt), true);
  assert.equal(isTrustedClipboardWrite({ ...attempt, permission: 'clipboard-sanitized-write' }), true);
  assert.equal(isTrustedNavigation('https://buddy.example.com/'), true);
  assert.equal(isTrustedAudioPermission(trustedAudio), false);
  configureBuddyOrigin(BUDDY_ORIGIN);
});

test('navigation stays on the Buddy origin', () => {
  assert.equal(isTrustedNavigation(BUDDY_ORIGIN), true);
  assert.equal(isTrustedNavigation(`${BUDDY_ORIGIN}/some/path`), true);
  assert.equal(isTrustedNavigation('https://example.com'), false);
  assert.equal(isTrustedNavigation('about:blank'), false);
});
