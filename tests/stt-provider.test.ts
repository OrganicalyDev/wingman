import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { createStt, wireStt, type SttEvent, type SttEventName, type SttProvider } from '../src/main/stt/provider';
import { TranscriptStore, type Speaker } from '../src/main/transcript';
import { mergeConfig } from '../src/main/config';
import { onAudioChunk } from '../src/main/main';

const electron = vi.hoisted(() => ({ handlers: new Map<string, (...args: any[]) => void>() }));

// main.ts is the real module; only Electron is replaced. whenReady never resolves.
vi.mock('electron', () => ({
  app: { whenReady: () => new Promise(() => {}), on: () => {} },
  ipcMain: { on: (name: string, fn: (...args: any[]) => void) => electron.handlers.set(name, fn) },
  BrowserWindow: class {},
  desktopCapturer: {},
  screen: {},
  session: {},
}));

class FakeSttProvider implements SttProvider {
  fed: Array<{ ch: Speaker; bytes: number }> = [];
  starts = 0;
  private cbs: Record<SttEventName, Array<(e: SttEvent) => void>> = { delta: [], final: [], status: [] };
  async start() {
    this.starts++;
  }
  stop() {}
  feed(ch: Speaker, pcm: ArrayBuffer) {
    this.fed.push({ ch, bytes: pcm.byteLength });
  }
  on(ev: SttEventName, cb: (e: SttEvent) => void) {
    this.cbs[ev].push(cb);
  }
  emit(ev: SttEventName, ch: Speaker, text: string, itemId?: string) {
    this.cbs[ev].forEach((cb) => cb({ ch, text, itemId }));
  }
}

const sendChunk = (channel: Speaker, bytes: number) =>
  electron.handlers.get('audio-chunk')!({}, { channel, pcm: new ArrayBuffer(bytes) });

const lines = (store: TranscriptStore) => store.full().map((u) => [u.speaker, u.text, u.final]);

let stt: FakeSttProvider;
let store: TranscriptStore;
let unwire: () => void;

beforeEach(() => {
  stt = new FakeSttProvider();
  store = new TranscriptStore();
  unwire = wireStt(stt, store, onAudioChunk);
});

afterEach(() => {
  unwire();
  vi.restoreAllMocks();
});

test('audio chunks from IPC reach feed with their channel', () => {
  sendChunk('them', 4);
  sendChunk('you', 8);
  expect(stt.fed).toEqual([
    { ch: 'them', bytes: 4 },
    { ch: 'you', bytes: 8 },
  ]);
});

test('unwire stops feeding', () => {
  unwire();
  sendChunk('them', 4);
  expect(stt.fed).toEqual([]);
});

test('a throwing audio listener does not stop the others', () => {
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  const offBad = onAudioChunk(() => {
    throw new Error('boom');
  });
  const seen: string[] = [];
  const offGood = onAudioChunk((ch) => seen.push(ch));
  expect(() => sendChunk('you', 2)).not.toThrow();
  expect(seen).toEqual(['you']);
  expect(error).toHaveBeenCalled();
  offBad();
  offGood();
});

test('delta updates the interim and final finalizes it, per channel', () => {
  stt.emit('delta', 'them', 'how', 'a');
  stt.emit('delta', 'you', 'well', 'b');
  stt.emit('delta', 'them', 'how much', 'a');
  expect(lines(store)).toEqual([
    ['them', 'how much', false],
    ['you', 'well', false],
  ]);
  stt.emit('final', 'them', 'How much?', 'a');
  expect(lines(store)).toEqual([
    ['them', 'How much?', true],
    ['you', 'well', false],
  ]);
});

test('after disconnect and start() again, new finals still append', async () => {
  await stt.start();
  stt.emit('delta', 'them', 'before the dr', 'a');
  stt.emit('status', 'them', 'disconnected');
  expect(lines(store)).toEqual([['them', 'before the dr', true]]);
  await stt.start();
  stt.emit('status', 'them', 'connected');
  stt.emit('delta', 'them', 'after', 'n1');
  stt.emit('final', 'them', 'after the drop', 'n1');
  expect(lines(store)).toEqual([
    ['them', 'before the dr', true],
    ['them', 'after the drop', true],
  ]);
  expect(stt.starts).toBe(2);
});

test('disconnect only closes the interim of its own channel', () => {
  stt.emit('delta', 'them', 'one', 'a');
  stt.emit('delta', 'you', 'two', 'b');
  stt.emit('status', 'them', 'disconnected');
  expect(lines(store)).toEqual([
    ['them', 'one', true],
    ['you', 'two', false],
  ]);
});

test('newer item deltas wait until the older item is final', () => {
  stt.emit('delta', 'them', 'first', 'a');
  stt.emit('delta', 'them', 'second', 'b');
  expect(lines(store)).toEqual([['them', 'first', false]]);
  stt.emit('final', 'them', 'First.', 'a');
  expect(lines(store)).toEqual([
    ['them', 'First.', true],
    ['them', 'second', false],
  ]);
});

test('out-of-order completions are stored in commit order', () => {
  // An empty delta announces a committed item before it has any text.
  stt.emit('delta', 'them', '', 'a');
  stt.emit('delta', 'them', '', 'b');
  stt.emit('final', 'them', 'Second.', 'b');
  expect(lines(store)).toEqual([]);
  stt.emit('final', 'them', 'First.', 'a');
  expect(lines(store)).toEqual([
    ['them', 'First.', true],
    ['them', 'Second.', true],
  ]);
});

test('a stalled item is closed, and its late final is dropped with a warning', () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  stt.emit('delta', 'them', 'stuck', 'a');
  for (const id of ['b', 'c', 'd', 'e']) stt.emit('delta', 'them', `item ${id}`, id);
  expect(lines(store)).toEqual([
    ['them', 'stuck', true],
    ['them', 'item b', false],
  ]);
  stt.emit('final', 'them', 'very late', 'a');
  expect(lines(store)).toEqual([
    ['them', 'stuck', true],
    ['them', 'item b', false],
  ]);
  expect(warn).toHaveBeenCalled();
});

test('empty finals leave no empty utterance and keep the interim text', () => {
  stt.emit('delta', 'them', '', 'noise');
  stt.emit('final', 'them', '', 'noise');
  expect(lines(store)).toEqual([]);
  stt.emit('delta', 'them', 'heard this', 'a');
  stt.emit('final', 'them', '', 'a');
  expect(lines(store)).toEqual([['them', 'heard this', true]]);
});

test('createStt returns null without an OpenAI key', () => {
  expect(createStt(mergeConfig({}), {})).toBeNull();
  expect(createStt(mergeConfig({}), { openai: '' })).toBeNull();
  expect(createStt(mergeConfig({}), { openai: 'test-key' })).not.toBeNull();
});
