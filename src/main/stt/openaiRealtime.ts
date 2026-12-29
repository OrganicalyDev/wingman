/*
 * OpenAI Realtime transcription over a plain WebSocket, one socket per channel.
 *
 * Wire format, checked on 2026-12-29 against
 *   https://developers.openai.com/api/docs/guides/realtime-transcription.md
 *   https://developers.openai.com/api/docs/guides/realtime-vad.md
 *   https://developers.openai.com/api/reference/resources/realtime/{client,server}-events.md
 * Not yet run against the live API (no key).
 *
 * Endpoint: wss://api.openai.com/v1/realtime?intent=transcription  (no model in the URL)
 * Auth:     header "Authorization: Bearer <key>"
 * Config:   {type:"session.update", session:{type:"transcription", audio:{input:{
 *              format:{type:"audio/pcm", rate:24000},   // only 24 kHz is accepted
 *              transcription:{model},
 *              turn_detection:{type:"server_vad"}}}}}
 *           acknowledged by "session.updated"
 * Audio:    {type:"input_audio_buffer.append", audio:<base64 PCM16 LE mono>}
 * Events:   "input_audio_buffer.committed"                          {item_id}
 *           "conversation.item.input_audio_transcription.delta"     {item_id, delta}  (increment)
 *           "conversation.item.input_audio_transcription.completed" {item_id, transcript}
 *           "conversation.item.input_audio_transcription.failed"    {item_id, error}
 *           "error"                                                 {error:{message, code}}
 * Completions of different turns may arrive out of order.
 *
 * Model support: server VAD works with the gpt-4o(-mini)-transcribe models, which are
 * deprecated and shut down on 2027-02-26. Their successors (gpt-live-transcribe,
 * gpt-transcribe) take turn_detection:null and need client-side VAD plus
 * "input_audio_buffer.commit", which this client does not do yet.
 */
import WebSocket from 'ws';
import type { Speaker } from '../transcript';
import type { SttEvent, SttEventName, SttProvider } from './provider';

const URL = 'wss://api.openai.com/v1/realtime?intent=transcription';
const CHANNELS: readonly Speaker[] = ['them', 'you'];
const HANDSHAKE_TIMEOUT_MS = 10_000;
/** A dead network leaves the socket "open"; a missed pong exposes it. */
const PING_INTERVAL_MS = 15_000;

/**
 * Streaming linear resampler from 16 kHz to 24 kHz. Keeps the position between
 * chunks so that chunk boundaries do not click.
 */
export function createResampler(): (input: Int16Array) => Int16Array {
  // Position of the next output sample, in thirds of an input sample. Output
  // samples are 2 thirds apart. Negative means it lies before the current chunk.
  let pos = 0;
  let previous = 0;
  return (input) => {
    const n = input.length;
    if (n === 0) return input;
    const out: number[] = [];
    for (; pos <= 3 * (n - 1); pos += 2) {
      const i = Math.floor(pos / 3);
      const a = i < 0 ? previous : input[i];
      const b = i + 1 < n ? input[i + 1] : a;
      out.push(Math.round(a + ((b - a) * (pos - 3 * i)) / 3));
    }
    pos -= 3 * n;
    previous = input[n - 1];
    return Int16Array.from(out);
  };
}

interface Link {
  ws?: WebSocket;
  /** True between "session.updated" and the socket closing. */
  ready: boolean;
  attempt: number;
  retry?: NodeJS.Timeout;
  ping?: NodeJS.Timeout;
  resample: (input: Int16Array) => Int16Array;
  /** Interim text per item id. */
  partials: Map<string, string>;
}

const newLink = (): Link => ({ ready: false, attempt: 0, resample: createResampler(), partials: new Map() });

export interface RealtimeOptions {
  url?: string;
  minBackoffMs?: number;
  maxBackoffMs?: number;
}

export class OpenAIRealtimeStt implements SttProvider {
  private readonly links: Record<Speaker, Link> = { them: newLink(), you: newLink() };
  private readonly listeners: Record<SttEventName, Array<(e: SttEvent) => void>> = {
    delta: [],
    final: [],
    status: [],
  };
  private running = false;

  constructor(
    private readonly model: string,
    private readonly apiKey: string,
    private readonly options: RealtimeOptions = {},
  ) {}

  on(ev: SttEventName, cb: (e: SttEvent) => void): void {
    this.listeners[ev].push(cb);
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    for (const ch of CHANNELS) {
      this.links[ch].attempt = 0;
      this.connect(ch);
    }
  }

  stop(): void {
    this.running = false;
    for (const ch of CHANNELS) {
      const link = this.links[ch];
      clearTimeout(link.retry);
      const ws = link.ws;
      this.drop(ch);
      ws?.close();
    }
  }

  feed(ch: Speaker, pcm: ArrayBuffer): void {
    const link = this.links[ch];
    if (!link.ready || link.ws?.readyState !== WebSocket.OPEN) return;
    const samples = link.resample(new Int16Array(pcm));
    const audio = Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength).toString('base64');
    link.ws.send(JSON.stringify({ type: 'input_audio_buffer.append', audio }));
  }

  private connect(ch: Speaker): void {
    const link = this.links[ch];
    const ws = new WebSocket(this.options.url ?? URL, {
      headers: { Authorization: `Bearer ${this.apiKey}` },
      handshakeTimeout: HANDSHAKE_TIMEOUT_MS,
    });
    link.ws = ws;
    link.resample = createResampler();

    // Events from a socket that has been replaced or stopped are ignored.
    const current = () => link.ws === ws;

    ws.on('open', () => {
      if (!current()) return;
      ws.send(
        JSON.stringify({
          type: 'session.update',
          session: {
            type: 'transcription',
            audio: {
              input: {
                format: { type: 'audio/pcm', rate: 24000 },
                transcription: { model: this.model },
                turn_detection: { type: 'server_vad' },
              },
            },
          },
        }),
      );
      let alive = true;
      ws.on('pong', () => (alive = true));
      link.ping = setInterval(() => {
        if (!alive) return ws.terminate();
        alive = false;
        ws.ping();
      }, PING_INTERVAL_MS);
    });

    ws.on('message', (data) => {
      if (!current()) return;
      try {
        this.handle(ch, JSON.parse(data.toString()));
      } catch (error) {
        this.logError(ch, `bad server event: ${(error as Error).message}`);
      }
    });

    // Always followed by 'close', which schedules the retry.
    ws.on('error', (error) => {
      if (current()) this.logError(ch, error.message);
    });

    ws.on('close', () => {
      if (!current()) return;
      this.drop(ch);
      if (!this.running) return;
      const min = this.options.minBackoffMs ?? 1000;
      const max = this.options.maxBackoffMs ?? 30_000;
      link.retry = setTimeout(() => this.connect(ch), Math.min(min * 2 ** link.attempt++, max));
    });
  }

  /** Forgets the channel's socket and reports it as disconnected. */
  private drop(ch: Speaker): void {
    const link = this.links[ch];
    if (!link.ws) return;
    link.ws = undefined;
    link.ready = false;
    link.partials.clear();
    clearInterval(link.ping);
    this.emit('status', { ch, text: 'disconnected' });
  }

  private handle(ch: Speaker, msg: any): void {
    const link = this.links[ch];
    const itemId: string = msg.item_id;
    switch (msg.type) {
      case 'session.updated':
        link.ready = true;
        link.attempt = 0;
        this.emit('status', { ch, text: 'connected' });
        break;
      case 'input_audio_buffer.committed':
        this.emit('delta', { ch, itemId, text: '' });
        break;
      case 'conversation.item.input_audio_transcription.delta': {
        const text = (link.partials.get(itemId) ?? '') + (msg.delta ?? '');
        link.partials.set(itemId, text);
        this.emit('delta', { ch, itemId, text });
        break;
      }
      case 'conversation.item.input_audio_transcription.completed':
        link.partials.delete(itemId);
        this.emit('final', { ch, itemId, text: msg.transcript ?? '' });
        break;
      case 'conversation.item.input_audio_transcription.failed':
        link.partials.delete(itemId);
        this.logError(ch, `transcription failed: ${msg.error?.message}`);
        this.emit('status', { ch, text: 'error' });
        this.emit('final', { ch, itemId, text: '' });
        break;
      case 'error':
        this.logError(ch, `${msg.error?.code ?? msg.error?.type ?? 'error'}: ${msg.error?.message}`);
        // A rejected configuration would otherwise leave an open socket that never transcribes.
        if (!link.ready) link.ws?.close();
        // On a configured socket nothing else would show that something is wrong (quota, say).
        else this.emit('status', { ch, text: 'error' });
        break;
    }
  }

  private emit(ev: SttEventName, event: SttEvent): void {
    for (const cb of this.listeners[ev]) {
      try {
        cb(event);
      } catch (error) {
        this.logError(event.ch, `${ev} listener failed: ${(error as Error).message}`);
      }
    }
  }

  /** API error messages can quote the key, partly masked. Never let that reach the log. */
  private logError(ch: Speaker, message: string): void {
    console.error(`stt (${ch}): ${message.replace(/(?<=key provided: )\S+|sk-[^\s"']+/g, '[key]')}`);
  }
}
