import { app, BrowserWindow, dialog, ipcMain, session } from 'electron';
import type { IpcMainInvokeEvent, MediaAccessPermissionRequest } from 'electron';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { exportChannel, exportFileName, type ExportRequest, type ExportResult } from './conversation-export';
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

async function saveConversation(event: IpcMainInvokeEvent, request: ExportRequest): Promise<ExportResult> {
  if (!isTrustedNavigation(event.senderFrame?.url ?? '') || !request.content.trim()) return { status: 'error' };

  const options = {
    defaultPath: exportFileName(new Date()),
    filters: [{ name: 'Markdown', extensions: ['md'] }],
  };
  const owner = BrowserWindow.fromWebContents(event.sender);
  const { canceled, filePath } = owner
    ? await dialog.showSaveDialog(owner, options)
    : await dialog.showSaveDialog(options);
  if (canceled || !filePath) return { status: 'cancelled' };

  try {
    await writeFile(filePath, request.content, 'utf8');
    return { status: 'saved', path: filePath };
  } catch {
    return { status: 'error' };
  }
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
  ipcMain.handle(exportChannel, saveConversation);
  applyPermissionPolicy();
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
