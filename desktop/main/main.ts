import { app, BrowserWindow, clipboard, ipcMain, session } from 'electron';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { MediaAccessPermissionRequest } from 'electron';

import { BUDDY_ORIGIN, isTrustedAudioPermission, isTrustedNavigation } from './permission-policy';
import { isCopyAllowed } from './export-policy';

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
      // The renderer is a plain web page: no Node.js, no preload bridge.
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      preload: join(__dirname, 'preload.js'),
    },
  });

  hardenWindow(win);
  win.once('ready-to-show', () => win.show());
  void win.loadURL(`${BUDDY_ORIGIN}/`);
}

app.whenReady().then(() => {
  applyPermissionPolicy();
  ipcMain.handle('buddy:copy', (_event, text: unknown) => {
    if (!isCopyAllowed(text)) return false;
    clipboard.writeText(text);
    return true;
  });
  ipcMain.handle('buddy:export-markdown', async (_event, markdown: unknown) => {
    if (typeof markdown !== 'string' || markdown.length === 0 || markdown.length > 1_048_576) return null;
    const downloads = app.getPath('downloads');
    await mkdir(downloads, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const file = join(downloads, `buddy-conversation-${stamp}.md`);
    await writeFile(file, markdown, { encoding: 'utf8', flag: 'wx' });
    return file;
  });
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
