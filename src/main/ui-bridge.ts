// What the overlay is told, kept free of Electron so it can be tested.
import type { BannerEvent, Emit } from '../preload';
import type { AskRequest, EngineEvent } from './claude/engine';
import type { CostMeter } from './cost';
import type { Utterance } from './transcript';

export interface AskRunnerDeps {
  /** Called on the first ask, and again on the first one after invalidate(). */
  createEngine(): { ask(req: AskRequest): AsyncIterable<EngineEvent>; reset?(): void };
  emit: Emit;
  onUsage(inputTokens: number, outputTokens: number): void;
  /** Asks wait for this (the first session scan). */
  ready?: Promise<unknown>;
}

/** Runs one ask at a time and turns engine events into overlay events. */
export class AskRunner {
  private engine?: ReturnType<AskRunnerDeps['createEngine']>;
  private busy = false;

  constructor(private readonly deps: AskRunnerDeps) {}

  /** The engine reads keys when built, so call this after they change. */
  invalidate(): void {
    this.engine = undefined;
  }

  /** Starts a new meeting's conversation. */
  reset(): void {
    this.engine?.reset?.();
  }

  /** An automatic ask: quietly skipped while an answer is already running. True when started. */
  tryAsk(req: AskRequest): boolean {
    if (this.busy) return false;
    void this.ask(req);
    return true;
  }

  async ask(req: AskRequest): Promise<void> {
    const { emit } = this.deps;
    const banner = (text: string, kind: BannerEvent['kind']) => emit('banner', { text, kind });
    if (this.busy) return banner('Already answering. Ask again when this one is done.', 'info');
    this.busy = true;
    emit('answer-start', { mode: req.mode, question: req.question ?? '' });
    try {
      await this.deps.ready;
      const engine = (this.engine ??= this.deps.createEngine());
      for await (const event of engine.ask(req)) {
        if (event.type === 'text') emit('answer-delta', { delta: event.delta });
        else if (event.type === 'status') emit('answer-status', { message: event.message });
        else if (event.type === 'usage') this.deps.onUsage(event.inputTokens, event.outputTokens);
        else if (event.type === 'error') {
          console.error('ask error:', event.message);
          banner(event.message, 'error');
        }
      }
    } catch (error) {
      console.error('ask failed:', (error as Error).name);
      banner('Could not ask Claude. See the terminal for details.', 'error');
    } finally {
      this.busy = false;
      emit('answer-done');
    }
  }
}

/**
 * The cue card's own lane: one refresh at a time, run in parallel with the AskRunner
 * so a question from the call never waits on a cue, nor the other way round.
 */
export class CueRunner {
  private engine?: ReturnType<AskRunnerDeps['createEngine']>;
  private busy = false;

  constructor(private readonly deps: AskRunnerDeps) {}

  /** The engine reads keys when built, so call this after they change. */
  invalidate(): void {
    this.engine = undefined;
  }

  /** Refreshes the cue card; quietly skipped while a refresh is running. True when started. */
  tryRefresh(): boolean {
    if (this.busy) return false;
    this.busy = true;
    void this.run().finally(() => {
      this.busy = false;
    });
    return true;
  }

  private async run(): Promise<void> {
    const { emit } = this.deps;
    emit('cue-start');
    let failed = false;
    try {
      await this.deps.ready;
      const engine = (this.engine ??= this.deps.createEngine());
      // Each refresh stands alone: the transcript window is its context, not past cues.
      engine.reset?.();
      for await (const event of engine.ask({ mode: 'cue' })) {
        if (event.type === 'text') emit('cue-delta', { delta: event.delta });
        else if (event.type === 'usage') this.deps.onUsage(event.inputTokens, event.outputTokens);
        else if (event.type === 'error') {
          failed = true;
          console.error('cue card failed:', event.message);
        }
        // status events are for the Q&A pane; the cue card has its own "updating…" marker.
      }
    } catch (error) {
      // Proactive help must not nag: failures go to the log, the old card stays up.
      failed = true;
      console.error('cue card failed:', (error as Error).name);
    } finally {
      emit('cue-done', { failed });
    }
  }
}

/** The budget warning repeats at each further step of this much over the limit. */
const WARN_STEP_USD = 20;

/** Call after every change to the meter. Warns when this run's cost reaches the budget, then every step above it. */
export function createCostReporter(meter: CostMeter, warnUsd: number, emit: Emit): () => void {
  let nextWarnUsd = warnUsd;
  return () => {
    const usd = meter.totalUsd();
    emit('cost', { usd });
    if (usd < nextWarnUsd) return;
    nextWarnUsd = warnUsd + WARN_STEP_USD * (Math.floor((usd - warnUsd) / WARN_STEP_USD) + 1);
    emit('banner', { kind: 'warn', text: `Budget warning: this run has cost about $${usd.toFixed(2)} (limit $${warnUsd}).` });
  };
}

/** Sends the utterances that are new or changed since the previous call. */
export function createCaptionFeed(emit: Emit): (utterances: Utterance[]) => void {
  const sent: string[] = [];
  return (utterances) => {
    utterances.forEach(({ speaker, text, final }, id) => {
      const signature = `${final}:${text}`;
      if (sent[id] === signature) return;
      sent[id] = signature;
      emit('caption', { ch: speaker, text, id, final });
    });
  };
}

/** Enough of a key to recognise it, never enough to use it. */
export function maskKey(key: string | undefined): string {
  if (!key) return '';
  return key.length < 12 ? '…' : `${key.slice(0, 3)}…${key.slice(-4)}`;
}
