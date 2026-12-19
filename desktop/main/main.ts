import { app, BrowserWindow, dialog, ipcMain, session, shell } from 'electron';
import type { MediaAccessPermissionRequest } from 'electron';
import { join } from 'node:path';

import { electronCallbackRequestBody, signInWithSystemBrowser } from './electron-auth';
import { isTrustedAudioPermission, isTrustedNavigation, resolveBuddyOrigin } from './permission-policy';

// Microphone access is granted only when both Electron permission paths agree:
// the synchronous check and the asynchronous request.
function applyPermissionPolicy(buddyOrigin: string): void {
  const buddySession = session.defaultSession;

  buddySession.setPermissionRequestHandler((_contents, permission, callback, details) => {
    const mediaTypes = (details as MediaAccessPermissionRequest).mediaTypes ?? [];
    callback(
      isTrustedAudioPermission({
        permission,
        origin: details.requestingUrl,
        isMainFrame: details.isMainFrame,
        mediaTypes,
      }, buddyOrigin),
    );
  });

  buddySession.setPermissionCheckHandler((_contents, permission, requestingOrigin, details) => {
    return isTrustedAudioPermission({
      permission,
      origin: details.requestingUrl ?? requestingOrigin,
      isMainFrame: details.isMainFrame,
      // A missing media type means the frame did not disclose video; an explicit
      // `video` or `unknown` type is denied by the policy.
      mediaTypes: [details.mediaType ?? 'audio'],
    }, buddyOrigin);
  });
}

function hardenWindow(win: BrowserWindow, buddyOrigin: string): void {
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

  const blockUntrustedNavigation = (event: Electron.Event, url: string) => {
    if (!isTrustedNavigation(url, buddyOrigin)) event.preventDefault();
  };
  win.webContents.on('will-navigate', blockUntrustedNavigation);
  win.webContents.on('will-redirect', blockUntrustedNavigation);
}

function createWindow(buddyOrigin: string): void {
  const win = new BrowserWindow({
    width: 960,
    height: 720,
    minWidth: 480,
    minHeight: 420,
    title: 'Buddy',
    backgroundColor: '#f6f4ef',
    show: false,
    webPreferences: {
      preload: join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  });

  hardenWindow(win, buddyOrigin);
  win.once('ready-to-show', () => win.show());
  void win.loadURL(`${buddyOrigin}/`);
}

function parseSetCookie(rawCookie: string): Electron.Cookie {
  const [pair, ...attributes] = rawCookie.split(';').map((part) => part.trim());
  const separator = pair.indexOf('=');
  if (separator <= 0) throw new Error('invalid Buddy session cookie');
  const values = new Map<string, string>();
  for (const attribute of attributes) {
    const equals = attribute.indexOf('=');
    values.set((equals < 0 ? attribute : attribute.slice(0, equals)).toLowerCase(), equals < 0 ? '' : attribute.slice(equals + 1));
  }
  return {
    name: pair.slice(0, separator),
    value: pair.slice(separator + 1),
    path: values.get('path') ?? '/',
    httpOnly: values.has('httponly'),
    secure: values.has('secure'),
    sameSite: values.has('strict') ? 'strict' : values.has('samesite') && values.get('samesite')?.toLowerCase() === 'strict' ? 'strict' : 'lax',
  };
}

async function completeElectronSignIn(buddyOrigin: string): Promise<void> {
  await signInWithSystemBrowser({
    backendOrigin: buddyOrigin,
    openExternal: (url) => shell.openExternal(url),
    complete: async (callback) => {
      const response = await fetch(`${buddyOrigin}/v1/auth/electron/callback`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: electronCallbackRequestBody(callback),
        redirect: 'manual',
      });
      if (response.status !== 204) throw new Error('Buddy sign-in failed.');
      return response.headers.getSetCookie();
    },
    installCookies: async (rawCookies) => {
      const expected = new Set(['buddy_session', 'buddy_csrf']);
      const cookies = rawCookies.map(parseSetCookie);
      if (cookies.length !== expected.size || cookies.some((cookie) => !expected.delete(cookie.name))) {
        throw new Error('Buddy session response was incomplete.');
      }
      await Promise.all(cookies.map((cookie) => session.defaultSession.cookies.set({ url: buddyOrigin, ...cookie })));
    },
  });
}

app.whenReady().then(() => {
  const buddyOrigin = resolveBuddyOrigin(process.env.BUDDY_BACKEND_ORIGIN);
  if (!buddyOrigin) {
    dialog.showErrorBox('Buddy configuration error', 'BUDDY_BACKEND_ORIGIN must be an HTTPS origin, or an HTTP loopback origin for local development.');
    app.quit();
    return;
  }
  ipcMain.handle('buddy:sign-in', async () => {
    try {
      await completeElectronSignIn(buddyOrigin);
    } catch {
      throw new Error('Buddy sign-in failed or was cancelled. Retry sign-in.');
    }
  });
  applyPermissionPolicy(buddyOrigin);
  createWindow(buddyOrigin);

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow(buddyOrigin);
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
