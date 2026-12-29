import { describe, expect, it } from 'vitest';
import type { EngineEvent } from '../src/main/claude/engine';
import { CostMeter } from '../src/main/cost';
import { AskRunner, CueRunner, createCaptionFeed, createCostReporter, maskKey } from '../src/main/ui-bridge';
import type { Emit } from '../src/preload';

function recorder() {
  const sent: Array<[string, unknown?]> = [];
  const emit: Emit = (channel, ...payload) => void sent.push(payload.length ? [channel, payload[0]] : [channel]);
  return { sent, emit };
}

function fakeEngine(events: EngineEvent[], gate: Promise<void> = Promise.resolve()) {
  return {
    async *ask() {
      await gate;
      yield* events;
    },
  };
}

describe('AskRunner', () => {
  it('turns engine events into overlay events and reports usage', async () => {
    const { sent, emit } = recorder();
    const usage: number[][] = [];
    const runner = new AskRunner({
      emit,
      onUsage: (i, o) => usage.push([i, o]),
      createEngine: () =>
        fakeEngine([
          { type: 'text', delta: 'hi' },
          { type: 'usage', inputTokens: 5, outputTokens: 2 },
          { type: 'error', message: 'cut off' },
        ]),
    });
    await runner.ask({ mode: 'typed', question: 'q' });
    expect(sent).toEqual([
      ['answer-start', { mode: 'typed', question: 'q' }],
      ['answer-delta', { delta: 'hi' }],
      ['banner', { text: 'cut off', kind: 'error' }],
      ['answer-done'],
    ]);
    expect(usage).toEqual([[5, 2]]);
  });

  it('refuses a second ask while one streams, then accepts the next', async () => {
    const { sent, emit } = recorder();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const runner = new AskRunner({ emit, onUsage: () => {}, createEngine: () => fakeEngine([], gate) });
    const first = runner.ask({ mode: 'transcript' });
    await runner.ask({ mode: 'transcript' });
    expect(sent.at(-1)).toEqual(['banner', { text: expect.stringMatching(/already answering/i), kind: 'info' }]);
    release();
    await first;
    await runner.ask({ mode: 'transcript' });
    expect(sent.filter(([channel]) => channel === 'answer-start')).toHaveLength(2);
  });

  it('builds the engine once, and again after invalidate', async () => {
    let built = 0;
    const runner = new AskRunner({
      emit: recorder().emit,
      onUsage: () => {},
      createEngine: () => (built++, fakeEngine([])),
    });
    expect(built).toBe(0);
    await runner.ask({ mode: 'transcript' });
    await runner.ask({ mode: 'transcript' });
    expect(built).toBe(1);
    runner.invalidate();
    await runner.ask({ mode: 'transcript' });
    expect(built).toBe(2);
  });

  it('survives an engine that cannot be built', async () => {
    const { sent, emit } = recorder();
    let fail = true;
    const runner = new AskRunner({
      emit,
      onUsage: () => {},
      createEngine: () => {
        if (fail) throw new Error('boom');
        return fakeEngine([{ type: 'text', delta: 'ok' }]);
      },
    });
    await runner.ask({ mode: 'transcript' });
    expect(sent.at(-1)).toEqual(['answer-done']);
    fail = false;
    await runner.ask({ mode: 'transcript' });
    expect(sent).toContainEqual(['answer-delta', { delta: 'ok' }]);
  });
});

it('cost reporter sends every total and warns once at the budget', () => {
  const { sent, emit } = recorder();
  const meter = new CostMeter();
  const report = createCostReporter(meter, 4, emit);
  report();
  meter.addClaude(1_000_000, 0, 'claude-opus-5-6'); // $4
  report();
  report();
  expect(sent.filter(([c]) => c === 'cost')).toHaveLength(3);
  expect(sent.filter(([c]) => c === 'banner')).toHaveLength(1);
});

it('caption feed sends only new or changed utterances, keyed by position', () => {
  const { sent, emit } = recorder();
  const feed = createCaptionFeed(emit);
  const one = { speaker: 'them' as const, text: 'hel', at: 1, final: false };
  const two = { speaker: 'you' as const, text: 'yes', at: 2, final: true };
  feed([one]);
  feed([one, two]);
  feed([{ ...one, final: true }, two]);
  expect(sent.map(([, p]) => p)).toEqual([
    { ch: 'them', text: 'hel', id: 0, final: false },
    { ch: 'you', text: 'yes', id: 1, final: true },
    { ch: 'them', text: 'hel', id: 0, final: true },
  ]);
});

it('maskKey never reveals more than the ends', () => {
  expect(maskKey('sk-abcdefghijklmnop')).toBe('sk-…mnop');
  expect(maskKey('short')).toBe('…');
  expect(maskKey(undefined)).toBe('');
});

it('warns again at every further $20 above the limit, with the current figure', () => {
  const { sent, emit } = recorder();
  let usd = 0;
  const report = createCostReporter({ totalUsd: () => usd } as CostMeter, 80, emit);
  for (usd of [79, 80, 99.99, 100, 101, 119, 165, 179, 180]) report();
  expect(sent.filter(([c]) => c === 'banner').map(([, b]) => (b as { text: string }).text)).toEqual(
    ['80.00', '100.00', '165.00', '180.00'].map((n) => `Budget warning: this run has cost about $${n} (limit $80).`),
  );
});

it('tryAsk starts when idle and is silently skipped while busy', async () => {
  const sent: Array<[string, any]> = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const runner = new AskRunner({
    emit: (channel, ...payload) => void sent.push([channel, payload[0]]),
    onUsage: () => {},
    createEngine: () => ({
      // eslint-disable-next-line @typescript-eslint/require-await
      async *ask() {
        await gate;
        yield { type: 'text', delta: 'done' } as const;
      },
    }),
  });
  expect(runner.tryAsk({ mode: 'transcript', question: 'first?' })).toBe(true);
  await Promise.resolve();
  expect(runner.tryAsk({ mode: 'transcript', question: 'second?' })).toBe(false);
  release();
  await new Promise((resolve) => setTimeout(resolve, 0));
  const banners = sent.filter(([c]) => c === 'banner');
  expect(banners).toEqual([]);
  const starts = sent.filter(([c]) => c === 'answer-start').map(([, p]) => p.question);
  expect(starts).toEqual(['first?']);
});

it('CueRunner streams cue events, one refresh at a time, and resets the engine each time', async () => {
  const sent: Array<[string, any]> = [];
  let resets = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const cues = new CueRunner({
    emit: (channel, ...payload) => void sent.push([channel, payload[0]]),
    onUsage: () => {},
    createEngine: () => ({
      reset: () => void resets++,
      // eslint-disable-next-line @typescript-eslint/require-await
      async *ask(req) {
        expect(req.mode).toBe('cue');
        await gate;
        yield { type: 'text', delta: 'shipped Dec 22' } as const;
      },
    }),
  });
  expect(cues.tryRefresh()).toBe(true);
  await Promise.resolve();
  expect(cues.tryRefresh()).toBe(false);
  release();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(resets).toBe(1);
  expect(sent.map(([c]) => c)).toEqual(['cue-start', 'cue-delta', 'cue-done']);
  expect(sent[1][1]).toEqual({ delta: 'shipped Dec 22' });
  expect(sent[2][1]).toEqual({ failed: false });
  expect(cues.tryRefresh()).toBe(true);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(resets).toBe(2);
});

it('CueRunner swallows failures: cue-done {failed:true}, no banner', async () => {
  const sent: Array<[string, any]> = [];
  const cues = new CueRunner({
    emit: (channel, ...payload) => void sent.push([channel, payload[0]]),
    onUsage: () => {},
    createEngine: () => ({
      // eslint-disable-next-line @typescript-eslint/require-await
      async *ask() {
        throw new Error('boom sk-secret');
        yield { type: 'text', delta: '' } as const;
      },
    }),
  });
  cues.tryRefresh();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(sent.filter(([c]) => c === 'banner')).toEqual([]);
  expect(sent.at(-1)).toEqual(['cue-done', { failed: true }]);
});
