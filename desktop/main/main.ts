import { app, BrowserWindow, session } from 'electron';
import type { MediaAccessPermissionRequest } from 'electron';

import {
  BUDDY_ORIGIN,
  configureBuddyOrigin,
  isTrustedAudioPermission,
  isTrustedClipboardWrite,
  isTrustedNavigation,
} from './permission-policy';

const appURL = (process.env.BUDDY_APP_URL || BUDDY_ORIGIN).replace(/\/+$/, '');
configureBuddyOrigin(appURL);

// Microphone access is granted only when both Electron permission paths agree:
// the synchronous check and the asynchronous request.
function applyPermissionPolicy(): void {
  const buddySession = session.defaultSession;

  buddySession.setPermissionRequestHandler((_contents, permission, callback, details) => {
    const mediaTypes = (details as MediaAccessPermissionRequest).mediaTypes ?? [];
    const attempt = {
      permission,
      origin: details.requestingUrl,
      isMainFrame: details.isMainFrame,
      mediaTypes,
    };
    callback(isTrustedAudioPermission(attempt) || isTrustedClipboardWrite(attempt));
  });

  buddySession.setPermissionCheckHandler((_contents, permission, requestingOrigin, details) => {
    return isTrustedAudioPermission({
      permission,
      origin: details.requestingUrl ?? requestingOrigin,
      isMainFrame: details.isMainFrame,
      // A missing media type means the frame did not disclose video; an explicit
      // `video` or `unknown` type is denied by the policy.
      mediaTypes: [details.mediaType ?? 'audio'],
    }) || isTrustedClipboardWrite({
      permission,
      origin: details.requestingUrl ?? requestingOrigin,
      isMainFrame: details.isMainFrame,
      mediaTypes: [],
    });
  });
}

function hardenWindow(win: BrowserWindow): void {
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

  const blockUntrustedNavigation = (event: Electron.Event, url: string) => {
    if (!isTrustedNavigation(url)) event.preventDefault();
  };
  win.webContents.on('will-navigate', blockUntrustedNavigation);
  win.webContents.on('will-redirect', blockUntrustedNavigation);
}

function createWindow(): void {
  const win = new BrowserWindow({
    width: 960,
    height: 720,
    minWidth: 480,
    minHeight: 420,
    title: 'Buddy',
    backgroundColor: '#f6f4ef',
    show: false,
    webPreferences: {
      // The renderer is a plain web page: no Node.js, no preload bridge.
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  });

  hardenWindow(win);
  win.once('ready-to-show', () => win.show());
  // A published deployment sets BUDDY_APP_URL to its HTTPS address. The
  // renderer then talks to that server; no provider key is present in Electron.
  void win.loadURL(`${appURL}/`);
}

app.whenReady().then(() => {
  applyPermissionPolicy();
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
