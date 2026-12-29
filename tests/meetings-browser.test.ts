import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { listMeetings, meetingDir, readMeetingNotes } from '../src/main/meetings-browser';

let root: string;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'wingman-browse-'));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function addMeeting(name: string, files: Record<string, string> = {}): void {
  mkdirSync(path.join(root, name), { recursive: true });
  for (const [file, content] of Object.entries(files)) writeFileSync(path.join(root, name, file), content);
}

it('lists meetings newest first and says which have notes', () => {
  addMeeting('2026-12-28-0900', { 'notes.md': '# notes' });
  addMeeting('2026-12-29-2248', { 'transcript.jsonl': '' });
  addMeeting('2026-12-29-0915', { 'notes.md': '# notes' });
  writeFileSync(path.join(root, 'stray-file.txt'), 'not a meeting');
  expect(listMeetings(root)).toEqual([
    { name: '2026-12-29-2248', hasNotes: false },
    { name: '2026-12-29-0915', hasNotes: true },
    { name: '2026-12-28-0900', hasNotes: true },
  ]);
});

it('returns an empty list when the folder does not exist yet', () => {
  expect(listMeetings(path.join(root, 'missing'))).toEqual([]);
});

it('reads notes.md', () => {
  addMeeting('2026-12-29-2248', { 'notes.md': '# Meeting\n\nAll good.' });
  expect(readMeetingNotes(root, '2026-12-29-2248')).toBe('# Meeting\n\nAll good.');
});

it('renders the transcript when notes were never written', () => {
  const lines = [
    JSON.stringify({ speaker: 'them', text: 'How is traffic?', at: 1, final: true }),
    'not json at all',
    JSON.stringify({ speaker: 'you', text: 'Up ten percent.', at: 2, final: true }),
    JSON.stringify({ speaker: 'them', text: 'half-finished', at: 3, final: false }),
  ].join('\n');
  addMeeting('2026-12-29-2248', { 'transcript.jsonl': lines });
  const markdown = readMeetingNotes(root, '2026-12-29-2248')!;
  expect(markdown).toContain('No notes were written');
  expect(markdown).toContain('Them: How is traffic?');
  expect(markdown).toContain('You: Up ten percent.');
  expect(markdown).not.toContain('half-finished');
  expect(markdown).not.toContain('not json');
});

it('never leaves the meetings folder', () => {
  addMeeting('2026-12-29-2248', { 'notes.md': 'safe' });
  writeFileSync(path.join(root, 'secret.txt'), 'keep out');
  for (const name of ['..', '../..', '..\\..', 'a/b', 'a\\b', '.hidden', 'secret.txt/..', 'secret.txt', 42, null, undefined]) {
    expect(readMeetingNotes(root, name)).toBeNull();
    expect(meetingDir(root, name)).toBeNull();
  }
});

it('is null for a meeting that does not exist or has no files', () => {
  expect(readMeetingNotes(root, '2026-01-01-0000')).toBeNull();
  addMeeting('2026-12-29-2248');
  expect(readMeetingNotes(root, '2026-12-29-2248')).toBeNull();
});
