import { join } from 'node:path';
import { beginGoogle } from './google';
import { app, BrowserWindow, session, ipcMain, clipboard } from 'electron';
import type { MediaAccessPermissionRequest } from 'electron';

import { BUDDY_ORIGIN, isTrustedAudioPermission, isTrustedNavigation } from './permission-policy';

// Microphone access is granted only when both Electron permission paths agree:
// the synchronous check and the asynchronous request.
function applyPermissionPolicy(): void {
  const buddySession = session.defaultSession;

  buddySession.setPermissionRequestHandler((_contents, permission, callback, details) => {
    const mediaTypes = (details as MediaAccessPermissionRequest).mediaTypes ?? [];
    callback(
      isTrustedAudioPermission({
        permission,
        origin: details.requestingUrl,
        isMainFrame: details.isMainFrame,
        mediaTypes,
      }),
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
      preload: join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  });

  hardenWindow(win);
  win.once('ready-to-show', () => win.show());
  void win.loadURL(`${BUDDY_ORIGIN}/`);
}

app.whenReady().then(() => {
  ipcMain.handle('buddy:google', (event, origin: string, challenge: string) => {
    const frame = event.senderFrame;
    if (!frame || frame !== event.sender.mainFrame || !isTrustedNavigation(frame.url)) throw Error('Invalid origin');
    return beginGoogle(origin,challenge);
  });
  ipcMain.handle('buddy:copy', (event, text: unknown) => {
    const frame = event.senderFrame;
    if (!frame || frame !== event.sender.mainFrame || !isTrustedNavigation(frame.url)
      || typeof text !== 'string' || text.length > 262144) throw Error('Invalid copy request');
    clipboard.writeText(text);
  });
  applyPermissionPolicy();
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
