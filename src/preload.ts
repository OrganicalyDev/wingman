import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';

/** Every IPC channel the renderer may use. Add new names here. */
const CHANNELS = ['audio-chunk', 'capture-start', 'capture-stop'] as const;

export type Channel = (typeof CHANNELS)[number];
export type AudioChannel = 'them' | 'you';

function assertAllowed(channel: string): void {
  if (!(CHANNELS as readonly string[]).includes(channel)) {
    throw new Error(`IPC channel not allowed: ${channel}`);
  }
}

const api = {
  send(channel: Channel, ...args: unknown[]): void {
    assertAllowed(channel);
    ipcRenderer.send(channel, ...args);
  },
  /** Returns a function that removes the listener. */
  on(channel: Channel, listener: (...args: unknown[]) => void): () => void {
    assertAllowed(channel);
    const wrapped = (_event: IpcRendererEvent, ...args: unknown[]) => listener(...args);
    ipcRenderer.on(channel, wrapped);
    return () => {
      ipcRenderer.removeListener(channel, wrapped);
    };
  },
  /** `pcm` is 16 kHz mono PCM16. */
  sendAudio(channel: AudioChannel, pcm: ArrayBuffer): void {
    api.send('audio-chunk', { channel, pcm });
  },
};

export type WingmanApi = typeof api;

declare global {
  interface Window {
    wingman: WingmanApi;
  }
}

contextBridge.exposeInMainWorld('wingman', api);
