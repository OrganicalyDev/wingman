// Speech-to-text behind an interface, plus the wiring from captured audio to the transcript.
import type { Config } from '../config';
import type { Speaker, TranscriptStore } from '../transcript';
import { OpenAIRealtimeStt } from './openaiRealtime';

export interface SttEvent {
  ch: Speaker;
  /**
   * delta: the whole interim text of the item so far ('' only announces the item,
   * fixing its place in the order). final: the whole transcript ('' when nothing
   * was recognised). status: 'connected', 'disconnected', or 'error' on an open connection.
   */
  text: string;
  /** Groups the delta and final events of one speech turn. */
  itemId?: string;
}

export type SttEventName = 'delta' | 'final' | 'status';

export interface SttProvider {
  /** Resolves once connecting has begun; 'status' events report the outcome. */
  start(): Promise<void>;
  stop(): void;
  /** `pcm` is 16 kHz mono PCM16. Audio fed while not connected is dropped. */
  feed(ch: Speaker, pcm: ArrayBuffer): void;
  on(ev: SttEventName, cb: (e: SttEvent) => void): void;
}

export interface SttKeys {
  openai?: string;
}

/** Null without an OpenAI key: the caller runs with captions off. */
export function createStt(cfg: Pick<Config, 'sttModel'>, keys: SttKeys): SttProvider | null {
  return keys.openai ? new OpenAIRealtimeStt(cfg.sttModel, keys.openai) : null;
}

type Subscribe = (listener: (ch: Speaker, pcm: ArrayBuffer) => void) => () => void;

interface Item {
  id: string;
  text: string;
  final?: string;
}

/** Items a channel may hold before the oldest is closed without its final. */
const MAX_PENDING_ITEMS = 4;

/**
 * Routes captured audio into `stt` and its events into `store`. Returns a function
 * that stops the audio routing; a provider is meant to be wired only once.
 *
 * The store has one open utterance per channel, so only the oldest unfinished item
 * of a channel is written to it. Newer items wait until that one is final.
 */
export function wireStt(stt: SttProvider, store: TranscriptStore, subscribeAudio: Subscribe): () => void {
  const queues: Record<Speaker, Item[]> = { them: [], you: [] };
  const closed = new Set<string>();

  const itemFor = (ch: Speaker, id: string): Item | undefined => {
    if (closed.has(id)) {
      console.warn(`stt: dropped a late event for a closed "${ch}" utterance`);
      return undefined;
    }
    let item = queues[ch].find((i) => i.id === id);
    if (!item) {
      item = { id, text: '' };
      queues[ch].push(item);
    }
    return item;
  };

  const closeHead = (ch: Speaker) => {
    const head = queues[ch].shift()!;
    // Providers without item ids reuse '', which must stay usable.
    if (head.id) closed.add(head.id);
    const text = head.final?.trim() ? head.final : head.text;
    if (text.trim()) store.finalizeUtterance(ch, text);
  };

  const flush = (ch: Speaker) => {
    const queue = queues[ch];
    while (queue.length > 0) {
      if (queue[0].final === undefined) {
        if (queue.length <= MAX_PENDING_ITEMS) break;
        console.warn(`stt: no final transcript for a "${ch}" utterance, keeping its interim text`);
      }
      closeHead(ch);
    }
    if (queue[0]?.text) store.addDelta(ch, queue[0].text);
  };

  stt.on('delta', ({ ch, text, itemId = '' }) => {
    const item = itemFor(ch, itemId);
    if (!item) return;
    if (text) item.text = text;
    flush(ch);
  });

  stt.on('final', ({ ch, text, itemId = '' }) => {
    const item = itemFor(ch, itemId);
    if (!item) return;
    item.final = text;
    flush(ch);
  });

  stt.on('status', ({ ch, text }) => {
    // The new connection numbers its items afresh, so close everything from the old one.
    if (text === 'disconnected') while (queues[ch].length > 0) closeHead(ch);
  });

  return subscribeAudio((ch, pcm) => stt.feed(ch, pcm));
}
