import { expect, test } from 'vitest';
import { CostMeter } from '../src/main/cost';

test('speech-to-text costs $0.003 per minute per stream', () => {
  const m = new CostMeter();
  m.addStt(60); // them
  m.addStt(60); // you
  expect(m.totalUsd()).toBeCloseTo(0.006, 10);
});

test('claude-opus-5-6 costs $4 in / $20 out per million tokens', () => {
  const m = new CostMeter();
  m.addClaude(1_000_000, 0, 'claude-opus-5-6');
  expect(m.totalUsd()).toBeCloseTo(4, 10);
  m.addClaude(0, 1_000_000, 'claude-opus-5-6');
  expect(m.totalUsd()).toBeCloseTo(24, 10);
});

test('an unknown model is still counted, at Opus 5.6 rates', () => {
  const m = new CostMeter();
  m.addClaude(1_000_000, 1_000_000, 'claude-something-new');
  expect(m.totalUsd()).toBeCloseTo(24, 10);
});
