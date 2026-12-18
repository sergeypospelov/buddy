import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('buddyClipboard', {
  writeText: (text: string) => ipcRenderer.invoke('buddy:clipboard-write', text),
  readText: () => ipcRenderer.invoke('buddy:clipboard-read') as Promise<string>,
});
