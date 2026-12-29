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
afterEach(() => rmSync(root, { recursive: true, force: true }));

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

  it('mute hard-stops capture and drops audio without ending the meeting', () => {
    const t = setup();
    t.meeting.start();
    t.meeting.toggleMute();
    expect(t.meeting.state).toBe('recording');
    expect(t.capture).toEqual(['start', 'stop']);
    expect(t.state()).toMatchObject({ recording: true, muted: true });
    t.chunk();
    expect(t.stts[0].fed).toEqual([]);
    expect(t.notes).toEqual([]);
    t.meeting.toggleMute();
    expect(t.capture).toEqual(['start', 'stop', 'start']);
    t.chunk();
    expect(t.stts[0].fed).toHaveLength(1);
  });

  it('ending while muted sends nothing more to STT', async () => {
    const t = setup();
    t.meeting.start();
    t.meeting.toggleMute();
    const ended = t.meeting.end();
    t.chunk();
    await ended;
    expect(t.stts[0].fed).toEqual([]);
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
