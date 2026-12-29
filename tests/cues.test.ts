import { expect, it } from 'vitest';
import { CueTracker } from '../src/main/cues';

const SAY = 'we moved the sitemap generation into the build step and the redirects are all in place now';

it('fires after enough words and quiet time', () => {
  const t = new CueTracker({ minWords: 10, minGapMs: 40_000, openerGapMs: 10_000 });
  expect(t.onYouFinal('short remark', 0)).toBe(false);
  expect(t.onYouFinal(SAY, 1000)).toBe(true); // 16 words total, first fire has no gap to respect
  expect(t.onYouFinal(SAY, 20_000)).toBe(false); // words enough, but only 19s since the last fire
  expect(t.onYouFinal('a bit more', 50_000)).toBe(true);
});

it('an opener phrase fires at once', () => {
  const t = new CueTracker();
  expect(t.onYouFinal('Let me walk you through the plan.', 0)).toBe(true);
});

it('even an opener respects the short gap', () => {
  const t = new CueTracker({ openerGapMs: 10_000 });
  expect(t.onYouFinal('Here is the plan.', 0)).toBe(true);
  expect(t.onYouFinal('So what changed since last week.', 5000)).toBe(false);
  expect(t.onYouFinal('Quick update on the migration.', 11_000)).toBe(true);
});

it('counts words across utterances and resets after firing', () => {
  const t = new CueTracker({ minWords: 6, minGapMs: 0, openerGapMs: 0 });
  expect(t.onYouFinal('one two three', 0)).toBe(false);
  expect(t.onYouFinal('four five six', 1)).toBe(true);
  expect(t.onYouFinal('one two three', 2)).toBe(false); // the count started over
});

it('reset starts from silence', () => {
  const t = new CueTracker({ minWords: 3, minGapMs: 0, openerGapMs: 60_000 });
  expect(t.onYouFinal('one two three', 0)).toBe(true);
  t.reset();
  expect(t.onYouFinal('one two three', 1)).toBe(true); // no gap carried over
});
