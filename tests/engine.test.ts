import type Anthropic from '@anthropic-ai/sdk';
import { APIError } from '@anthropic-ai/sdk';
import { expect, test } from 'vitest';
import { AnswerEngine, type AskRequest, type EngineEvent } from '../src/main/claude/engine';
import { mergeConfig, type Config } from '../src/main/config';
import type { SessionIndex } from '../src/main/sessions/indexer';
import type { TranscriptStore } from '../src/main/transcript';

interface Turn {
  content?: any[];
  stop?: string;
  error?: unknown;
  container?: string;
}

const text = (t: string) => ({ type: 'text', text: t });
const thinking = { type: 'thinking', thinking: '', signature: 'sig' };
const search = (id: string, query: string) => ({ type: 'tool_use', id, name: 'search_claude_sessions', input: { query } });
const say = (t: string): Turn => ({ content: [text(t)] });
const call = (id: string, query = 'seo'): Turn => ({ content: [thinking, search(id, query)], stop: 'tool_use' });

function setup(turns: Turn[], cfg: Partial<Config> = {}) {
  const requests: any[] = [];
  const queries: string[] = [];
  const windows: number[] = [];
  const client = {
    beta: {
      messages: {
        stream(params: any) {
          requests.push(structuredClone(params));
          const turn = turns.shift() ?? say('ok');
          const content = turn.content ?? [];
          return {
            async *[Symbol.asyncIterator]() {
              for (const b of content) {
                if (b.type === 'text') yield { type: 'content_block_delta', delta: { type: 'text_delta', text: b.text } };
              }
              if (turn.error) throw turn.error;
            },
            async finalMessage() {
              return {
                content,
                container: turn.container ? { id: turn.container, expires_at: '2026-12-29T23:00:00Z' } : null,
                stop_reason: turn.stop ?? 'end_turn',
                usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 5, cache_creation_input_tokens: null },
              };
            },
          };
        },
      },
    },
  };
  const engine = new AnswerEngine({
    cfg: mergeConfig(cfg),
    keys: {},
    index: {
      search: (q: string) => {
        queries.push(q);
        return [{ project: 'site', date: '2026-12-28', text: 'rewrote the sitemap' }];
      },
    } as unknown as SessionIndex,
    transcript: {
      window: (minutes: number) => {
        windows.push(minutes);
        return 'Them: how is organic traffic?';
      },
    } as unknown as TranscriptStore,
    client: client as unknown as Pick<Anthropic, 'beta'>,
  });
  return { engine, requests, queries, windows };
}

async function run(engine: AnswerEngine, req: AskRequest = { mode: 'typed', question: 'hi' }): Promise<EngineEvent[]> {
  const events: EngineEvent[] = [];
  for await (const e of engine.ask(req)) events.push(e);
  return events;
}

const answer = (events: EngineEvent[]) => events.map((e) => (e.type === 'text' ? e.delta : '')).join('');
const last = (request: any) => request.messages.at(-1);
const textOf = (message: any): string =>
  typeof message.content === 'string' ? message.content : message.content.map((b: any) => b.text ?? '').join('');

test('request shape: model, effort, fallbacks, tools, no thinking, no forced tool choice', async () => {
  const { engine, requests } = setup([say('hello')], { webSearch: true });
  const events = await run(engine);

  const r = requests[0];
  expect(r).toMatchObject({
    model: 'claude-opus-5-6',
    max_tokens: 4096,
    output_config: { effort: 'low' },
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
  });
  expect(r).not.toHaveProperty('thinking');
  expect(r).not.toHaveProperty('tool_choice');
  expect(r.tools[0]).toMatchObject({
    name: 'search_claude_sessions',
    strict: true,
    input_schema: { type: 'object', required: ['query'], additionalProperties: false, properties: { query: { type: 'string' } } },
  });
  expect(r.tools[1]).toEqual({ type: 'web_search_20260318', name: 'web_search' });
  expect(answer(events)).toBe('hello');
  expect(events).toContainEqual({ type: 'usage', inputTokens: 105, outputTokens: 20 });
});

test('web search is left out when disabled', async () => {
  const { engine, requests } = setup([], { webSearch: false });
  await run(engine);
  expect(requests[0].tools.map((t: any) => t.name)).toEqual(['search_claude_sessions']);
});

test('system prompt carries the Organicaly identity and the concision rule', async () => {
  const { engine, requests } = setup([]);
  await run(engine);
  expect(requests[0].system).toContain('Organicaly');
  expect(requests[0].system).toMatch(/concise/i);
  expect(requests[0].system).toContain('150 words');
});

test('transcript mode embeds the configured window and asks to answer what was just asked', async () => {
  const { engine, requests, windows } = setup([], { transcriptWindowMinutes: 7 });
  await run(engine, { mode: 'transcript' });
  expect(windows[0]).toBe(7);
  expect(textOf(last(requests[0]))).toContain('Them: how is organic traffic?');
  expect(textOf(last(requests[0]))).toMatch(/answer what was just asked/i);
});

test('typed mode embeds the question', async () => {
  const { engine, requests } = setup([]);
  await run(engine, { mode: 'typed', question: 'What is a canonical tag?' });
  expect(textOf(last(requests[0]))).toContain('What is a canonical tag?');
});

test('a screenshot is sent as a base64 png image block', async () => {
  const { engine, requests } = setup([]);
  const screenshotPng = Buffer.from('not really a png');
  await run(engine, { mode: 'typed', question: 'what is this?', screenshotPng });
  expect(last(requests[0]).content[0]).toEqual({
    type: 'image',
    source: { type: 'base64', media_type: 'image/png', data: screenshotPng.toString('base64') },
  });
});

test('a session search round-trips through the index, with all results in one user message', async () => {
  const two: Turn = { content: [thinking, text('Checking.'), search('a', 'sitemap'), search('b', 'redirects')], stop: 'tool_use' };
  const { engine, requests, queries } = setup([two, say('You rewrote the sitemap.')]);
  const events = await run(engine);

  expect(queries).toEqual(['sitemap', 'redirects']);
  expect(requests).toHaveLength(2);
  const [assistant, results] = requests[1].messages.slice(-2);
  expect(assistant).toEqual({ role: 'assistant', content: two.content }); // unchanged, thinking included
  expect(results.role).toBe('user');
  expect(results.content.map((b: any) => [b.type, b.tool_use_id])).toEqual([['tool_result', 'a'], ['tool_result', 'b']]);
  expect(results.content[0].content).toContain('rewrote the sitemap');
  expect(results.content[0].content).toContain('2026-12-28');
  expect(answer(events)).toBe('Checking.\n\nYou rewrote the sitemap.');
  expect(events.filter((e) => e.type === 'usage')).toHaveLength(2);
});

test('after three tool rounds the next request forbids tools and the loop ends', async () => {
  const { engine, requests, queries } = setup([call('1'), call('2'), call('3'), call('4'), call('5')]);
  const events = await run(engine);

  expect(requests).toHaveLength(4);
  expect(queries).toHaveLength(3);
  expect(requests.slice(0, 3).every((r) => r.tool_choice === undefined)).toBe(true);
  expect(requests[3].tool_choice).toEqual({ type: 'none' });
  expect(events.at(-1)).toMatchObject({ type: 'error' });
});

test('a paused server-tool turn is resumed', async () => {
  const paused: Turn = { content: [{ type: 'server_tool_use', id: 's', name: 'web_search', input: {} }], stop: 'pause_turn' };
  const { engine, requests } = setup([paused, say('done')]);
  const events = await run(engine);
  expect(requests[1].messages.at(-1)).toEqual({ role: 'assistant', content: paused.content });
  expect(answer(events)).toBe('done');
});

test('a code-execution container is sent back for the rest of that ask only', async () => {
  const paused: Turn = {
    content: [{ type: 'server_tool_use', id: 's', name: 'web_search', input: {} }],
    stop: 'pause_turn',
    container: 'container_1',
  };
  // The second response names no container: the ID already held still applies.
  const { engine, requests } = setup([paused, call('a'), say('done'), say('next')]);
  await run(engine);
  await run(engine);
  expect(requests.map((r) => r.container)).toEqual([undefined, 'container_1', 'container_1', undefined]);
});

test('tool calls made before a fallback boundary are neither run nor echoed', async () => {
  const fallback = { type: 'fallback', from: { model: 'claude-opus-5-6' }, to: { model: 'claude-opus-5-5' } };
  const mixed: Turn = { content: [thinking, search('old', 'x'), fallback, search('new', 'y')], stop: 'tool_use' };
  const { engine, requests, queries } = setup([mixed, say('done')]);
  await run(engine);
  expect(queries).toEqual(['y']);
  expect(requests[1].messages.at(-2).content).toEqual([fallback, search('new', 'y')]);
  expect(requests[1].messages.at(-1).content).toHaveLength(1);
});

test('history carries plain question and answer across asks, and reset() clears it', async () => {
  const { engine, requests } = setup([call('1'), say('first answer'), say('second answer'), say('third')]);
  await run(engine, { mode: 'typed', question: 'first question' });
  await run(engine, { mode: 'typed', question: 'second question' });

  const sent = requests[2].messages;
  expect(sent.map((m: any) => m.role)).toEqual(['user', 'assistant', 'user']);
  expect(textOf(sent[0])).toContain('first question');
  expect(textOf(sent[1])).toBe('first answer');
  // No thinking blocks in replayed turns: trimming them must stay a legal edit.
  expect(JSON.stringify(sent)).not.toContain('"thinking"');

  engine.reset();
  await run(engine, { mode: 'typed', question: 'after reset' });
  expect(requests[3].messages).toHaveLength(1);
});

test('a reset during an ask keeps that ask out of the new meeting', async () => {
  const { engine, requests } = setup([say('old meeting'), say('new')]);
  for await (const _ of engine.ask({ mode: 'typed', question: 'old' })) engine.reset();
  await run(engine);
  expect(requests[1].messages).toHaveLength(1);
});

test('only the newest screenshot stays in history, and transcript snapshots are shortened', async () => {
  const { engine, requests } = setup([]);
  const images = (r: any) => JSON.stringify(r.messages).split('"base64"').length - 1;
  await run(engine, { mode: 'transcript', screenshotPng: Buffer.from('one') });
  await run(engine, { mode: 'typed', question: 'q2', screenshotPng: Buffer.from('two') });
  await run(engine, { mode: 'typed', question: 'q3' });
  expect(images(requests[1])).toBe(2);
  expect(images(requests[2])).toBe(1);
  expect(JSON.stringify(requests[2].messages)).toContain(Buffer.from('two').toString('base64'));
  expect(textOf(requests[2].messages[0])).toMatch(/earlier screenshot/i);
});

test('the oldest whole turns are dropped once history passes about 50k tokens', async () => {
  const { engine, requests } = setup([]);
  for (let i = 0; i < 5; i++) await run(engine, { mode: 'typed', question: `Q${i} ${'x'.repeat(60_000)}` });
  const sent = requests[4].messages;
  expect(sent[0].role).toBe('user');
  expect(sent).toHaveLength(7); // three kept turns of ~15k tokens, plus the new question
  expect(textOf(sent[0])).toContain('Q1 ');
});

test('an API error becomes an error event, is not stored, and leaks no key', async () => {
  const error = APIError.generate(
    401,
    { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } },
    undefined,
    new Headers(),
  );
  const { engine, requests } = setup([{ error }, say('fine')]);
  const events = await run(engine);
  expect(events).toEqual([{ type: 'error', message: expect.stringMatching(/sign-in failed/i) }]);
  await run(engine);
  expect(requests[1].messages).toHaveLength(1);
});

test('other failures are reported with secrets masked', async () => {
  const fake = `sk-ant-api03-${'A1b2'.repeat(10)}`;
  const { engine } = setup([{ error: new Error(`socket closed while using ${fake}`) }]);
  const events = await run(engine);
  expect(events[0]).toMatchObject({ type: 'error' });
  expect((events[0] as any).message).toContain('socket closed');
  expect((events[0] as any).message).not.toContain(fake);
});

test('a refusal or a cut-off answer is reported', async () => {
  const { engine } = setup([{ stop: 'refusal' }, { content: [text('half')], stop: 'max_tokens' }]);
  expect(await run(engine)).toContainEqual({ type: 'error', message: expect.stringMatching(/declined/i) });
  const events = await run(engine);
  expect(answer(events)).toBe('half');
  expect(events.at(-1)).toMatchObject({ type: 'error', message: expect.stringMatching(/cut off/i) });
});

test('missing credentials are explained rather than quoted from the SDK', async () => {
  const sdk = new Error('Could not resolve authentication method. Expected either apiKey or authToken to be set.');
  const { engine } = setup([{ error: sdk }]);
  expect(await run(engine)).toEqual([
    { type: 'error', message: 'No Anthropic credentials — add a key in Settings or run `ant auth login`' },
  ]);
});

test('a silent stream is aborted after the idle limit, with a plain message', async () => {
  let aborted = false;
  const client = {
    beta: {
      messages: {
        stream: () => ({
          async *[Symbol.asyncIterator]() {
            yield { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Found the session.' } };
            // Then the stream goes quiet for ever, unless abort() breaks the wait.
            await new Promise<never>((_resolve, reject) => {
              abortReject = () => reject(new Error('Request was aborted.'));
            });
          },
          abort() {
            aborted = true;
            abortReject?.();
          },
          async finalMessage() {
            throw new Error('never reached');
          },
        }),
      },
    },
  };
  let abortReject: (() => void) | undefined;
  const engine = new AnswerEngine({
    cfg: mergeConfig({}),
    keys: {},
    index: { search: () => [] } as unknown as SessionIndex,
    transcript: { window: () => '' } as unknown as TranscriptStore,
    client: client as unknown as Pick<Anthropic, 'beta'>,
    idleMs: 30,
  });
  const events = await run(engine);
  expect(aborted).toBe(true);
  expect(answer(events)).toBe('Found the session.');
  expect(events.at(-1)).toMatchObject({ type: 'error', message: expect.stringMatching(/stalled/i) });
});

test('tool rounds surface as status events', async () => {
  const { engine } = setup([call('a', 'plan'), say('done')]);
  const events = await run(engine);
  const statuses = events.filter((e) => e.type === 'status').map((e) => (e as { message: string }).message);
  expect(statuses).toContain('Reading what it found…');
  expect(answer(events)).toBe('done');
});
