import { test } from 'node:test';
import assert from 'node:assert/strict';

import { BUDDY_ORIGIN, DEFAULT_BUDDY_ORIGIN, isTrustedAudioPermission, isTrustedNavigation, resolveBuddyOrigin } from './permission-policy';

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

test('resolves HTTPS remote origins and loopback HTTP development origins', () => {
  assert.equal(resolveBuddyOrigin(undefined), DEFAULT_BUDDY_ORIGIN);
  assert.equal(resolveBuddyOrigin('https://buddy.example'), 'https://buddy.example');
  assert.equal(resolveBuddyOrigin('https://buddy.example/'), 'https://buddy.example');
  assert.equal(resolveBuddyOrigin('http://localhost:9000'), 'http://localhost:9000');
  assert.equal(resolveBuddyOrigin('http://127.45.2.9:8080'), 'http://127.45.2.9:8080');
  assert.equal(resolveBuddyOrigin('http://[::1]:8080'), 'http://[::1]:8080');
});

test('rejects remote HTTP, malformed origins, credentials, and origin paths', () => {
  for (const value of [
    '', 'https://', 'not an origin', 'ftp://buddy.example', 'http://buddy.example',
    'https://user:password@buddy.example', 'https://buddy.example/path',
    'https://buddy.example?x=1', 'https://buddy.example#fragment',
  ]) {
    assert.equal(resolveBuddyOrigin(value), null, value);
  }
});

test('configured HTTPS origin is the only trusted remote navigation and microphone origin', () => {
  const remoteOrigin = 'https://buddy.example';
  assert.equal(isTrustedNavigation(`${remoteOrigin}/`, remoteOrigin), true);
  assert.equal(isTrustedNavigation('https://unrelated.example', remoteOrigin), false);
  assert.equal(isTrustedNavigation('http://buddy.example', remoteOrigin), false);
  assert.equal(isTrustedAudioPermission({ ...trustedAudio, origin: `${remoteOrigin}/` }, remoteOrigin), true);
  assert.equal(isTrustedAudioPermission({ ...trustedAudio, origin: 'https://unrelated.example/' }, remoteOrigin), false);
});
