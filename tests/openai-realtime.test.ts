import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, type WebSocket } from 'ws';
import { OpenAIRealtimeStt, createResampler } from '../src/main/stt/openaiRealtime';
import type { SttEvent } from '../src/main/stt/provider';

interface Conn {
  ws: WebSocket;
  url: string;
  auth: string | undefined;
  messages: any[];
}

let server: WebSocketServer;
let conns: Conn[];
let stt: OpenAIRealtimeStt;
let events: Array<SttEvent & { ev: string }>;

beforeEach(async () => {
  conns = [];
  events = [];
  server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  server.on('connection', (ws, req) => {
    const conn: Conn = { ws, url: req.url!, auth: req.headers.authorization, messages: [] };
    conns.push(conn);
    ws.on('message', (data) => {
      const msg = JSON.parse(data.toString());
      conn.messages.push(msg);
      if (msg.type === 'session.update') ws.send(JSON.stringify({ type: 'session.updated' }));
    });
  });
  await new Promise((resolve) => server.once('listening', resolve));
  stt = client(10);
});

/** A client of the local server, with its events recorded in `events`. */
function client(minBackoffMs: number): OpenAIRealtimeStt {
  const { port } = server.address() as AddressInfo;
  const made = new OpenAIRealtimeStt('test-model', 'test-key', {
    url: `ws://127.0.0.1:${port}/v1/realtime?intent=transcription`,
    minBackoffMs,
    maxBackoffMs: minBackoffMs * 4,
  });
  for (const ev of ['delta', 'final', 'status'] as const) made.on(ev, (e) => events.push({ ev, ...e }));
  return made;
}

afterEach(async () => {
  stt.stop();
  server.clients.forEach((c) => c.terminate());
  await new Promise((resolve) => server.close(resolve));
  vi.restoreAllMocks();
});

const connected = (n: number) =>
  vi.waitFor(() =>
    expect(events.filter((e) => e.ev === 'status' && e.text === 'connected')).toHaveLength(n),
  );

/** The connection that received audio for the given channel. */
async function connFor(ch: 'them' | 'you', samples = 160): Promise<Conn> {
  const before = conns.map((c) => c.messages.length);
  stt.feed(ch, new ArrayBuffer(samples * 2));
  let found: Conn | undefined;
  await vi.waitFor(() => {
    found = conns.find((c, i) => c.messages.length > (before[i] ?? 0));
    expect(found).toBeDefined();
  });
  return found!;
}

const send = (conn: Conn, msg: object) => conn.ws.send(JSON.stringify(msg));

test('opens one authenticated socket per channel and configures a transcription session', async () => {
  await stt.start();
  await connected(2);
  expect(conns).toHaveLength(2);
  for (const conn of conns) {
    expect(conn.url).toBe('/v1/realtime?intent=transcription');
    expect(conn.auth).toBe('Bearer test-key');
    expect(conn.messages[0]).toEqual({
      type: 'session.update',
      session: {
        type: 'transcription',
        audio: {
          input: {
            format: { type: 'audio/pcm', rate: 24000 },
            transcription: { model: 'test-model' },
            turn_detection: { type: 'server_vad' },
          },
        },
      },
    });
  }
});

test('feed appends base64 pcm16 resampled to 24 kHz on that channel only', async () => {
  await stt.start();
  await connected(2);
  const them = await connFor('them', 1600);
  const you = await connFor('you', 1600);
  expect(them).not.toBe(you);
  expect(them.messages).toHaveLength(2);
  expect(them.messages[1].type).toBe('input_audio_buffer.append');
  const samples = Buffer.from(them.messages[1].audio, 'base64').length / 2;
  expect(samples).toBeGreaterThanOrEqual(2398);
  expect(samples).toBeLessThanOrEqual(2400);
});

test('emits cumulative deltas, finals and failed items with item ids', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  await stt.start();
  await connected(2);
  const you = await connFor('you');
  events = [];
  const t = 'conversation.item.input_audio_transcription';
  send(you, { type: 'input_audio_buffer.committed', item_id: 'i1' });
  send(you, { type: `${t}.delta`, item_id: 'i1', delta: 'Hel' });
  send(you, { type: `${t}.delta`, item_id: 'i1', delta: 'lo' });
  send(you, { type: `${t}.completed`, item_id: 'i1', transcript: 'Hello.' });
  send(you, { type: `${t}.failed`, item_id: 'i2', error: { message: 'nope' } });
  await vi.waitFor(() => expect(events).toHaveLength(6));
  expect(events).toEqual([
    { ev: 'delta', ch: 'you', itemId: 'i1', text: '' },
    { ev: 'delta', ch: 'you', itemId: 'i1', text: 'Hel' },
    { ev: 'delta', ch: 'you', itemId: 'i1', text: 'Hello' },
    { ev: 'final', ch: 'you', itemId: 'i1', text: 'Hello.' },
    { ev: 'status', ch: 'you', text: 'error' },
    { ev: 'final', ch: 'you', itemId: 'i2', text: '' },
  ]);
});

test('reports an error on a configured connection as a status', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  await stt.start();
  await connected(2);
  const you = await connFor('you');
  events = [];
  send(you, { type: 'error', error: { code: 'insufficient_quota', message: 'quota' } });
  await vi.waitFor(() => expect(events).toEqual([{ ev: 'status', ch: 'you', text: 'error' }]));
});

test('reconnects after the server drops the socket', async () => {
  await stt.start();
  await connected(2);
  conns[0].ws.close();
  await connected(3);
  expect(conns).toHaveLength(3);
  expect(events.some((e) => e.ev === 'status' && e.text === 'disconnected')).toBe(true);
});

test('a rejected session.update is logged without the key and retried', async () => {
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  server.removeAllListeners('connection');
  let count = 0;
  server.on('connection', (ws) => {
    count++;
    ws.on('message', () =>
      ws.send(JSON.stringify({ type: 'error', error: { message: 'bad key sk-proj-abc***xyz. Incorrect API key provided: zz-12****89.' } })),
    );
  });
  await stt.start();
  await vi.waitFor(() => expect(count).toBeGreaterThanOrEqual(4));
  const logged = error.mock.calls.flat().join(' ');
  expect(logged).toContain('bad key');
  expect(logged).not.toContain('sk-proj');
  expect(logged).not.toContain('zz-12');
});

test('stop() closes sockets, reports disconnected and prevents reconnects', async () => {
  await stt.start();
  await connected(2);
  events = [];
  stt.stop();
  expect(events.map((e) => [e.ev, e.ch, e.text])).toEqual([
    ['status', 'them', 'disconnected'],
    ['status', 'you', 'disconnected'],
  ]);
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(conns).toHaveLength(2);
  expect(server.clients.size).toBe(0);
  expect(() => stt.feed('them', new ArrayBuffer(320))).not.toThrow();
});

test('stop() during a pending reconnect cancels it', async () => {
  // A backoff long enough that stop() is sure to land before the retry fires.
  stt = client(150);
  await stt.start();
  await connected(2);
  conns.forEach((c) => c.ws.close());
  await vi.waitFor(() => expect(events.filter((e) => e.text === 'disconnected')).toHaveLength(2), { interval: 5 });
  stt.stop();
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(conns).toHaveLength(2);
});

test('resampler is continuous across chunk boundaries', () => {
  const ramp = Int16Array.from({ length: 300 }, (_, i) => i * 30);
  const whole = createResampler()(ramp);
  const chunked = createResampler();
  const parts = [ramp.slice(0, 7), ramp.slice(7, 100), ramp.slice(100)].flatMap((c) => [...chunked(c)]);
  expect(parts).toEqual([...whole]);
  // A 16 kHz ramp of step 30 is a 24 kHz ramp of step 20.
  expect(parts.slice(0, 5)).toEqual([0, 20, 40, 60, 80]);
  expect(parts.length).toBeGreaterThanOrEqual(448);
});
