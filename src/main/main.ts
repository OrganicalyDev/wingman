import { config as loadEnv } from 'dotenv';
import { app, BrowserWindow, desktopCapturer, ipcMain, screen, session } from 'electron';
import path from 'node:path';
import type { AudioChannel } from '../preload';
import { loadConfig } from './config';
import { createWavDump } from './debug-wav';
import { createStt, wireStt } from './stt/provider';
import { TranscriptStore } from './transcript';

const WIDTH = 720;
const HEIGHT = 56;
const TOP_MARGIN = 12;

export function createOverlay(): BrowserWindow {
  const { workArea } = screen.getPrimaryDisplay();
  const win = new BrowserWindow({
    width: WIDTH,
    height: HEIGHT,
    x: Math.round(workArea.x + (workArea.width - WIDTH) / 2),
    y: workArea.y + TOP_MARGIN,
    show: false,
    frame: false,
    transparent: true,
    resizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    webPreferences: {
      preload: path.join(__dirname, '../preload.js'),
      contextIsolation: true,
    },
  });
  // Must come before the window is ever shown, so no frame can be captured.
  win.setContentProtection(true);
  win.setAlwaysOnTop(true, 'screen-saver');
  win.once('ready-to-show', () => {
    win.show();
    console.log('overlay shown', JSON.stringify({ visible: win.isVisible(), bounds: win.getBounds() }));
  });
  void win.loadFile(path.join(__dirname, '../renderer/index.html'));
  return win;
}

type AudioChunkListener = (channel: AudioChannel, pcm: ArrayBuffer) => void;

const audioListeners = new Set<AudioChunkListener>();

/** Subscribes to captured 16 kHz mono PCM16. Returns the unsubscribe function. */
export function onAudioChunk(listener: AudioChunkListener): () => void {
  audioListeners.add(listener);
  return () => {
    audioListeners.delete(listener);
  };
}

ipcMain.on('audio-chunk', (_event, { channel, pcm }: { channel: AudioChannel; pcm: ArrayBuffer }) => {
  audioListeners.forEach((listener) => {
    try {
      listener(channel, pcm);
    } catch (error) {
      console.error('audio chunk listener failed:', error);
    }
  });
});

/** Answers the renderer's getDisplayMedia with system audio (Windows loopback). */
function allowLoopbackCapture(): void {
  session.defaultSession.setDisplayMediaRequestHandler((_request, callback) => {
    // A video source is mandatory; the renderer discards its track immediately.
    void desktopCapturer
      .getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } })
      .then(([screenSource]) => callback({ video: screenSource, audio: 'loopback' }))
      .catch((error: unknown) => {
        console.error('system audio capture failed:', error);
        callback(null);
      });
  });
}

/**
 * Routes captured audio into a transcript. No socket is opened here: starting and
 * stopping the provider belongs to the meeting lifecycle.
 */
function setUpTranscription(): void {
  loadEnv({ path: path.join(app.getAppPath(), '.env'), quiet: true });
  const stt = createStt(loadConfig(), { openai: process.env.OPENAI_API_KEY });
  if (!stt) return console.warn('captions off: no OpenAI key');
  wireStt(stt, new TranscriptStore(), onAudioChunk);
}

void app.whenReady().then(() => {
  if (process.argv.includes('--debug-audio')) onAudioChunk(createWavDump(app.getAppPath()));
  allowLoopbackCapture();
  setUpTranscription();
  createOverlay();
});

app.on('window-all-closed', () => app.quit());
