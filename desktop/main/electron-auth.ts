import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

export type ElectronCallback = {
  code: string;
  state: string;
  verifier: string;
  redirectUri: string;
};

export function electronCallbackRequestBody(callback: ElectronCallback): string {
  return JSON.stringify({
    code: callback.code,
    state: callback.state,
    verifier: callback.verifier,
    redirect_uri: callback.redirectUri,
  });
}

export type ElectronAuthOptions = {
  backendOrigin: string;
  openExternal: (url: string) => Promise<void>;
  complete: (callback: ElectronCallback) => Promise<string[]>;
  installCookies: (cookies: string[]) => Promise<void>;
  timeoutMs?: number;
};

function randomVerifier(): string {
  return randomBytes(32).toString('base64url');
}

function pkceChallenge(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}

function equal(left: string, right: string): boolean {
  const leftBytes = Buffer.from(left);
  const rightBytes = Buffer.from(right);
  return leftBytes.length === rightBytes.length && timingSafeEqual(leftBytes, rightBytes);
}

function callbackPage(res: ServerResponse, status: number, message: string): void {
  res.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(message);
}

function listen(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      const address = server.address();
      if (!address || typeof address === 'string') {
        reject(new Error('Buddy sign-in callback failed.'));
        return;
      }
      resolve(address.port);
    });
  });
}

function close(server: Server): Promise<void> {
  if (!server.listening) return Promise.resolve();
  return new Promise((resolve) => server.close(() => resolve()));
}

function isCallbackPath(req: IncomingMessage): boolean {
  try {
    return new URL(req.url ?? '/', 'http://127.0.0.1').pathname === '/callback';
  } catch {
    return false;
  }
}

export async function signInWithSystemBrowser(options: ElectronAuthOptions): Promise<void> {
  const state = randomVerifier();
  const verifier = randomVerifier();
  const server = createServer();
  const port = await listen(server);
  const redirectUri = `http://127.0.0.1:${port}/callback`;
  const startUrl = new URL('/v1/auth/electron/start', options.backendOrigin);
  startUrl.searchParams.set('redirect_uri', redirectUri);
  startUrl.searchParams.set('state', state);
  startUrl.searchParams.set('code_challenge', pkceChallenge(verifier));

  let resolveResult: (() => void) | undefined;
  let rejectResult: ((error: Error) => void) | undefined;
  let callbackStarted = false;
  let finished = false;
  const completed = new Promise<void>((resolve, reject) => {
    resolveResult = resolve;
    rejectResult = reject;
  });
  let timeout: ReturnType<typeof setTimeout> | undefined;

  const fail = (message: string) => {
    if (finished) return;
    finished = true;
    rejectResult?.(new Error(message));
  };

  server.on('request', (req, res) => {
    if (req.method !== 'GET' || !isCallbackPath(req)) {
      callbackPage(res, 404, 'Buddy sign-in callback not found.');
      return;
    }
    const callback = new URL(req.url ?? '/', redirectUri);
    const returnedState = callback.searchParams.get('state') ?? '';
    if (!equal(returnedState, state)) {
      callbackPage(res, 400, 'Sign-in state did not match. Return to Buddy and try again.');
      return;
    }
    if (callbackStarted || finished) {
      callbackPage(res, 409, 'This Buddy sign-in has already been completed.');
      return;
    }
    if (callback.searchParams.get('error')) {
      callbackPage(res, 400, 'Sign-in was cancelled. Return to Buddy and try again.');
      fail('Buddy sign-in was cancelled.');
      return;
    }
    const code = callback.searchParams.get('code') ?? '';
    if (!code) {
      callbackPage(res, 400, 'The sign-in response did not contain a code. Return to Buddy and try again.');
      fail('Buddy sign-in response was incomplete.');
      return;
    }
    callbackStarted = true;
    void options.complete({ code, state, verifier, redirectUri }).then(async (cookies) => {
      if (finished) return;
      await options.installCookies(cookies);
      if (finished) return;
      finished = true;
      callbackPage(res, 200, 'Sign-in complete. You can return to Buddy.');
      resolveResult?.();
    }).catch(() => {
      if (finished) return;
      finished = true;
      callbackPage(res, 400, 'Buddy could not complete sign-in. Return to the app and retry.');
      rejectResult?.(new Error('Buddy could not complete sign-in.'));
    });
  });

  try {
    await options.openExternal(startUrl.toString());
    timeout = setTimeout(() => fail('Buddy sign-in timed out. Return to the app and retry.'), options.timeoutMs ?? 5 * 60_000);
    await completed;
  } catch {
    throw new Error('Buddy sign-in failed or was cancelled. Retry sign-in.');
  } finally {
    if (timeout) clearTimeout(timeout);
    await close(server);
  }
}
