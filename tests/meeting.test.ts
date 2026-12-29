import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mergeConfig } from '../src/main/config';
import { registerHotkeys, type HotkeyActions } from '../src/main/hotkeys';
import { Meeting, type MeetingDeps } from '../src/main/meeting';
import type { SttEvent, SttEventName, SttProvider } from '../src/main/stt/provider';
import type { Speaker, Utterance } from '../src/main/transcript';
import type { StateEvent } from '../src/preload';

vi.mock('electron', () => ({ globalShortcut: {} }));

class FakeStt implements SttProvider {
  starts = 0;
  stops = 0;
  fed: Array<{ ch: Speaker; bytes: number }> = [];
  private cbs: Record<SttEventName, Array<(e: SttEvent) => void>> = { delta: [], final: [], status: [] };
  async start() {
    this.starts++;
  }
  stop() {
    this.stops++;
    for (const ch of ['them', 'you'] as const) this.emit('status', { ch, text: 'disconnected' });
  }
  feed(ch: Speaker, pcm: ArrayBuffer) {
    this.fed.push({ ch, bytes: pcm.byteLength });
  }
  on(ev: SttEventName, cb: (e: SttEvent) => void) {
    this.cbs[ev].push(cb);
  }
  emit(ev: SttEventName, e: SttEvent) {
    this.cbs[ev].forEach((cb) => cb(e));
  }
}

let root: string;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'wingman-meeting-'));
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
});

function setup(overrides: Partial<MeetingDeps> = {}) {
  const sent: Array<[string, any]> = [];
  const stts: FakeStt[] = [];
  const listeners = new Set<(ch: Speaker, pcm: ArrayBuffer) => void>();
  const capture: string[] = [];
  const notes: Array<{ dir: string; transcript: Utterance[] }> = [];
  let resets = 0;
  let clock = new Date(2026, 11, 29, 9, 5).getTime();
  const meeting = new Meeting({
    cfg: mergeConfig({}),
    notesRoot: path.join(root, 'meetings'),
    emit: (channel, ...payload) => void sent.push([channel, payload[0]]),
    createStt: () => {
      const stt = new FakeStt();
      stts.push(stt);
      return stt;
    },
    subscribeAudio: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    capture: { start: () => capture.push('start'), stop: () => capture.push('stop') },
    resetConversation: () => resets++,
    createClient: () => ({}) as never,
    writeNotes: async (dir, transcript) => {
      notes.push({ dir, transcript });
      return path.join(dir, 'notes.md');
    },
    now: () => clock,
    flushMs: 0,
    settleMs: 0,
    ...overrides,
  });
  return {
    meeting,
    sent,
    stts,
    capture,
    notes,
    listeners,
    resets: () => resets,
    advance: (ms: number) => (clock += ms),
    chunk: (ch: Speaker = 'you', bytes = 320) => listeners.forEach((l) => l(ch, new ArrayBuffer(bytes))),
    state: () => sent.filter(([c]) => c === 'state').at(-1)?.[1] as StateEvent,
    banners: () => sent.filter(([c]) => c === 'banner').map(([, b]) => b.text as string),
  };
}

const silence = [
  { ch: 'them', bytes: 32000 },
  { ch: 'you', bytes: 32000 },
];

const dirs = () => readdirSync(path.join(root, 'meetings')).sort();

describe('Meeting', () => {
  it('starts idle and does nothing until asked', () => {
    const t = setup();
    expect(t.meeting.state).toBe('idle');
    expect(t.capture).toEqual([]);
    expect(existsSync(path.join(root, 'meetings'))).toBe(false);
  });

  it('start records: creates the folder, resets the conversation, starts capture and STT', () => {
    const t = setup();
    t.meeting.start();
    expect(t.meeting.state).toBe('recording');
    expect(dirs()).toEqual(['2026-12-29-0905']);
    expect(t.resets()).toBe(1);
    expect(t.capture).toEqual(['start']);
    expect(t.stts[0].starts).toBe(1);
    expect(t.state()).toEqual({ recording: true, muted: false, elapsedSec: 0, captions: true });
  });

  it('persists the transcript in the meeting folder and feeds the engine and captions', () => {
    const t = setup();
    t.meeting.start();
    t.chunk();
    expect(t.stts[0].fed).toHaveLength(1);
    t.stts[0].emit('final', { ch: 'them', text: 'hello there', itemId: 'a' });
    const file = path.join(root, 'meetings', '2026-12-29-0905', 'transcript.jsonl');
    expect(readFileSync(file, 'utf8')).toContain('hello there');
    expect(t.meeting.transcript.window(15)).toBe('Them: hello there');
    expect(t.sent).toContainEqual(['caption', { ch: 'them', text: 'hello there', id: 0, final: true }]);
  });

  it('leaves an empty transcript.jsonl when nothing was transcribed', async () => {
    const t = setup({ createStt: () => null });
    t.meeting.start();
    await t.meeting.end();
    const file = path.join(root, 'meetings', '2026-12-29-0905', 'transcript.jsonl');
    expect(readFileSync(file, 'utf8')).toBe('');
  });

  it('end goes idle, stops capture and STT, and writes notes once', async () => {
    const t = setup();
    t.meeting.start();
    t.stts[0].emit('delta', { ch: 'them', text: 'half a sentence', itemId: 'a' });
    const ended = t.meeting.end();
    expect(t.meeting.state).toBe('idle');
    expect(t.state()).toMatchObject({ recording: false, captions: false });
    await Promise.all([ended, t.meeting.end()]);
    expect(t.capture).toEqual(['start', 'stop']);
    expect(t.stts[0].stops).toBe(1);
    expect(t.listeners.size).toBe(0);
    expect(t.notes).toHaveLength(1);
    expect(t.notes[0].dir).toBe(path.join(root, 'meetings', '2026-12-29-0905'));
    expect(t.notes[0].transcript.map((u) => u.text)).toEqual(['half a sentence']);
  });

  it('end feeds the flushed audio and then silence before stopping STT', async () => {
    const t = setup({ flushMs: 5 });
    t.meeting.start();
    const ended = t.meeting.end();
    t.chunk('you', 100); // the renderer's flushed partial buffer
    await ended;
    expect(t.stts[0].fed).toContainEqual({ ch: 'you', bytes: 100 });
    expect(t.stts[0].fed.slice(-2)).toEqual([
      { ch: 'them', bytes: 32000 },
      { ch: 'you', bytes: 32000 },
    ]);
  });

  it('mute hard-stops capture and drops audio without ending the meeting', async () => {
    vi.useFakeTimers();
    const t = setup({ flushMs: 300 });
    t.meeting.start();
    t.meeting.toggleMute();
    expect(t.meeting.state).toBe('recording');
    expect(t.capture).toEqual(['start', 'stop']);
    expect(t.state()).toMatchObject({ recording: true, muted: true });
    await vi.advanceTimersByTimeAsync(300);
    t.stts[0].fed.length = 0;
    t.chunk();
    expect(t.stts[0].fed).toEqual([]);
    expect(t.notes).toEqual([]);
    t.meeting.toggleMute();
    expect(t.capture).toEqual(['start', 'stop', 'start']);
    t.chunk();
    expect(t.stts[0].fed).toHaveLength(1);
  });

  it('mute lets the flushed tail through, then sends silence to close the sentence', async () => {
    vi.useFakeTimers();
    const t = setup({ flushMs: 300 });
    t.meeting.start();
    t.meeting.toggleMute();
    t.chunk('you', 100); // captured before the mute
    await vi.advanceTimersByTimeAsync(300);
    expect(t.stts[0].fed).toEqual([{ ch: 'you', bytes: 100 }, ...silence]);
  });

  it('unmuting at once still closes the sentence and keeps feeding', async () => {
    vi.useFakeTimers();
    const t = setup({ flushMs: 300 });
    t.meeting.start();
    t.meeting.toggleMute();
    t.meeting.toggleMute();
    await vi.advanceTimersByTimeAsync(300);
    t.chunk();
    expect(t.stts[0].fed).toEqual([...silence, { ch: 'you', bytes: 320 }]);
  });

  it('ending while muted waits for the last sentence before writing notes', async () => {
    vi.useFakeTimers();
    const t = setup({ flushMs: 300, settleMs: 1000 });
    t.meeting.start();
    t.meeting.toggleMute();
    const ended = t.meeting.end();
    await vi.advanceTimersByTimeAsync(800);
    expect(t.stts[0].fed).toEqual(silence);
    expect(t.stts[0].stops).toBe(0);
    t.stts[0].emit('final', { ch: 'you', text: 'said just before muting', itemId: 'a' });
    await vi.advanceTimersByTimeAsync(1000);
    await ended;
    expect(t.notes[0].transcript.map((u) => u.text)).toEqual(['said just before muting']);
    expect(t.state()).toMatchObject({ recording: false, muted: false });
  });

  it('mute does nothing while idle', () => {
    const t = setup();
    t.meeting.toggleMute();
    expect(t.capture).toEqual([]);
  });

  it('a second start is a no-op', () => {
    const t = setup();
    t.meeting.start();
    t.meeting.start();
    expect(dirs()).toHaveLength(1);
    expect(t.capture).toEqual(['start']);
    expect(t.stts).toHaveLength(1);
    expect(t.resets()).toBe(1);
  });

  it('a new meeting in the same minute gets its own folder, transcript and STT', async () => {
    const t = setup();
    t.meeting.start();
    t.stts[0].emit('final', { ch: 'you', text: 'first', itemId: 'a' });
    const first = t.meeting.end(); // still draining when the next one starts
    t.meeting.start();
    t.chunk();
    await first;
    expect(t.stts[0].fed.filter((f) => f.bytes === 320)).toEqual([]);
    expect(t.stts[1].fed).toHaveLength(1);
    expect(dirs()).toEqual(['2026-12-29-0905', '2026-12-29-0905-2']);
    expect(t.meeting.transcript.full()).toEqual([]);
    expect(t.notes.map((n) => n.transcript.map((u) => u.text))).toEqual([['first']]);
  });

  it('records without captions, and says so, without an OpenAI key', () => {
    const t = setup({ createStt: () => null });
    t.meeting.start();
    expect(t.state()).toMatchObject({ recording: true, captions: false });
    expect(t.banners().join()).toMatch(/captions off/);
  });

  it('counts the seconds of audio sent to STT', () => {
    let seconds = 0;
    const t = setup({ onSttAudio: (s) => (seconds += s) });
    t.meeting.start();
    t.chunk('you', 32000);
    expect(seconds).toBe(1);
  });

  it('stays idle with a banner when the folder cannot be created', () => {
    writeFileSync(path.join(root, 'blocker'), '');
    const t = setup({ notesRoot: path.join(root, 'blocker', 'meetings') });
    t.meeting.start();
    expect(t.meeting.state).toBe('idle');
    expect(t.capture).toEqual([]);
    expect(t.banners()).toHaveLength(1);
  });

  it('reports a failed notes write instead of throwing', async () => {
    const t = setup({
      writeNotes: async () => {
        throw new Error('boom');
      },
    });
    t.meeting.start();
    await t.meeting.end();
    expect(t.banners().join()).toMatch(/notes/i);
    expect(t.meeting.busy).toBe(false);
  });

  it('shutdown ends a running meeting and waits for its notes', async () => {
    let release!: () => void;
    let written = false;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const t = setup({
      writeNotes: async () => {
        await gate;
        written = true;
        return '';
      },
    });
    t.meeting.start();
    const done = t.meeting.shutdown();
    expect(t.meeting.state).toBe('idle');
    expect(t.meeting.busy).toBe(true);
    release();
    await done;
    expect(written).toBe(true);
    expect(t.meeting.busy).toBe(false);
  });

  it('a reloaded overlay gets the state, the captions and a fresh capture', () => {
    const t = setup();
    t.meeting.start();
    t.stts[0].emit('final', { ch: 'them', text: 'hello', itemId: 'a' });
    t.advance(65_000);
    t.sent.length = 0;
    t.meeting.resync();
    expect(t.state()).toMatchObject({ recording: true, elapsedSec: 65 });
    expect(t.sent.filter(([c]) => c === 'caption')).toHaveLength(1);
    expect(t.capture).toEqual(['start', 'start']);
  });
});

describe('captions connection', () => {
  const link = (t: ReturnType<typeof setup>, text: string, ...chs: Speaker[]) =>
    (chs.length ? chs : (['them', 'you'] as const)).forEach((ch) => t.stts[0].emit('status', { ch, text }));

  function meeting() {
    vi.useFakeTimers();
    const t = setup({ connectTimeoutMs: 10_000 });
    t.meeting.start();
    return t;
  }

  it('says so once when no channel connects in time, and again when it recovers', () => {
    const t = meeting();
    link(t, 'disconnected');
    vi.advanceTimersByTime(9_999);
    expect(t.banners()).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(t.banners()).toEqual([expect.stringMatching(/captions.*not connected.*OpenAI key/i)]);
    expect(t.state()).toMatchObject({ recording: true, captions: false });
    link(t, 'disconnected'); // retries keep failing
    vi.advanceTimersByTime(60_000);
    expect(t.banners()).toHaveLength(1);
    link(t, 'connected');
    expect(t.banners()[1]).toMatch(/captions connected/i);
    expect(t.state()).toMatchObject({ captions: true });
  });

  it('warns when only one channel fails to connect', () => {
    const t = meeting();
    link(t, 'connected', 'them');
    vi.advanceTimersByTime(10_000);
    expect(t.banners()).toHaveLength(1);
  });

  it('is quiet when the channels connect, or reconnect soon after a drop', () => {
    const t = meeting();
    link(t, 'connected');
    vi.advanceTimersByTime(60_000);
    link(t, 'disconnected', 'you');
    vi.advanceTimersByTime(5_000);
    link(t, 'connected', 'you');
    vi.advanceTimersByTime(60_000);
    expect(t.banners()).toEqual([]);
  });

  it('warns about a drop that lasts', () => {
    const t = meeting();
    link(t, 'connected');
    link(t, 'disconnected');
    vi.advanceTimersByTime(10_000);
    expect(t.banners()).toHaveLength(1);
  });

  it('reports errors on an open connection once per meeting', () => {
    const t = meeting();
    link(t, 'connected');
    link(t, 'error');
    link(t, 'error');
    expect(t.banners()).toEqual([expect.stringMatching(/speech-to-text.*error/i)]);
  });

  it('says nothing about a meeting that has ended', async () => {
    const t = meeting();
    const ended = t.meeting.end();
    await vi.advanceTimersByTimeAsync(60_000);
    await ended;
    expect(t.banners().filter((b) => /captions/i.test(b))).toEqual([]);
  });
});

describe('registerHotkeys', () => {
  const actions = Object.fromEntries(
    ['ask', 'askWithScreen', 'type', 'hide', 'mute', 'meeting', 'quit', 'moveUp', 'moveDown', 'moveLeft', 'moveRight'].map(
      (name) => [name, () => {}],
    ),
  ) as unknown as HotkeyActions;

  it('registers every configured chord', () => {
    const chords: string[] = [];
    const warnings: string[] = [];
    registerHotkeys(mergeConfig({}), actions, (w) => warnings.push(w), {
      register: (chord) => (chords.push(chord), true),
    });
    expect(chords).toHaveLength(11);
    expect(chords.every((c) => c.startsWith('Ctrl+Alt+'))).toBe(true);
    expect(warnings).toEqual([]);
  });

  it('warns once about chords that are taken or invalid and registers the rest', () => {
    const chords: string[] = [];
    const warnings: string[] = [];
    registerHotkeys(mergeConfig({}), actions, (w) => warnings.push(w), {
      register: (chord) => {
        if (chord === 'Ctrl+Alt+S') return false;
        if (chord === 'Ctrl+Alt+M') throw new Error('bad accelerator');
        chords.push(chord);
        return true;
      },
    });
    expect(chords).toHaveLength(9);
    expect(warnings).toEqual(['hotkey Ctrl+Alt+S, Ctrl+Alt+M in use']);
  });
});

describe('auto-answer', () => {
  it('asks when the other side finishes a question', () => {
    const asked: string[] = [];
    const { meeting } = setup({ autoAsk: (q) => asked.push(q) });
    meeting.start();
    meeting.transcript.finalizeUtterance('them', 'Okay. How does your billing flow handle refunds?');
    expect(asked).toEqual(['How does your billing flow handle refunds?']);
  });

  it('weighs each utterance once and ignores statements and its own voice', () => {
    const asked: string[] = [];
    const { meeting } = setup({ autoAsk: (q) => asked.push(q) });
    meeting.start();
    meeting.transcript.finalizeUtterance('them', 'We shipped the rewrite last week.');
    meeting.transcript.addDelta('them', 'still talking');
    meeting.transcript.finalizeUtterance('you', 'Should I mention the costs?');
    expect(asked).toEqual([]);
    meeting.transcript.finalizeUtterance('them', 'What did that cost?');
    meeting.transcript.addDelta('you', 'well');
    expect(asked).toEqual(['What did that cost?']);
  });

  it('stays quiet while muted, after the meeting, and when turned off', () => {
    const asked: string[] = [];
    const first = setup({ autoAsk: (q) => asked.push(q) });
    first.meeting.start();
    first.meeting.toggleMute();
    first.meeting.transcript.finalizeUtterance('them', 'What is the plan here?');
    expect(asked).toEqual([]);
    const store = first.meeting.transcript;
    void first.meeting.end();
    store.finalizeUtterance('them', 'Did we lose you? What is the plan?');
    expect(asked).toEqual([]);

    const off = setup({ cfg: mergeConfig({ autoAnswer: false }), autoAsk: (q) => asked.push(q) });
    off.meeting.start();
    off.meeting.transcript.finalizeUtterance('them', 'What is the plan here?');
    expect(asked).toEqual([]);
  });
});

describe('cue cards', () => {
  it('feeds your finished utterances to the tracker, each once', () => {
    const heard: string[] = [];
    const { meeting } = setup({ onYouFinal: (t) => heard.push(t) });
    meeting.start();
    meeting.transcript.finalizeUtterance('you', 'We shipped the sitemap rewrite.');
    meeting.transcript.addDelta('you', 'and the');
    meeting.transcript.finalizeUtterance('them', 'Nice.');
    expect(heard).toEqual(['We shipped the sitemap rewrite.']);
    meeting.transcript.finalizeUtterance('you', 'and the redirects too.');
    expect(heard).toEqual(['We shipped the sitemap rewrite.', 'and the redirects too.']);
  });

  it('stays quiet while muted or with cue cards off', () => {
    const heard: string[] = [];
    const muted = setup({ onYouFinal: (t) => heard.push(t) });
    muted.meeting.start();
    muted.meeting.toggleMute();
    muted.meeting.transcript.finalizeUtterance('you', 'Here is the plan.');
    expect(heard).toEqual([]);

    const off = setup({ cfg: mergeConfig({ cueCards: false }), onYouFinal: (t) => heard.push(t) });
    off.meeting.start();
    off.meeting.transcript.finalizeUtterance('you', 'Here is the plan.');
    expect(heard).toEqual([]);
  });
});
