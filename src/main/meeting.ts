// The meeting lifecycle: the single owner of the recording state, kept free of Electron.
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import type { Emit } from '../preload';
import type { Config } from './config';
import type { NotesClient, WriteNotes } from './notes';
import { wireStt, type SttProvider } from './stt/provider';
import { TranscriptStore, type Speaker } from './transcript';
import { createCaptionFeed } from './ui-bridge';

/** 16 kHz mono PCM16. */
const BYTES_PER_SECOND = 32_000;
/** Time for the renderer's last partial buffer to arrive after capture stops. */
const FLUSH_MS = 300;
/** Time for STT to finish the last sentence. */
const SETTLE_MS = 2500;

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
  createClient(): NotesClient;
  writeNotes: WriteNotes;
  onSttAudio?(seconds: number): void;
  now?: () => number;
  flushMs?: number;
  settleMs?: number;
}

/** What one meeting owns, which outlives it while the last words are transcribed. */
interface Run {
  dir: string;
  store: TranscriptStore;
  stt: SttProvider | null;
  /** Whether captured audio may reach STT: false while muted and once finished. */
  feeding: boolean;
  startedAt: number;
  unsubscribe: () => void;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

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
    } catch (error) {
      console.error('could not create the meeting folder:', (error as Error).message);
      return this.banner('error', 'Meeting not started: its folder could not be created.');
    }

    const store = new TranscriptStore(path.join(dir, 'transcript.jsonl'), this.now);
    const run: Run = { dir, store, stt: this.deps.createStt(), feeding: true, startedAt: this.now(), unsubscribe: () => {} };
    this.run = run;
    this.dir = dir;
    this.transcript = store;
    this.captions = createCaptionFeed(this.deps.emit);
    store.onChange(() => {
      if (this.transcript === store) this.captions(store.full());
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
    this.muted = !this.muted;
    this.run.feeding = !this.muted;
    if (this.muted) this.deps.capture.stop();
    else this.deps.capture.start();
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
      captions: recording && !!this.run?.stt,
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
    if (run.stt && !wasMuted) {
      await sleep(this.deps.flushMs ?? FLUSH_MS);
      if (run.feeding) {
        // A second of silence, so the server's voice detection closes the last sentence.
        for (const ch of ['them', 'you'] as const) run.stt.feed(ch, new ArrayBuffer(BYTES_PER_SECOND));
      }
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
