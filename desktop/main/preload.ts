import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('buddyDesktop', {
  copy: (text: string) => ipcRenderer.invoke('buddy:copy', text),
  exportMarkdown: (markdown: string) => ipcRenderer.invoke('buddy:export-markdown', markdown),
});
