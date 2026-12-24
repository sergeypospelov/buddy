import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('buddyGoogle', (origin: string, challenge: string) =>
  ipcRenderer.invoke('buddy:google', origin, challenge));

contextBridge.exposeInMainWorld('buddyCopy', (text: string) =>
  ipcRenderer.invoke('buddy:copy', text));
