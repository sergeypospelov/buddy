import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('buddyAuth', Object.freeze({
  signIn: (): Promise<void> => ipcRenderer.invoke('buddy:sign-in') as Promise<void>,
}));
