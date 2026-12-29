import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import { mergeConfig } from '../src/main/config';
import { writeNotes, type NotesClient } from '../src/main/notes';
import type { Utterance } from '../src/main/transcript';

const SUMMARY = ['## Summary', 'Discussed the Q1 launch.', '', '## Decisions', '- Ship on Monday', '', '## Action items', '- Dana: send the deck'].join('\n');

function fakeClient(opts: { reply?: string; fail?: unknown; stop?: string } = {}) {
  const requests: any[] = [];
  const client = {
    beta: {
      messages: {
        stream(params: any) {
          requests.push(structuredClone(params));
          return {
            async finalMessage() {
              if (opts.fail) throw opts.fail;
              return { content: [{ type: 'text', text: opts.reply ?? SUMMARY }], stop_reason: opts.stop ?? 'end_turn' };
            },
          };
        },
      },
    },
  } as unknown as NotesClient;
  return { client, requests };
}

const dir = () => mkdtempSync(path.join(tmpdir(), 'wingman-notes-'));
const utt = (speaker: 'you' | 'them', text: string, at = Date.UTC(2026, 11, 29, 10, 0)): Utterance => ({
  speaker,
  text,
  at,
  final: true,
});
const cfg = mergeConfig({});
const transcript = [utt('them', 'We should ship the launch on Monday.'), utt('you', 'Agreed, I will send the deck.')];

describe('writeNotes', () => {
  test('the prompt carries the full transcript text', async () => {
    const { client, requests } = fakeClient();
    await writeNotes(dir(), transcript, client, cfg);
    expect(requests).toHaveLength(1);
    const prompt = JSON.stringify(requests[0].messages);
    expect(prompt).toContain('We should ship the launch on Monday.');
    expect(prompt).toContain('Agreed, I will send the deck.');
    expect(requests[0].model).toBe(cfg.anthropicModel);
    expect(requests[0].output_config).toEqual({ effort: cfg.effort });
    expect(requests[0].betas).toEqual(['server-side-fallback-2026-07-01']);
    expect(requests[0].fallbacks).toBe('default');
    expect(requests[0].thinking).toBeUndefined();
    expect(requests[0].tools).toBeUndefined();
  });

  test('a long transcript is capped in the prompt, but the file keeps all of it', async () => {
    const { client, requests } = fakeClient();
    const long = Array.from({ length: 4000 }, (_, i) => utt('them', `line ${i} ${'x'.repeat(50)}`));
    const folder = dir();
    await writeNotes(folder, long, client, cfg);
    const prompt = JSON.stringify(requests[0].messages);
    expect(prompt.length).toBeLessThan(120_000);
    expect(prompt).toMatch(/truncated/i);
    const file = readFileSync(path.join(folder, 'notes.md'), 'utf8');
    expect(file).toContain('line 0 ');
    expect(file).toContain('line 3999 ');
  });

  test('the file has the title, the model sections, then the raw transcript', async () => {
    const { client } = fakeClient();
    const folder = dir();
    const file = await writeNotes(folder, transcript, client, cfg);
    expect(file).toBe(path.join(folder, 'notes.md'));
    const text = readFileSync(file, 'utf8');
    expect(text.startsWith('# ')).toBe(true);
    expect(text).toContain('## Summary');
    expect(text).toContain('Discussed the Q1 launch.');
    expect(text).toContain('## Decisions');
    expect(text).toContain('## Action items');
    expect(text).toContain('Dana: send the deck');
    const transcriptAt = text.indexOf('## Transcript');
    expect(transcriptAt).toBeGreaterThan(text.indexOf('## Action items'));
    const raw = text.slice(transcriptAt);
    expect(raw).toContain('Them: We should ship the launch on Monday.');
    expect(raw).toContain('You: Agreed, I will send the deck.');
  });

  test('an empty transcript says no audio was captured and makes no API call', async () => {
    const { client, requests } = fakeClient();
    const folder = dir();
    await writeNotes(folder, [], client, cfg);
    expect(requests).toHaveLength(0);
    const text = readFileSync(path.join(folder, 'notes.md'), 'utf8');
    expect(text).toMatch(/no audio was captured/i);
  });

  test('an API failure still writes the transcript with the reason', async () => {
    const { client } = fakeClient({ fail: new Error('overloaded for key sk-ant-api03-abcdefghijklmnopqrstuvwxyz') });
    const folder = dir();
    const file = await writeNotes(folder, transcript, client, cfg);
    const text = readFileSync(file, 'utf8');
    expect(text).toContain('AI summary failed: ');
    expect(text).toContain('overloaded');
    expect(text).not.toContain('sk-ant-api03-abcdefghijklmnopqrstuvwxyz');
    expect(text).toContain('## Transcript');
    expect(text).toContain('Them: We should ship the launch on Monday.');
  });

  test('an empty model reply counts as a failure and keeps the transcript', async () => {
    const { client } = fakeClient({ reply: '   ' });
    const file = await writeNotes(dir(), transcript, client, cfg);
    const text = readFileSync(file, 'utf8');
    expect(text).toContain('AI summary failed: ');
    expect(text).toContain('You: Agreed, I will send the deck.');
  });

  test('a refusal with text is not written as the summary', async () => {
    const { client } = fakeClient({ reply: 'I cannot help with that request.', stop: 'refusal' });
    const file = await writeNotes(dir(), transcript, client, cfg);
    const text = readFileSync(file, 'utf8');
    expect(text).toContain('AI summary failed: ');
    expect(text).not.toContain('I cannot help with that request.');
    expect(text).toContain('You: Agreed, I will send the deck.');
  });

  test('a reply cut off at max_tokens keeps its text and says so', async () => {
    const { client } = fakeClient({ stop: 'max_tokens' });
    const file = await writeNotes(dir(), transcript, client, cfg);
    const text = readFileSync(file, 'utf8');
    expect(text).toContain('## Action items');
    expect(text).toContain('Dana: send the deck');
    expect(text).toMatch(/cut off at the length limit/);
    expect(text).not.toContain('AI summary failed');
  });

  test('notes.md is written in the meeting folder', async () => {
    const { client } = fakeClient();
    const folder = dir();
    await writeNotes(folder, transcript, client, cfg);
    expect(existsSync(path.join(folder, 'notes.md'))).toBe(true);
  });
});
