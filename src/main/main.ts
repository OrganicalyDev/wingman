import Anthropic from '@anthropic-ai/sdk';
import { app, BrowserWindow, desktopCapturer, globalShortcut, ipcMain, screen, session, shell } from 'electron';
import { appendFileSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { inspect } from 'node:util';
import { homedir } from 'node:os';
import path from 'node:path';
import type { AudioChannel, Emit, KeysUpdate } from '../preload';
import { AnswerEngine, type AskRequest } from './claude/engine';
import { defaultConfigPath, loadConfig, mergeConfig, saveToggles, type Config } from './config';
import { listMeetings, meetingDir, readMeetingNotes } from './meetings-browser';

// Packaged, the checkout paths sit inside the read-only app archive, so user files move out.
const configPath = () =>
  app.isPackaged ? path.join(app.getPath('userData'), 'config.json') : defaultConfigPath;
const notesBase = () =>
  app.isPackaged ? path.join(app.getPath('documents'), 'Wingman') : app.getAppPath();
import { CostMeter } from './cost';
import { createWavDump } from './debug-wav';
import { registerHotkeys } from './hotkeys';
import { getKeys, setKeys, storedKeysUnreadable } from './keys';
import { Meeting } from './meeting';
import { writeNotes } from './notes';
import { SessionIndex } from './sessions/indexer';
import { createStt } from './stt/provider';
import { AskRunner, CueRunner, createCostReporter, maskKey } from './ui-bridge';
import { CueTracker } from './cues';

const WIDTH = 720;
const HEIGHT = 56;
const MAX_HEIGHT = 420;
const INDEX_REFRESH_MS = 10 * 60_000;
const TOP_MARGIN = 12;
const NUDGE_PX = 24;
/** Longest edge of a screenshot sent to Claude; keeps the PNG under the API's size limit. */
const SCREENSHOT_EDGE = 1920;
/** A quit waits this long at most for meeting notes. */
const QUIT_WAIT_MS = 120_000;
/** STT cost is added up continuously but reported once per this much audio. */
const COST_REPORT_SECONDS = 10;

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
 * Shows the overlay without taking focus from the call. Hiding drops Windows'
 * capture exclusion, so it is set again on both sides of every show.
 */
function reveal(win: BrowserWindow): void {
  if (win.isDestroyed()) return;
  win.setContentProtection(true);
  win.showInactive();
  win.setContentProtection(true);
}

/** The primary display as a PNG. The overlay is excluded from it like from any capture. */
async function screenshot(): Promise<Buffer> {
  const display = screen.getPrimaryDisplay();
  const { width, height } = display.size;
  const longest = Math.max(width, height);
  const scale = Math.min(display.scaleFactor, SCREENSHOT_EDGE / longest);
  const sources = await desktopCapturer.getSources({
    types: ['screen'],
    thumbnailSize: { width: Math.round(width * scale), height: Math.round(height * scale) },
  });
  const source = sources.find((s) => s.display_id === String(display.id)) ?? sources[0];
  if (!source || source.thumbnail.isEmpty()) throw new Error('no screen source');
  return source.thumbnail.toPNG();
}

/** Connects the overlay and the hotkeys to the meeting, answer engine, keys and cost meter. */
function connectOverlay(win: BrowserWindow, cfg: Config, startupWarnings: string[]): void {
  const emit: Emit = (channel, ...payload) => {
    if (!win.isDestroyed()) win.webContents.send(channel, ...payload);
  };

  const index = new SessionIndex(path.join(homedir(), '.claude', 'projects'), cfg.sessionIndex);
  const refresh = () => index.refresh().catch((error: unknown) => console.error('session index failed:', error));
  const firstScan = refresh();
  setInterval(refresh, INDEX_REFRESH_MS);

  const meter = new CostMeter();
  const reportCost = createCostReporter(meter, cfg.monthlyBudgetWarnUsd, emit);
  let unreportedSeconds = 0;
  const asks = new AskRunner({
    emit,
    ready: firstScan,
    createEngine: () =>
      new AnswerEngine({
        cfg,
        keys: getKeys(),
        index,
        // Looked up on every ask: each meeting brings its own store.
        transcript: { window: (minutes, maxChars) => meeting.transcript.window(minutes, maxChars) },
      }),
    onUsage: (inputTokens, outputTokens) => {
      meter.addClaude(inputTokens, outputTokens, cfg.anthropicModel);
      reportCost();
    },
  });
  const cues = new CueRunner({
    emit,
    ready: firstScan,
    createEngine: () =>
      new AnswerEngine({
        cfg,
        keys: getKeys(),
        index,
        transcript: { window: (minutes, maxChars) => meeting.transcript.window(minutes, maxChars) },
      }),
    onUsage: (inputTokens, outputTokens) => {
      meter.addClaude(inputTokens, outputTokens, cfg.anthropicModel);
      reportCost();
    },
  });
  const cueTracker = new CueTracker();

  const notesRoot = path.resolve(notesBase(), cfg.notesDir);
  const meeting = new Meeting({
    cfg,
    notesRoot,
    emit,
    createStt: () => createStt(cfg, { openai: getKeys().openai }),
    subscribeAudio: onAudioChunk,
    capture: { start: () => emit('capture-start'), stop: () => emit('capture-stop') },
    resetConversation: () => {
      asks.reset();
      cueTracker.reset();
    },
    autoAsk: (question) => void asks.tryAsk({ mode: 'transcript', question }),
    onYouFinal: (text) => {
      if (cueTracker.onYouFinal(text, Date.now())) cues.tryRefresh();
    },
    createClient: () => {
      const { anthropic: apiKey } = getKeys();
      return new Anthropic(apiKey ? { apiKey } : {});
    },
    writeNotes,
    onSttAudio: (seconds) => {
      meter.addStt(seconds);
      unreportedSeconds += seconds;
      if (unreportedSeconds < COST_REPORT_SECONDS) return;
      unreportedSeconds = 0;
      reportCost();
    },
  });

  const ask = (request: AskRequest) => {
    reveal(win); // an answer nobody can see is no use
    void asks.ask(request);
  };

  const askWithScreen = async () => {
    try {
      ask({ mode: 'transcript', screenshotPng: await screenshot() });
    } catch (error) {
      console.error('screenshot failed:', (error as Error).message);
      emit('banner', { kind: 'error', text: 'The screen could not be captured.' });
    }
  };

  const focusAsk = () => {
    reveal(win);
    win.focus();
    win.webContents.focus();
    emit('focus-ask');
  };

  const nudge = (dx: number, dy: number) => {
    const { x, y, width, height } = win.getBounds();
    win.setPosition(x + dx, y + dy);
    // Windows with display scaling can resize a window that is only moved.
    win.setBounds({ x: x + dx, y: y + dy, width, height });
  };

  registerHotkeys(
    cfg,
    {
      ask: () => ask({ mode: 'transcript' }),
      askWithScreen: () => void askWithScreen(),
      type: focusAsk,
      hide: () => (win.isVisible() ? win.hide() : reveal(win)),
      mute: () => meeting.toggleMute(),
      meeting: () => meeting.toggle(),
      quit: () => app.quit(),
      moveUp: () => nudge(0, -NUDGE_PX),
      moveDown: () => nudge(0, NUDGE_PX),
      moveLeft: () => nudge(-NUDGE_PX, 0),
      moveRight: () => nudge(NUDGE_PX, 0),
    },
    (text) => {
      console.warn(text);
      startupWarnings.push(text);
    },
  );
  app.on('will-quit', () => globalShortcut.unregisterAll());

  // A quit first ends the meeting, so its notes are written. A second quit leaves at once.
  let quitNow = false;
  let quitting = false;
  app.on('before-quit', (event) => {
    if (quitNow || !meeting.busy) return;
    event.preventDefault();
    const leave = () => {
      quitNow = true;
      app.quit();
    };
    if (quitting) return leave();
    quitting = true;
    reveal(win);
    emit('banner', { kind: 'info', text: 'Saving meeting notes, then quitting. Quit again to leave now.' });
    void meeting.shutdown().then(leave);
    setTimeout(leave, QUIT_WAIT_MS);
  });
  // Alt+F4 must not destroy the window while the meeting still needs it.
  win.on('close', (event) => {
    if (quitNow || !meeting.busy) return;
    event.preventDefault();
    app.quit();
  });

  const sendSettings = () => {
    const keys = getKeys(); // also loads .env into process.env
    emit('settings', {
      anthropic: maskKey(keys.anthropic),
      openai: maskKey(keys.openai),
      fromEnv: { anthropic: !!process.env.ANTHROPIC_API_KEY, openai: !!process.env.OPENAI_API_KEY },
      webSearch: cfg.webSearch,
      autoAnswer: cfg.autoAnswer,
      cueCards: cfg.cueCards,
    });
  };

  ipcMain.on('ui-ready', () => {
    sendSettings();
    emit('cost', { usd: meter.totalUsd() });
    meeting.resync();
    if (!getKeys().openai) {
      emit('banner', { kind: 'warn', text: 'captions off: no OpenAI key (add one in Settings)' });
    }
    if (storedKeysUnreadable()) {
      emit('banner', { kind: 'warn', text: 'Saved keys could not be read. Enter them again in Settings.' });
    }
    for (const text of startupWarnings) emit('banner', { kind: 'warn', text });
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
    cues.invalidate();
    sendSettings();
    const captionsNote = changes.openai ? ' Captions start with the next meeting.' : '';
    emit('banner', { kind: 'info', text: `Keys saved.${captionsNote}` });
  });

  const setToggle = (name: 'webSearch' | 'autoAnswer' | 'cueCards', label: string) => (_event: unknown, on: unknown) => {
    cfg[name] = on === true; // the engine and the meeting read cfg on every use
    try {
      saveToggles({ [name]: cfg[name] }, configPath());
    } catch (error) {
      console.error('could not save config.json:', (error as Error).message);
      emit('banner', { kind: 'warn', text: `${label} changed for this run only: config.json could not be written.` });
    }
    sendSettings();
  };
  ipcMain.on('set-web-search', setToggle('webSearch', 'Web search'));
  ipcMain.on('set-auto-answer', setToggle('autoAnswer', 'Auto-answer'));
  ipcMain.on('set-cue-cards', setToggle('cueCards', 'Cue cards'));

  ipcMain.on('meeting-toggle', () => meeting.toggle());
  ipcMain.on('mute-toggle', () => meeting.toggleMute());
  ipcMain.handle('meetings-list', () => ({ meetings: listMeetings(notesRoot) }));
  ipcMain.handle('meeting-notes', (_event, name: unknown) => {
    const markdown = readMeetingNotes(notesRoot, name);
    return markdown === null ? { error: 'This meeting could not be read.' } : { markdown };
  });
  ipcMain.handle('meeting-delete', async (_event, name: unknown) => {
    const dir = meetingDir(notesRoot, name);
    if (!dir) return { error: 'No such meeting.' };
    // A meeting still being recorded, or whose notes are being written, keeps its folder.
    if (meeting.dir === dir && meeting.busy) return { error: 'This meeting is still in use. End it first.' };
    try {
      await shell.trashItem(dir);
      return { ok: true };
    } catch (error) {
      console.error('could not delete the meeting:', (error as Error).message);
      return { error: 'Could not move the meeting to the Recycle Bin.' };
    }
  });
  ipcMain.on('open-notes', (_event, name: unknown) => {
    const folder = meetingDir(notesRoot, name) ?? meeting.dir ?? notesRoot;
    mkdirSync(folder, { recursive: true });
    void shell.openPath(folder).then((error) => {
      if (error) emit('banner', { kind: 'error', text: 'The notes folder could not be opened.' });
    });
  });

  ipcMain.on('capture-error', (_event, reason: unknown) => {
    const text = `audio capture problem: ${String(reason).slice(0, 200)}`;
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
  app.on('second-instance', () => reveal(win));
}

/**
 * The packaged app has no terminal, so console output also goes to
 * %APPDATA%\Wingman\wingman.log — the place to look when something dies quietly.
 */
function wireLogFile(): void {
  if (!app.isPackaged) return;
  const file = path.join(app.getPath('userData'), 'wingman.log');
  try {
    // One generation of rotation, so the log never grows without bound.
    if (statSync(file).size > 1_000_000) {
      rmSync(`${file}.old`, { force: true });
      renameSync(file, `${file}.old`);
    }
  } catch {
    // No log yet.
  }
  const line = (level: string, args: unknown[]) => {
    try {
      const text = args.map((a) => (typeof a === 'string' ? a : inspect(a, { depth: 3 }))).join(' ');
      appendFileSync(file, `${new Date().toISOString()} [${level}] ${text}\n`);
    } catch {
      // Never let logging break the app.
    }
  };
  for (const level of ['log', 'warn', 'error'] as const) {
    const original = console[level].bind(console);
    console[level] = (...args: unknown[]) => {
      original(...args);
      line(level, args);
    };
  }
  process.on('uncaughtException', (error) => console.error('uncaught exception:', error.stack ?? error.message));
  process.on('unhandledRejection', (reason) =>
    console.error('unhandled rejection:', reason instanceof Error ? (reason.stack ?? reason.message) : String(reason)),
  );
  console.log(`Wingman ${app.getVersion()} started`);
}

void app.whenReady().then(() => {
  // A second copy would sit unseen behind the first, so it only re-shows the first.
  if (!app.requestSingleInstanceLock()) return app.quit();
  wireLogFile();
  if (process.argv.includes('--debug-audio')) onAudioChunk(createWavDump(app.getAppPath()));
  allowLoopbackCapture();
  // A broken config.json must not stop the overlay from appearing: it is how the user finds out.
  const warnings: string[] = [];
  let cfg: Config;
  try {
    cfg = loadConfig(configPath());
  } catch (error) {
    console.error('could not read config.json:', (error as Error).message);
    cfg = mergeConfig({});
    warnings.push('config.json could not be read, so default settings are in use.');
  }
  connectOverlay(createOverlay(), cfg, warnings);
});

app.on('window-all-closed', () => app.quit());
