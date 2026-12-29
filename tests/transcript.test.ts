import { afterEach, beforeEach, expect, test } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TranscriptStore } from '../src/main/transcript';

const MIN = 60_000;
let clock = 0;
const now = () => clock;
let dir: string;

beforeEach(() => {
  clock = 0;
  dir = mkdtempSync(join(tmpdir(), 'transcript-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

test('deltas replace the open interim utterance for a channel', () => {
  const s = new TranscriptStore(undefined, now);
  s.addDelta('them', 'hello');
  s.addDelta('them', 'hello there');
  s.addDelta('them', 'hello there friend');
  const all = s.full();
  expect(all).toHaveLength(1);
  expect(all[0]).toMatchObject({ speaker: 'them', text: 'hello there friend', final: false });
});

test('open interims on different channels are independent', () => {
  const s = new TranscriptStore(undefined, now);
  s.addDelta('them', 'remote talking');
  s.addDelta('you', 'local talking');
  s.addDelta('them', 'remote talking more');
  const all = s.full();
  expect(all.map((u) => [u.speaker, u.text])).toEqual([
    ['them', 'remote talking more'],
    ['you', 'local talking'],
  ]);
});

test('finalizeUtterance closes the open utterance with the final text', () => {
  const s = new TranscriptStore(undefined, now);
  s.addDelta('you', 'draft');
  s.finalizeUtterance('you', 'final text.');
  expect(s.full()).toEqual([
    expect.objectContaining({ speaker: 'you', text: 'final text.', final: true }),
  ]);
  // Next delta on the same channel starts a new utterance, not the closed one.
  s.addDelta('you', 'next');
  expect(s.full()).toHaveLength(2);
  expect(s.full()[1]).toMatchObject({ text: 'next', final: false });
});

test('finalizeUtterance with no open utterance creates a final one', () => {
  const s = new TranscriptStore(undefined, now);
  s.finalizeUtterance('them', 'one shot.');
  expect(s.full()).toEqual([
    expect.objectContaining({ speaker: 'them', text: 'one shot.', final: true }),
  ]);
});

test('full() returns utterances in order and copies that cannot mutate the store', () => {
  const s = new TranscriptStore(undefined, now);
  s.finalizeUtterance('them', 'a');
  s.finalizeUtterance('you', 'b');
  s.addDelta('them', 'c');
  const all = s.full();
  all[0].text = 'mutated';
  expect(s.full().map((u) => u.text)).toEqual(['a', 'b', 'c']);
});

test('window(minutes) excludes utterances older than the cutoff', () => {
  const s = new TranscriptStore(undefined, now);
  s.finalizeUtterance('them', 'old news');
  clock = 20 * MIN;
  s.finalizeUtterance('you', 'recent');
  expect(s.window(15)).toBe('You: recent');
});

test('window formats You/Them lines chronologically and includes open interims', () => {
  const s = new TranscriptStore(undefined, now);
  s.finalizeUtterance('them', 'Question for you?');
  s.finalizeUtterance('you', 'Sure.');
  s.addDelta('them', 'And also');
  expect(s.window(15)).toBe('Them: Question for you?\nYou: Sure.\nThem: And also');
});

test('window trims whole utterances from the start, never the end, at maxChars', () => {
  const s = new TranscriptStore(undefined, now);
  for (let i = 0; i < 10; i++) s.finalizeUtterance('them', `line ${i} ${'x'.repeat(10)}`);
  const out = s.window(15, 60);
  expect(out.length).toBeLessThanOrEqual(60);
  expect(out.endsWith('line 9 xxxxxxxxxx')).toBe(true);
  expect(out.startsWith('Them: line ')).toBe(true);
  // Only whole lines survive: every line is intact.
  for (const line of out.split('\n')) expect(line).toMatch(/^Them: line \d xxxxxxxxxx$/);
});

test('window default maxChars is 24000 and keeps the newest content', () => {
  const s = new TranscriptStore(undefined, now);
  for (let i = 0; i < 2000; i++) s.finalizeUtterance('you', `utterance number ${i} padding padding`);
  const out = s.window(15);
  expect(out.length).toBeLessThanOrEqual(24000);
  expect(out.endsWith('utterance number 1999 padding padding')).toBe(true);
});

test('finalized utterances append one JSONL line each; interims are not persisted', () => {
  const path = join(dir, 'transcript.jsonl');
  const s = new TranscriptStore(path, now);
  s.addDelta('them', 'partial');
  expect(existsSync(path)).toBe(false);
  s.finalizeUtterance('them', 'first final');
  s.finalizeUtterance('you', 'second final');
  const lines = readFileSync(path, 'utf8').trimEnd().split('\n');
  expect(lines).toHaveLength(2);
  expect(JSON.parse(lines[0])).toMatchObject({ speaker: 'them', text: 'first final', final: true });
  expect(JSON.parse(lines[1])).toMatchObject({ speaker: 'you', text: 'second final', final: true });
});

test('a failed JSONL write does not throw and still updates memory and fires onChange', () => {
  const badPath = join(dir, 'missing-subdir', 'transcript.jsonl'); // parent dir does not exist
  const s = new TranscriptStore(badPath, now);
  const errors: unknown[][] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => errors.push(args);
  let calls = 0;
  s.onChange(() => calls++);
  try {
    expect(() => s.finalizeUtterance('them', 'still kept')).not.toThrow();
  } finally {
    console.error = original;
  }
  expect(s.full().map((u) => u.text)).toEqual(['still kept']);
  expect(calls).toBe(1);
  expect(errors).toHaveLength(1);
  // The log must not contain transcript text.
  expect(JSON.stringify(errors)).not.toContain('still kept');
});

test('onChange fires on every mutation', () => {
  const s = new TranscriptStore(undefined, now);
  let calls = 0;
  s.onChange(() => calls++);
  s.addDelta('them', 'a');
  s.addDelta('them', 'ab');
  s.finalizeUtterance('them', 'abc');
  expect(calls).toBe(3);
});
