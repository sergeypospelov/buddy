import { app, BrowserWindow, dialog, ipcMain, session } from 'electron';
import type { MediaAccessPermissionRequest } from 'electron';
import { join } from 'node:path';

import { isExportHistory, writeConversation } from './conversation-export';
import type { ExportResult } from './conversation-export';
import { BUDDY_ORIGIN, isTrustedAudioPermission, isTrustedClipboardWrite, isTrustedNavigation } from './permission-policy';

// Apply the same restrictions to permission checks and requests.
function applyPermissionPolicy(): void {
  const buddySession = session.defaultSession;

  buddySession.setPermissionRequestHandler((_contents, permission, callback, details) => {
    const attempt = { permission, origin: details.requestingUrl, isMainFrame: details.isMainFrame };
    callback(
      isTrustedClipboardWrite(attempt) || isTrustedAudioPermission({
        ...attempt,
        mediaTypes: (details as MediaAccessPermissionRequest).mediaTypes ?? [],
      }),
    );
  });

  buddySession.setPermissionCheckHandler((_contents, permission, requestingOrigin, details) => {
    const attempt = {
      permission,
      origin: details.requestingUrl ?? requestingOrigin,
      isMainFrame: details.isMainFrame,
    };
    return isTrustedClipboardWrite(attempt) || isTrustedAudioPermission({
      ...attempt,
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

function registerConversationExport(): void {
  const saving = new WeakSet<BrowserWindow>();
  ipcMain.handle('buddy:export-conversation', async (event, messages: unknown): Promise<ExportResult> => {
    const frame = event.senderFrame;
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || !frame || frame !== event.sender.mainFrame || frame.origin !== BUDDY_ORIGIN
      || saving.has(win) || !isExportHistory(messages)) return 'failed';

    saving.add(win);
    try {
      const { canceled, filePath } = await dialog.showSaveDialog(win, {
        title: 'Сохранить разговор в Markdown',
        defaultPath: 'buddy-conversation.md',
        filters: [{ name: 'Markdown', extensions: ['md'] }],
        properties: ['showOverwriteConfirmation'],
      });
      if (canceled) return 'cancelled';
      if (!filePath) return 'failed';
      await writeConversation(filePath, messages);
      return 'saved';
    } catch {
      return 'failed';
    } finally {
      saving.delete(win);
    }
  });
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
  applyPermissionPolicy();
  registerConversationExport();
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
