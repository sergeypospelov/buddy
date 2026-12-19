import { contextBridge, ipcRenderer } from 'electron';
import type { ExportMessage, ExportResult } from './conversation-export';

contextBridge.exposeInMainWorld('buddyExport', {
  saveConversation: (messages: ExportMessage[]): Promise<ExportResult> =>
    ipcRenderer.invoke('buddy:export-conversation', messages),
});
