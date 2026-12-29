import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';

/** Every IPC channel the renderer may use. Add new names here. */
const CHANNELS = [
  // audio
  'audio-chunk',
  'capture-start',
  'capture-stop',
  'capture-error',
  // main -> renderer
  'state',
  'settings',
  'caption',
  'answer-start',
  'answer-delta',
  'answer-done',
  'cost',
  'banner',
  'focus-ask',
  // renderer -> main
  'ui-ready',
  'set-height',
  'meeting-toggle',
  'mute-toggle',
  'ask',
  'open-notes',
  'hide',
  'quit',
  'save-keys',
  'set-web-search',
] as const;

export type Channel = (typeof CHANNELS)[number];
export type AudioChannel = 'them' | 'you';

export interface StateEvent {
  recording: boolean;
  muted: boolean;
  elapsedSec: number;
  /** False without an OpenAI key. */
  captions: boolean;
}
export interface SettingsEvent {
  /** Masked, e.g. `sk-…1234`; '' when no key is set. Full keys never reach the renderer. */
  anthropic: string;
  openai: string;
  /** Keys that come from the environment or .env, which win over saved ones. */
  fromEnv: { anthropic: boolean; openai: boolean };
  webSearch: boolean;
}
export interface CaptionEvent {
  ch: AudioChannel;
  text: string;
  /** Position in the transcript: a repeated id replaces that line. */
  id: number;
  final: boolean;
}
export interface BannerEvent {
  text: string;
  kind: 'info' | 'warn' | 'error';
}
export interface MainEvents {
  'capture-start': undefined;
  'capture-stop': undefined;
  state: StateEvent;
  settings: SettingsEvent;
  caption: CaptionEvent;
  'answer-start': { mode: 'transcript' | 'typed'; question: string };
  'answer-delta': { delta: string };
  'answer-done': undefined;
  cost: { usd: number };
  banner: BannerEvent;
  'focus-ask': undefined;
}
export type Emit = <K extends keyof MainEvents>(
  channel: K,
  ...payload: MainEvents[K] extends undefined ? [] : [MainEvents[K]]
) => void;

/** For save-keys: text replaces a key, null removes it, '' leaves it alone. */
export interface KeysUpdate {
  anthropic: string | null;
  openai: string | null;
}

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
