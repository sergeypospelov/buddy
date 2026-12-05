import { contextBridge, ipcRenderer } from 'electron';

import type { ExportRequest, ExportResult } from './conversation-export';

// Sandboxed preload scripts cannot require local modules, so the channel name is repeated here.
const exportChannel = 'buddy:export-conversation';

// The page gets one method; it cannot reach ipcRenderer or the file system directly.
contextBridge.exposeInMainWorld('buddyExport', {
  saveMarkdown: (content: string): Promise<ExportResult> => {
    const request: ExportRequest = { content };
    return ipcRenderer.invoke(exportChannel, request);
  },
});
