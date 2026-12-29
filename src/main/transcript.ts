import { appendFileSync } from 'node:fs';

export type Speaker = 'them' | 'you';

export interface Utterance {
  speaker: Speaker;
  text: string;
  /** Time the utterance was opened (ms since epoch, or injected clock). */
  at: number;
  final: boolean;
}

const DEFAULT_MAX_CHARS = 24000; // roughly 6k tokens

/**
 * Ordered, in-memory meeting transcript. Each channel has at most one open
 * (interim) utterance; finalized utterances are optionally appended to a JSONL file.
 */
export class TranscriptStore {
  private items: Utterance[] = [];
  private open = new Map<Speaker, Utterance>();
  private listeners: Array<() => void> = [];

  constructor(
    private readonly persistPath?: string,
    private readonly now: () => number = Date.now,
  ) {}

  /** `text` is the full interim text so far for this channel, not an increment. */
  addDelta(ch: Speaker, text: string): void {
    const current = this.open.get(ch);
    if (current) {
      current.text = text;
    } else {
      const utt: Utterance = { speaker: ch, text, at: this.now(), final: false };
      this.items.push(utt);
      this.open.set(ch, utt);
    }
    this.emit();
  }

  /** Closes the channel's open utterance with its final text (creates one if none is open). */
  finalizeUtterance(ch: Speaker, text: string): void {
    let utt = this.open.get(ch);
    if (utt) {
      utt.text = text;
      utt.final = true;
      this.open.delete(ch);
    } else {
      utt = { speaker: ch, text, at: this.now(), final: true };
      this.items.push(utt);
    }
    if (this.persistPath) {
      try {
        appendFileSync(this.persistPath, JSON.stringify(utt) + '\n', 'utf8');
      } catch (err) {
        // Keep the in-memory transcript and listeners working; log the error only, never the text.
        const e = err as NodeJS.ErrnoException;
        console.error(`transcript: JSONL append failed (${e.code ?? 'unknown'}): ${e.message ?? ''}`);
      }
    }
    this.emit();
  }

  /**
   * Chronological `You:` / `Them:` lines for utterances opened within the last
   * `minutes` (open interims included). If the result exceeds `maxChars`, whole
   * utterances are dropped from the oldest end until it fits.
   */
  window(minutes: number, maxChars: number = DEFAULT_MAX_CHARS): string {
    const cutoff = this.now() - minutes * 60_000;
    const lines = this.items
      .filter((u) => u.at >= cutoff)
      .map((u) => `${u.speaker === 'you' ? 'You' : 'Them'}: ${u.text}`);

    // Walk from the newest line backwards so trimming always removes the oldest.
    const kept: string[] = [];
    let size = 0;
    for (let i = lines.length - 1; i >= 0; i--) {
      const add = lines[i].length + (kept.length > 0 ? 1 : 0); // +1 for the joining newline
      if (size + add > maxChars) break;
      size += add;
      kept.push(lines[i]);
    }
    return kept.reverse().join('\n');
  }

  /** All utterances in order. Returns copies; mutating them does not affect the store. */
  full(): Utterance[] {
    return this.items.map((u) => ({ ...u }));
  }

  onChange(cb: () => void): void {
    this.listeners.push(cb);
  }

  private emit(): void {
    for (const cb of this.listeners) cb();
  }
}
