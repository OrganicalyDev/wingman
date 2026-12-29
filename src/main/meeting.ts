// The meeting lifecycle: the single owner of the recording state, kept free of Electron.
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Emit } from '../preload';
import type { Config } from './config';
import type { NotesClient, WriteNotes } from './notes';
import { wireStt, type SttProvider } from './stt/provider';
import { detectQuestion } from './question';
import { TranscriptStore, type Speaker, type Utterance } from './transcript';
import { createCaptionFeed } from './ui-bridge';

/** 16 kHz mono PCM16. */
const BYTES_PER_SECOND = 32_000;
/** Time for the renderer's last partial buffer to arrive after capture stops. */
const FLUSH_MS = 300;
/** Time for STT to finish the last sentence. */
const SETTLE_MS = 2500;
/** How long a channel may be without its STT connection before the user is told. */
const CONNECT_TIMEOUT_MS = 10_000;

type AudioListener = (ch: Speaker, pcm: ArrayBuffer) => void;

export interface MeetingDeps {
  cfg: Config;
  /** Absolute folder that holds one folder per meeting. */
  notesRoot: string;
  emit: Emit;
  /** Called once per meeting, so it sees the current keys. Null means no captions. */
  createStt(): SttProvider | null;
  subscribeAudio(listener: AudioListener): () => void;
  /** The renderer's microphone and system audio. */
  capture: { start(): void; stop(): void };
  /** Starts a new conversation with Claude. */
  resetConversation(): void;
  /** Answer this question from the other side now; skipped quietly if an answer is running. */
  autoAsk?(question: string): void;
  /** You finished saying this; the cue tracker decides whether it earns a refresh. */
  onYouFinal?(text: string): void;
  createClient(): NotesClient;
  writeNotes: WriteNotes;
  onSttAudio?(seconds: number): void;
  now?: () => number;
  flushMs?: number;
  settleMs?: number;
  connectTimeoutMs?: number;
}

/** What one meeting owns, which outlives it while the last words are transcribed. */
interface Run {
  dir: string;
  store: TranscriptStore;
  stt: SttProvider | null;
  /** Whether captured audio may reach STT: false once muted or finished. */
  feeding: boolean;
  muted: boolean;
  /** Settles when the sentence open at the last mute has been closed. */
  muting?: Promise<void>;
  /** Channels whose STT connection is up. */
  connected: Set<Speaker>;
  /** Set while a channel is down and the user has not yet been told. */
  connectTimer?: ReturnType<typeof setTimeout>;
  warnedDown: boolean;
  warnedError: boolean;
  /** The newest finished utterance from the other side already weighed for an auto-answer. */
  weighedThem?: string;
  /** The newest finished utterance of yours already fed to the cue tracker. */
  weighedYou?: string;
  startedAt: number;
  unsubscribe: () => void;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The newest finished utterance of one speaker, keyed so it is weighed only once. */
function newestFinal(utterances: Utterance[], speaker: Speaker): { key: string; text: string } | null {
  for (let i = utterances.length - 1; i >= 0; i--) {
    const u = utterances[i];
    if (u.final && u.speaker === speaker) return { key: `${i}:${u.text}`, text: u.text };
  }
  return null;
}

export class Meeting {
  state: 'idle' | 'recording' = 'idle';
  muted = false;
  /** The running meeting's transcript, or else the last one's. */
  transcript: TranscriptStore;
  /** Folder of the running or last meeting. */
  dir?: string;
  private run?: Run;
  private captions: ReturnType<typeof createCaptionFeed>;
  private readonly finishing = new Set<Promise<void>>();
  private readonly now: () => number;

  constructor(private readonly deps: MeetingDeps) {
    this.now = deps.now ?? Date.now;
    this.transcript = new TranscriptStore(undefined, this.now);
    this.captions = createCaptionFeed(deps.emit);
  }

  /** True while there is something a quit would lose. */
  get busy(): boolean {
    return this.state === 'recording' || this.finishing.size > 0;
  }

  start(): void {
    if (this.state === 'recording') return;
    // A meeting that is still finishing must not hear this one.
    if (this.run) this.run.feeding = false;

    let dir: string;
    try {
      dir = this.createDir();
      // There from the start, so a meeting without captions has an (empty) transcript too.
      writeFileSync(path.join(dir, 'transcript.jsonl'), '');
    } catch (error) {
      console.error('could not create the meeting folder:', (error as Error).message);
      return this.banner('error', 'Meeting not started: its folder could not be created.');
    }

    const store = new TranscriptStore(path.join(dir, 'transcript.jsonl'), this.now);
    const run: Run = {
      dir,
      store,
      stt: this.deps.createStt(),
      feeding: true,
      muted: false,
      connected: new Set(),
      warnedDown: false,
      warnedError: false,
      startedAt: this.now(),
      unsubscribe: () => {},
    };
    this.run = run;
    this.dir = dir;
    this.transcript = store;
    this.captions = createCaptionFeed(this.deps.emit);
    store.onChange(() => {
      if (this.transcript !== store) return;
      const utterances = store.full();
      this.captions(utterances);
      this.maybeAutoAsk(run, utterances);
      this.maybeCue(run, utterances);
    });
    this.deps.resetConversation();
    this.state = 'recording';
    this.muted = false;
    // Before any caption: the overlay clears the last meeting's lines on this.
    this.publish();

    if (run.stt) {
      run.unsubscribe = wireStt(run.stt, store, (listener) =>
        this.deps.subscribeAudio((ch, pcm) => {
          if (!run.feeding) return;
          listener(ch, pcm);
          this.deps.onSttAudio?.(pcm.byteLength / BYTES_PER_SECOND);
        }),
      );
      this.watchConnection(run, run.stt);
      run.stt.start().catch((error: unknown) => {
        console.error('stt did not start:', (error as Error).name);
        this.banner('error', 'captions off: speech-to-text did not start.');
      });
    } else {
      this.banner('warn', 'captions off: no OpenAI key (add one in Settings)');
    }
    this.deps.capture.start();
  }

  /** Stops capture at once; resolves when the notes are written. */
  end(): Promise<void> {
    const run = this.run;
    if (this.state !== 'recording' || !run) return Promise.resolve();
    const wasMuted = this.muted;
    this.state = 'idle';
    this.muted = false;
    clearTimeout(run.connectTimer);
    this.deps.capture.stop();
    this.publish();
    const job: Promise<void> = this.finish(run, wasMuted).finally(() => this.finishing.delete(job));
    this.finishing.add(job);
    return job;
  }

  toggle(): void {
    if (this.state === 'idle') this.start();
    else void this.end();
  }

  /** A hard stop of both audio streams, or a restart of them. */
  toggleMute(): void {
    if (this.state !== 'recording' || !this.run) return;
    const run = this.run;
    this.muted = !this.muted;
    run.muted = this.muted;
    if (this.muted) {
      this.deps.capture.stop();
      run.muting = this.closeSentence(run);
    } else {
      run.feeding = true;
      this.deps.capture.start();
    }
    this.publish();
  }

  /** Ends a running meeting and waits for every meeting's notes. */
  async shutdown(): Promise<void> {
    void this.end();
    await Promise.allSettled([...this.finishing]);
  }

  /** The only source of `state` events. */
  publish(): void {
    const recording = this.state === 'recording';
    this.deps.emit('state', {
      recording,
      muted: this.muted,
      elapsedSec: recording && this.run ? Math.floor((this.now() - this.run.startedAt) / 1000) : 0,
      // False again once the user has been told that nothing is connected.
      captions: recording && !!this.run?.stt && !(this.run.warnedDown && this.run.connected.size === 0),
    });
  }

  /** Brings a newly loaded overlay up to date. */
  resync(): void {
    this.publish();
    this.captions = createCaptionFeed(this.deps.emit);
    this.captions(this.transcript.full());
    // A reload threw away the page's audio streams.
    if (this.state === 'recording' && !this.muted) this.deps.capture.start();
  }

  private async finish(run: Run, wasMuted: boolean): Promise<void> {
    if (run.stt) {
      // A mute has already closed the last sentence, or is about to.
      await (wasMuted ? run.muting : this.closeSentence(run));
      await sleep(this.deps.settleMs ?? SETTLE_MS);
    }
    run.feeding = false;
    run.unsubscribe();
    // Closes any sentence still open into the store.
    run.stt?.stop();
    try {
      const file = await this.deps.writeNotes(run.dir, run.store.full(), this.deps.createClient(), this.deps.cfg);
      if (file) this.banner('info', 'Meeting notes saved.');
    } catch (error) {
      console.error('notes failed:', (error as Error).name);
      this.banner('error', 'Notes could not be written. The transcript is saved in the meeting folder.');
    }
  }

  /**
   * Once capture has stopped: lets the renderer's last buffer in, then sends a second
   * of silence so the server's voice detection commits the open sentence. The silence
   * is synthetic, so it is safe to send while muted.
   */
  private async closeSentence(run: Run): Promise<void> {
    await sleep(this.deps.flushMs ?? FLUSH_MS);
    if (run.muted) run.feeding = false;
    for (const ch of ['them', 'you'] as const) run.stt?.feed(ch, new ArrayBuffer(BYTES_PER_SECOND));
  }

  /** A question that just became the other side's newest finished utterance starts an answer. */
  private maybeAutoAsk(run: Run, utterances: Utterance[]): void {
    if (!this.deps.cfg.autoAnswer || this.state !== 'recording' || this.run !== run || run.muted) return;
    const newest = newestFinal(utterances, 'them');
    if (!newest || run.weighedThem === newest.key) return;
    run.weighedThem = newest.key;
    const question = detectQuestion(newest.text);
    if (question) this.deps.autoAsk?.(question);
  }

  /** Your newest finished utterance goes to the cue tracker, once. */
  private maybeCue(run: Run, utterances: Utterance[]): void {
    if (!this.deps.cfg.cueCards || this.state !== 'recording' || this.run !== run || run.muted) return;
    const newest = newestFinal(utterances, 'you');
    if (!newest || run.weighedYou === newest.key) return;
    run.weighedYou = newest.key;
    this.deps.onYouFinal?.(newest.text);
  }

  /** STT retries for ever and only logs why, so the user is told here that captions are missing. */
  private watchConnection(run: Run, stt: SttProvider): void {
    const current = () => this.run === run && this.state === 'recording';
    const expect = () => {
      run.connectTimer ??= setTimeout(() => {
        if (!current()) return;
        run.warnedDown = true;
        this.banner('error', 'captions off: speech-to-text is not connected. Check your OpenAI key, its credit and your network.');
        this.publish();
      }, this.deps.connectTimeoutMs ?? CONNECT_TIMEOUT_MS);
    };
    stt.on('status', ({ ch, text }) => {
      if (!current()) return;
      if (text === 'connected') {
        run.connected.add(ch);
        if (run.connected.size < 2) return;
        clearTimeout(run.connectTimer);
        run.connectTimer = undefined;
        if (!run.warnedDown) return;
        run.warnedDown = false;
        this.banner('info', 'Captions connected.');
        this.publish();
      } else if (text === 'disconnected') {
        run.connected.delete(ch);
        expect();
      } else if (text === 'error' && !run.warnedError) {
        run.warnedError = true;
        this.banner('warn', 'Captions problem: speech-to-text reported an error. Check your OpenAI key and its credit.');
      }
    });
    expect();
  }

  /** `yyyy-MM-dd-HHmm` in local time, numbered when that minute already has one. */
  private createDir(): string {
    const d = new Date(this.now());
    const two = (n: number) => String(n).padStart(2, '0');
    const name = `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}-${two(d.getHours())}${two(d.getMinutes())}`;
    mkdirSync(this.deps.notesRoot, { recursive: true });
    for (let n = 1; ; n++) {
      const dir = path.join(this.deps.notesRoot, n === 1 ? name : `${name}-${n}`);
      try {
        mkdirSync(dir);
        return dir;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
    }
  }

  private banner(kind: 'info' | 'warn' | 'error', text: string): void {
    this.deps.emit('banner', { kind, text });
  }
}
