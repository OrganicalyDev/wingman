import { createReadStream } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import type { Config } from '../config';
import { redactSecrets } from './redact';

export interface Snippet {
  project: string;
  date: string;
  text: string;
}

interface Chunk {
  text: string;
  boost: number;
  terms: Map<string, number>;
}

interface Session {
  version: string;
  mtimeMs: number;
  project: string;
  cwds: string[];
  chunks: Chunk[];
}

const MAX_LINE = 64 * 1024;
const CHUNK = 800;
const SNIPPET = 500;
const SUMMARY_BOOST = 3;
const STOPWORDS = new Set(
  ('a an and are as at be but by can did do does for from had has have how i if in is it its me my of on or our ' +
    'so that the their them then there these they this to was we were what when where which who why will with you your').split(' '),
);

const words = (text: string): string[] => text.toLowerCase().match(/[a-z0-9]+/g) ?? [];

export class SessionIndex {
  private sessions = new Map<string, Session>();

  constructor(
    private readonly root: string,
    private readonly cfg: Config['sessionIndex'],
  ) {}

  /** Rescans the tree; unchanged files are reused. */
  async refresh(): Promise<void> {
    const next = new Map<string, Session>();
    const cutoff = Date.now() - this.cfg.days * 86_400_000;
    for (const dir of await list(this.root)) {
      if (!dir.isDirectory() || this.blocked(dir.name)) continue;
      for (const entry of await list(path.join(this.root, dir.name))) {
        if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
        const file = path.join(this.root, dir.name, entry.name);
        try {
          const info = await stat(file);
          if (info.mtimeMs < cutoff) continue;
          const version = `${info.mtimeMs}:${info.size}`;
          const known = this.sessions.get(file);
          const session =
            known?.version === version ? known : await parse(file, dir.name, version, info.mtimeMs);
          if (this.allowed(dir.name, session)) next.set(file, session);
        } catch {
          // Deleted or locked while we were reading: pick it up next refresh.
        }
      }
    }
    this.sessions = next;
  }

  search(query: string, k = 5): Snippet[] {
    const terms = [...new Set(words(query))].filter((t) => t.length > 1 && !STOPWORDS.has(t));
    const hits: { score: number; session: Session; chunk: Chunk }[] = [];
    for (const session of this.sessions.values()) {
      for (const chunk of session.chunks) {
        let score = 0;
        for (const term of terms) score += chunk.terms.get(term) ?? 0;
        if (score > 0) hits.push({ score: score * chunk.boost, session, chunk });
      }
    }
    hits.sort((a, b) => b.score - a.score || b.session.mtimeMs - a.session.mtimeMs);
    return hits.slice(0, Math.max(0, k)).map(({ session, chunk }) => ({
      project: session.project,
      // sv-SE formats as YYYY-MM-DD, in local time.
      date: new Date(session.mtimeMs).toLocaleDateString('sv-SE'),
      text: excerpt(chunk.text, terms),
    }));
  }

  // Blocking matches any part of the folder or path, so it errs towards hiding.
  private blocked(...names: string[]): boolean {
    return this.cfg.blockProjects.some(
      (b) => b !== '' && names.some((n) => n.toLowerCase().includes(b.toLowerCase())),
    );
  }

  // Allowing requires the exact folder or project name.
  private allowed(slug: string, session: Session): boolean {
    if (this.blocked(session.project, ...session.cwds)) return false;
    const { allowProjects } = this.cfg;
    if (allowProjects.length === 0) return true;
    const names = [slug.toLowerCase(), session.project.toLowerCase()];
    return allowProjects.some((a) => names.includes(a.toLowerCase()));
  }
}

const list = (dir: string) => readdir(dir, { withFileTypes: true }).catch(() => []);

async function parse(file: string, slug: string, version: string, mtimeMs: number): Promise<Session> {
  const cwds = new Set<string>();
  const summaries: string[] = [];
  const messages: string[] = [];
  for await (const line of readLines(file)) {
    try {
      const record = JSON.parse(line);
      if (typeof record?.cwd === 'string') cwds.add(record.cwd);
      if (record?.type === 'summary' && typeof record.summary === 'string') {
        summaries.push(record.summary);
      } else if ((record?.type === 'user' || record?.type === 'assistant') && !record.isMeta) {
        const text = messageText(record.message?.content);
        if (text) messages.push(text);
      }
    } catch {
      // Corrupt or half-written line.
    }
  }
  const [cwd] = cwds;
  return {
    version,
    mtimeMs,
    project: cwd ? path.win32.basename(cwd) : slug,
    cwds: [...cwds],
    // Redact whole messages before chunking, so a split cannot expose half a secret.
    chunks: [
      ...toChunks(summaries.map(redactSecrets), SUMMARY_BOOST),
      ...toChunks(messages.map(redactSecrets), 1),
    ],
  };
}

/**
 * Splits on \n only (readline also splits on U+2028, which is legal inside JSON)
 * and drops lines over MAX_LINE without buffering them.
 */
async function* readLines(file: string): AsyncGenerator<string> {
  let line = '';
  let tooLong = false;
  for await (const data of createReadStream(file, 'utf8')) {
    const chunk = data as string;
    let start = 0;
    for (let end = chunk.indexOf('\n'); end !== -1; end = chunk.indexOf('\n', start)) {
      if (!tooLong && line.length + end - start <= MAX_LINE) yield line + chunk.slice(start, end);
      line = '';
      tooLong = false;
      start = end + 1;
    }
    if (tooLong) continue;
    line += chunk.slice(start);
    if (line.length > MAX_LINE) {
      line = '';
      tooLong = true;
    }
  }
  if (line) yield line;
}

/** Text blocks only: tool calls, tool results, images and thinking are noise. */
function messageText(content: unknown): string {
  const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : content;
  if (!Array.isArray(blocks)) return '';
  return blocks
    .map((b) => (b?.type === 'text' && typeof b.text === 'string' ? b.text : ''))
    .join('\n')
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
    .trim();
}

function toChunks(texts: string[], boost: number): Chunk[] {
  const chunks: Chunk[] = [];
  let rest = texts.join('\n');
  while (rest) {
    let end = rest.length;
    if (end > CHUNK) {
      const space = rest.lastIndexOf(' ', CHUNK);
      end = space > CHUNK / 2 ? space : CHUNK;
    }
    const text = rest.slice(0, end).trim();
    rest = rest.slice(end);
    const terms = new Map<string, number>();
    for (const word of words(text)) terms.set(word, (terms.get(word) ?? 0) + 1);
    if (text) chunks.push({ text, boost, terms });
  }
  return chunks;
}

/** Up to SNIPPET characters around the first matching term. */
function excerpt(text: string, terms: string[]): string {
  const match = new RegExp(`(?<![a-z0-9])(?:${terms.join('|')})(?![a-z0-9])`, 'i').exec(text);
  const start = Math.max(0, Math.min((match?.index ?? 0) - 150, text.length - SNIPPET));
  // Do not hand out half of a surrogate pair.
  return text.slice(start, start + SNIPPET).replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g, '');
}
