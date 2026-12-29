import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';

const api = {
  send(channel: string, ...args: unknown[]): void {
    ipcRenderer.send(channel, ...args);
  },
  /** Returns a function that removes the listener. */
  on(channel: string, listener: (...args: unknown[]) => void): () => void {
    const wrapped = (_event: IpcRendererEvent, ...args: unknown[]) => listener(...args);
    ipcRenderer.on(channel, wrapped);
    return () => {
      ipcRenderer.removeListener(channel, wrapped);
    };
  },
};

export type WingmanApi = typeof api;

declare global {
  interface Window {
    wingman: WingmanApi;
  }
}

contextBridge.exposeInMainWorld('wingman', api);
