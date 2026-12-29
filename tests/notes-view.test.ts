import { expect, it } from 'vitest';
import { formatMeetingName } from '../src/renderer/notes-view';

it('turns a meeting folder name into a readable time', () => {
  expect(formatMeetingName('2026-12-29-2248')).toBe('2026-12-29 22:48');
});

it('shows the collision suffix', () => {
  expect(formatMeetingName('2026-12-29-2248-2')).toBe('2026-12-29 22:48 (2)');
});

it('leaves a name it does not recognise alone', () => {
  expect(formatMeetingName('old-notes')).toBe('old-notes');
});
