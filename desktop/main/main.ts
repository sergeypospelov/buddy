import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { app, BrowserWindow, session } from 'electron';
import type { MediaAccessPermissionRequest } from 'electron';

import { BUDDY_ORIGIN, isTrustedAudioPermission, isTrustedClipboardWrite, isTrustedDownload, isTrustedNavigation, uniqueFileName } from './permission-policy';

// Microphone access is granted only when both Electron permission paths agree:
// the synchronous check and the asynchronous request.
function applyPermissionPolicy(): void {
  const buddySession = session.defaultSession;

  buddySession.setPermissionRequestHandler((_contents, permission, callback, details) => {
    if (permission === 'clipboard-sanitized-write') {
      callback(isTrustedClipboardWrite({ permission, origin: details.requestingUrl, isMainFrame: details.isMainFrame }));
      return;
    }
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
    if (permission === 'clipboard-sanitized-write') {
      return isTrustedClipboardWrite({ permission, origin: details.requestingUrl ?? requestingOrigin, isMainFrame: details.isMainFrame });
    }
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

// «Скачать .md» saves straight into the Downloads folder, like a browser does
// by default, without a dialog and without overwriting existing files.
function saveDownloads(): void {
  session.defaultSession.on('will-download', (event, item, contents) => {
    if (!contents || !isTrustedDownload(contents.getURL())) {
      event.preventDefault();
      return;
    }
    const dir = app.getPath('downloads');
    mkdirSync(dir, { recursive: true });
    item.setSavePath(join(dir, uniqueFileName(item.getFilename(), (name) => existsSync(join(dir, name)))));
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
  void win.loadURL(`${BUDDY_ORIGIN}/`);
}

app.whenReady().then(() => {
  applyPermissionPolicy();
  saveDownloads();
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
