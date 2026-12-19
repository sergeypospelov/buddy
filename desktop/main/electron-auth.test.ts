import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { get as httpGet } from 'node:http';
import { test } from 'node:test';

import { electronCallbackRequestBody, signInWithSystemBrowser, type ElectronCallback } from './electron-auth';

function getCallback(url: URL, state: string, extra: Record<string, string> = {}): Promise<{ status: number; body: string }> {
  const callback = new URL(url);
  callback.searchParams.set('state', state);
  for (const [key, value] of Object.entries(extra)) callback.searchParams.set(key, value);
  return new Promise((resolve, reject) => {
    httpGet(callback, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk: string) => { body += chunk; });
      response.on('end', () => resolve({ status: response.statusCode ?? 0, body }));
    }).on('error', reject);
  });
}

function signInHarness(timeoutMs = 2_000) {
  let resolveOpened!: (url: string) => void;
  const opened = new Promise<string>((resolve) => { resolveOpened = resolve; });
  let received: ElectronCallback | undefined;
  let installedCookies: string[] = [];
  const flow = signInWithSystemBrowser({
    backendOrigin: 'https://buddy.example',
    openExternal: async (url) => resolveOpened(url),
    complete: async (callback) => {
      received = callback;
      return ['buddy_session=opaque-buddy-session; Path=/; HttpOnly; Secure; SameSite=Lax'];
    },
    installCookies: async (cookies) => { installedCookies = cookies; },
    timeoutMs,
  });
  void flow.catch(() => undefined);
  return { flow, opened, get received() { return received; }, get installedCookies() { return installedCookies; } };
}

test('opens the backend OIDC route externally and completes only with a matching loopback state', async () => {
  const harness = signInHarness();
  const startUrl = new URL(await harness.opened);
  assert.equal(startUrl.origin, 'https://buddy.example');
  assert.equal(startUrl.pathname, '/v1/auth/electron/start');
  const redirectUri = startUrl.searchParams.get('redirect_uri');
  const state = startUrl.searchParams.get('state');
  const challenge = startUrl.searchParams.get('code_challenge');
  assert.ok(redirectUri && state && challenge);
  const redirect = new URL(redirectUri);
  assert.equal(redirect.protocol, 'http:');
  assert.equal(redirect.hostname, '127.0.0.1');
  assert.equal(redirect.pathname, '/callback');
  assert.equal(state.length, 43);
  assert.equal(challenge.length, 43);

  const mismatch = await getCallback(redirect, `${state.slice(0, -1)}A`, { code: 'attacker-code' });
  assert.equal(mismatch.status, 400);
  assert.match(mismatch.body, /state did not match/i);

  const result = await getCallback(redirect, state, { code: 'provider-authorization-code' });
  assert.equal(result.status, 200);
  assert.match(result.body, /return to buddy/i);
  await harness.flow;

  assert.deepEqual(Object.keys(harness.received ?? {}).sort(), ['code', 'redirectUri', 'state', 'verifier']);
  assert.equal(harness.received?.code, 'provider-authorization-code');
  assert.equal(harness.received?.state, state);
  assert.equal(harness.received?.redirectUri, redirectUri);
  assert.equal(createHash('sha256').update(harness.received?.verifier ?? '').digest('base64url'), challenge);
  assert.equal(harness.installedCookies.length, 1);
  assert.match(harness.installedCookies[0], /opaque-buddy-session/);
});

test('a provider cancellation does not install a Buddy session', async () => {
  const harness = signInHarness();
  const startUrl = new URL(await harness.opened);
  const redirect = new URL(startUrl.searchParams.get('redirect_uri')!);
  const state = startUrl.searchParams.get('state')!;
  const response = await getCallback(redirect, state, { error: 'access_denied' });
  assert.equal(response.status, 400);
  await assert.rejects(harness.flow, /failed or was cancelled/i);
  assert.equal(harness.received, undefined);
  assert.deepEqual(harness.installedCookies, []);
});

test('a browser sign-in that never returns times out and leaves no session', async () => {
  const harness = signInHarness(25);
  await harness.opened;
  await assert.rejects(harness.flow, /failed or was cancelled/i);
  assert.equal(harness.received, undefined);
  assert.deepEqual(harness.installedCookies, []);
});

test('serializes the loopback callback with the backend wire field names only', () => {
  const body = JSON.parse(electronCallbackRequestBody({ code: 'fake-code', state: 'fake-state', verifier: 'fake-verifier', redirectUri: 'http://127.0.0.1:1234/callback' }));
  assert.deepEqual(Object.keys(body).sort(), ['code', 'redirect_uri', 'state', 'verifier']);
  assert.equal(body.redirect_uri, 'http://127.0.0.1:1234/callback');
});
