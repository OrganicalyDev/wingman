import { app, BrowserWindow, desktopCapturer, ipcMain, screen, session } from 'electron';
import { homedir } from 'node:os';
import path from 'node:path';
import type { AudioChannel, Emit, KeysUpdate } from '../preload';
import { AnswerEngine, type AskRequest } from './claude/engine';
import { loadConfig, saveWebSearch, type Config } from './config';
import { CostMeter } from './cost';
import { createWavDump } from './debug-wav';
import { getKeys, setKeys, storedKeysUnreadable } from './keys';
import { SessionIndex } from './sessions/indexer';
import { createStt, wireStt } from './stt/provider';
import { TranscriptStore } from './transcript';
import { AskRunner, createCaptionFeed, createCostReporter, maskKey } from './ui-bridge';

const WIDTH = 720;
const HEIGHT = 56;
const MAX_HEIGHT = 420;
const INDEX_REFRESH_MS = 10 * 60_000;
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
    // A tool window, which Windows leaves out of Alt-Tab; skipTaskbar alone does not.
    type: 'toolbar',
    webPreferences: {
      preload: path.join(__dirname, '../preload.js'),
      contextIsolation: true,
    },
  });
  // Must come before the window is ever shown, so no frame can be captured.
  win.setContentProtection(true);
  win.setAlwaysOnTop(true, 'screen-saver');
  // Answers can contain links from the web; the overlay never leaves its own page.
  win.webContents.on('will-navigate', (event) => event.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.once('ready-to-show', () => {
    win.show();
    console.log('overlay shown', JSON.stringify({ visible: win.isVisible(), bounds: win.getBounds() }));
  });
  win.loadFile(path.join(__dirname, '../renderer/index.html')).catch((error: unknown) => {
    // With no taskbar button, carrying on would leave an app nobody can see or close.
    console.error('could not load the overlay:', error);
    app.quit();
  });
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
function setUpTranscription(cfg: Config, transcript: TranscriptStore): void {
  const stt = createStt(cfg, { openai: getKeys().openai });
  if (stt) wireStt(stt, transcript, onAudioChunk);
}

/** Connects the overlay's commands to the answer engine, transcript, keys and cost meter. */
function connectOverlay(win: BrowserWindow, cfg: Config, transcript: TranscriptStore): void {
  const emit: Emit = (channel, ...payload) => {
    if (!win.isDestroyed()) win.webContents.send(channel, ...payload);
  };

  const index = new SessionIndex(path.join(homedir(), '.claude', 'projects'), cfg.sessionIndex);
  const refresh = () => index.refresh().catch((error: unknown) => console.error('session index failed:', error));
  setInterval(refresh, INDEX_REFRESH_MS);

  const meter = new CostMeter();
  const reportCost = createCostReporter(meter, cfg.monthlyBudgetWarnUsd, emit);
  const asks = new AskRunner({
    emit,
    ready: refresh(),
    createEngine: () => new AnswerEngine({ cfg, keys: getKeys(), index, transcript }),
    onUsage: (inputTokens, outputTokens) => {
      meter.addClaude(inputTokens, outputTokens, cfg.anthropicModel);
      reportCost();
    },
  });

  const sendSettings = () => {
    const keys = getKeys(); // also loads .env into process.env
    emit('settings', {
      anthropic: maskKey(keys.anthropic),
      openai: maskKey(keys.openai),
      fromEnv: { anthropic: !!process.env.ANTHROPIC_API_KEY, openai: !!process.env.OPENAI_API_KEY },
      webSearch: cfg.webSearch,
    });
    emit('state', { recording: false, muted: false, elapsedSec: 0, captions: !!keys.openai });
  };

  let captions = createCaptionFeed(emit);
  transcript.onChange(() => captions(transcript.full()));

  ipcMain.on('ui-ready', () => {
    sendSettings();
    emit('cost', { usd: meter.totalUsd() });
    captions = createCaptionFeed(emit); // a reloaded page has nothing yet
    captions(transcript.full());
    if (storedKeysUnreadable()) {
      emit('banner', { kind: 'warn', text: 'Saved keys could not be read. Enter them again in Settings.' });
    }
    if (!getKeys().openai) {
      emit('banner', { kind: 'warn', text: 'captions off: no OpenAI key (add one in Settings)' });
    }
  });

  ipcMain.on('ask', (_event, request: { mode?: unknown; question?: unknown } | undefined) => {
    const mode: AskRequest['mode'] = request?.mode === 'typed' ? 'typed' : 'transcript';
    const question = typeof request?.question === 'string' ? request.question.trim() : '';
    if (mode === 'typed' && !question) return;
    void asks.ask({ mode, question: question || undefined });
  });

  ipcMain.on('save-keys', (_event, update: Partial<KeysUpdate> | undefined) => {
    // '' in setKeys removes a key, so blank fields are left out altogether.
    const changes: { anthropic?: string; openai?: string } = {};
    for (const name of ['anthropic', 'openai'] as const) {
      const value = update?.[name];
      if (value === null) changes[name] = '';
      else if (typeof value === 'string' && value.trim()) changes[name] = value.trim();
    }
    if (Object.keys(changes).length === 0) return;
    try {
      setKeys(changes);
    } catch {
      // The error is not logged: it could quote what was being saved.
      return emit('banner', { kind: 'error', text: 'Keys were not saved: secure storage failed.' });
    }
    asks.invalidate();
    sendSettings();
    const captionsNote = changes.openai ? ' Captions start with the next meeting.' : '';
    emit('banner', { kind: 'info', text: `Keys saved.${captionsNote}` });
  });

  ipcMain.on('set-web-search', (_event, on: unknown) => {
    cfg.webSearch = on === true; // the engine reads this on every ask
    try {
      saveWebSearch(cfg.webSearch);
    } catch (error) {
      console.error('could not save config.json:', (error as Error).message);
      emit('banner', { kind: 'warn', text: 'Web search changed for this run only: config.json could not be written.' });
    }
    sendSettings();
  });

  // Task 8 replaces these three with the meeting lifecycle.
  for (const channel of ['meeting-toggle', 'mute-toggle', 'open-notes']) {
    ipcMain.on(channel, () => emit('banner', { kind: 'info', text: 'meeting lifecycle lands in the next build' }));
  }

  ipcMain.on('capture-error', (_event, reason: unknown) => {
    const text = `captions off: ${String(reason).slice(0, 200)}`;
    console.warn(text);
    emit('banner', { kind: 'error', text });
  });

  ipcMain.on('set-height', (_event, height: unknown) => {
    if (typeof height !== 'number' || !Number.isFinite(height)) return;
    const { x, y } = win.getBounds();
    const clamped = Math.round(Math.min(MAX_HEIGHT, Math.max(HEIGHT, height)));
    win.setBounds({ x, y, width: WIDTH, height: clamped });
  });

  ipcMain.on('hide', () => win.hide());
  ipcMain.on('quit', () => app.quit());

  // Starting the app again is how a hidden overlay comes back.
  app.on('second-instance', () => {
    win.setContentProtection(true);
    win.show();
  });
}

void app.whenReady().then(() => {
  // A second copy would sit unseen behind the first, so it only re-shows the first.
  if (!app.requestSingleInstanceLock()) return app.quit();
  if (process.argv.includes('--debug-audio')) onAudioChunk(createWavDump(app.getAppPath()));
  allowLoopbackCapture();
  const cfg = loadConfig();
  const transcript = new TranscriptStore();
  setUpTranscription(cfg, transcript);
  connectOverlay(createOverlay(), cfg, transcript);
});

app.on('window-all-closed', () => app.quit());
