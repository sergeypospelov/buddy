# Account authentication

## Google OAuth clients

Register two OAuth clients in the Google project used by Buddy:

1. A **Web application** client for browser sign-in. Set its authorized redirect URI to the exact public task 18 origin followed by `/v1/auth/callback`, for example `https://buddy.example/v1/auth/callback`. Do not add a trailing slash or query string.
2. A **Desktop app** client for Electron's public-client flow. Buddy opens the system browser and uses Authorization Code with PKCE S256 and a random `127.0.0.1` callback port. Keep only the desktop client ID in runtime configuration; do not package a client secret.

Use the Google issuer `https://accounts.google.com`. The account key is the verified `(iss, sub)` pair. Email and display name are mutable profile fields.

## Backend runtime configuration

Set these variables on the Go backend. They are read at runtime and must not be Docker build arguments or browser/Electron variables:

| Variable | Value |
| --- | --- |
| `BUDDY_ENV` | `production` on the deployed service |
| `BUDDY_PUBLIC_ORIGIN` | Exact task 18 HTTPS origin, such as `https://buddy.example` |
| `OIDC_ISSUER` | `https://accounts.google.com` |
| `OIDC_WEB_CLIENT_ID` | Web application client ID |
| `OIDC_WEB_CLIENT_SECRET` | Web application client secret; backend runtime secret only |
| `OIDC_ELECTRON_CLIENT_ID` | Desktop app's public client ID |
| `OIDC_WEB_REDIRECT_URI` | Exact origin plus `/v1/auth/callback` |
| `DATABASE_URL` | PostgreSQL connection URL for Buddy accounts and sessions |

Authentication configuration is all-or-nothing. Production refuses to start when it is incomplete. In local development, leaving all authentication variables unset keeps account routes disabled and guest routes available. The backend applies the account migration on startup.

The browser session is an opaque Buddy cookie (`Secure`, `HttpOnly`, `SameSite=Lax`); the Electron main process installs the same Buddy session cookie after the backend verifies the provider response. Provider tokens are exchanged and checked on the server and are not returned to the renderer or stored by the clients. The readable CSRF cookie is not an authentication token.

Electron's public backend address is set separately at launch:

```sh
BUDDY_BACKEND_ORIGIN=https://buddy.example npm start --prefix desktop
```

Only the origin is accepted. Remote HTTP is rejected; HTTP is allowed for loopback development. Do not set `OIDC_WEB_CLIENT_SECRET`, provider tokens, or database credentials in the Electron environment.

## Local checks without credentials

These commands use fake OIDC providers and do not require Google credentials, PostgreSQL, Groq, or ElevenLabs:

```sh
(cd server && go test ./...)
npm run test:policy --prefix desktop
npm run build --prefix desktop
npm test --prefix e2e -- --grep 'WEB-|ACCT-'
```

The PostgreSQL repository integration test runs only when `DATABASE_URL` points to a disposable test database; without it, that integration test reports a skip. The other Go auth tests use in-memory storage and a local TLS fake OIDC provider. Browser E2E starts a local HTTPS proxy, fake Go OIDC provider, in-memory account storage, fake AI, and Chromium's fake microphone. These checks do not verify a live Google sign-in or a deployed task 18 service.
