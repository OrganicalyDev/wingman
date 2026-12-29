import { expect, it } from 'vitest';
import { detectQuestion } from '../src/main/question';

it('hears a real question', () => {
  expect(detectQuestion('How does your billing flow handle refunds?')).toBe(
    'How does your billing flow handle refunds?',
  );
  expect(detectQuestion('Can you walk me through the SEO setup?')).toBe('Can you walk me through the SEO setup?');
});

it('answers only the last sentence of a longer turn', () => {
  expect(detectQuestion('Okay, the demo looked fine. What would caching cost us?')).toBe('What would caching cost us?');
});

it('ignores statements, even long ones', () => {
  expect(detectQuestion('We shipped the sitemap rewrite last week.')).toBeNull();
  expect(detectQuestion('That sounds good')).toBeNull();
});

it('ignores conversational fillers', () => {
  for (const filler of ['Right?', 'Okay?', 'You know?', 'Can you hear me?']) {
    expect(detectQuestion(filler)).toBeNull();
  }
});

it('keeps short questions that start with a question word', () => {
  expect(detectQuestion('Why?')).toBe('Why?');
  expect(detectQuestion('How much?')).toBe('How much?');
});

it('drops short non-questions that end in a question mark', () => {
  expect(detectQuestion('Monday then?')).toBeNull();
});

it('needs the question mark: a statement never triggers', () => {
  expect(detectQuestion('How the pipeline works is documented')).toBeNull();
  expect(detectQuestion('')).toBeNull();
});
