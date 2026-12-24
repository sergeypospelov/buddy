import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { shell } from 'electron';

// Only the one-time authorization code crosses the loopback connection.
// The verifier remains in the initiating renderer.
export function beginGoogle(origin: string, challenge: string): Promise<string> {
  if (typeof origin !== 'string' || !/^https:\/\/[a-z0-9]{20}\.supabase\.co$/.test(origin) ||
      typeof challenge !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) {
    throw Error('Invalid Google sign-in request');
  }
  const host = '127.0.0.1:49189';
  const path = '/callback/' + randomUUID();
  const params = new URLSearchParams({
    provider: 'google', redirect_to: 'http://' + host + path,
    code_challenge: challenge, code_challenge_method: 's256'
  });
  return new Promise((resolve,reject) => {
    const server = createServer((req,res) => {
      const url = new URL('http://' + host + (req.url || '/'));
      if (req.method !== 'GET' || req.headers.host !== host || url.pathname !== path) {
        res.writeHead(404).end();
        return;
      }
      const code = url.searchParams.get('code');
      res.writeHead(200, {'Content-Type':'text/plain; charset=utf-8','Cache-Control':'no-store'});
      res.end(code ? 'Вернитесь в Buddy для завершения входа.' : 'Вход отменён. Вернитесь в Buddy.');
      cleanup();
      if (code) resolve(code);
      else reject(Error('Google sign-in cancelled'));
    });
    function cleanup() {
      clearTimeout(timer);
      server.close();
    }
    function fail() {
      cleanup();
      reject(Error('Google sign-in unavailable'));
    }
    const timer = setTimeout(fail, 300000);
    server.once('error',fail);
    server.listen(49189,'127.0.0.1',() => {
      void shell.openExternal(origin+'/auth/v1/authorize?'+params).catch(fail);
    });
  });
}
