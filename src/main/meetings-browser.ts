// Read-only access to the meetings folder for the overlay's Notes tab.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

export interface MeetingEntry {
  /** The folder name, e.g. `2026-12-29-2248`. */
  name: string;
  hasNotes: boolean;
}

// A meeting folder name: no path separators, no leading dot, so it can never leave the root.
const NAME = /^[A-Za-z0-9][\w.-]*$/;
/** Longest notes text handed to the renderer. */
const MAX_CHARS = 2_000_000;
/** Transcript lines rendered in the fallback view of a meeting without notes. */
const MAX_FALLBACK_LINES = 2000;

/** The meeting's folder, or null when the name is not a meeting under `root`. */
export function meetingDir(root: string, name: unknown): string | null {
  if (typeof name !== 'string' || !NAME.test(name)) return null;
  const dir = path.resolve(root, name);
  if (path.dirname(dir) !== path.resolve(root)) return null;
  try {
    if (!statSync(dir).isDirectory()) return null;
  } catch {
    return null;
  }
  return dir;
}

/** Newest first; folder names start with the date, so the name orders them. */
export function listMeetings(root: string): MeetingEntry[] {
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return []; // no meetings folder yet
  }
  return entries
    .filter((entry) => entry.isDirectory() && NAME.test(entry.name))
    .map((entry) => ({ name: entry.name, hasNotes: existsSync(path.join(root, entry.name, 'notes.md')) }))
    .sort((a, b) => (a.name < b.name ? 1 : -1));
}

/**
 * The meeting's notes.md as markdown; a meeting that ended without notes gets its
 * transcript rendered instead. Null: no such meeting, or its files are unreadable.
 */
export function readMeetingNotes(root: string, name: unknown): string | null {
  const dir = meetingDir(root, name);
  if (!dir) return null;
  try {
    const notes = path.join(dir, 'notes.md');
    if (existsSync(notes)) return cap(readFileSync(notes, 'utf8'));
    const jsonl = path.join(dir, 'transcript.jsonl');
    if (!existsSync(jsonl)) return null;
    return cap(transcriptFallback(name as string, readFileSync(jsonl, 'utf8')));
  } catch {
    return null;
  }
}

function transcriptFallback(name: string, jsonl: string): string {
  const spoken: string[] = [];
  for (const line of jsonl.split('\n')) {
    if (!line.trim()) continue;
    try {
      const u: unknown = JSON.parse(line);
      const { speaker, text, final } = u as { speaker?: unknown; text?: unknown; final?: unknown };
      if (final === false || typeof text !== 'string' || !text.trim()) continue;
      spoken.push(`${speaker === 'you' ? 'You' : 'Them'}: ${text}`);
    } catch {
      // a corrupt line loses itself, not the view
    }
  }
  const tail = spoken.slice(-MAX_FALLBACK_LINES);
  return [
    `# Meeting ${name}`,
    '',
    '_No notes were written for this meeting._',
    '',
    '## Transcript',
    '',
    tail.length ? tail.join('\n\n') : '_Nothing was transcribed._',
  ].join('\n');
}

const cap = (text: string): string =>
  text.length > MAX_CHARS ? `${text.slice(0, MAX_CHARS)}\n\n_…cut here: the file is very large._` : text;
