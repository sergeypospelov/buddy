import { app, BrowserWindow, dialog, session } from 'electron';
import type { MediaAccessPermissionRequest } from 'electron';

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
      // The renderer is a plain web page: no Node.js, no preload bridge.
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

app.whenReady().then(() => {
  const buddyOrigin = resolveBuddyOrigin(process.env.BUDDY_BACKEND_ORIGIN);
  if (!buddyOrigin) {
    dialog.showErrorBox('Buddy configuration error', 'BUDDY_BACKEND_ORIGIN must be an HTTPS origin, or an HTTP loopback origin for local development.');
    app.quit();
    return;
  }
  applyPermissionPolicy(buddyOrigin);
  createWindow(buddyOrigin);

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow(buddyOrigin);
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
