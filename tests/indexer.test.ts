import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { SessionIndex } from '../src/main/sessions/indexer';

const ROOT = path.join(__dirname, 'fixtures', 'projects');
const file = (project: string, id: string) => path.join(ROOT, project, `${id}.jsonl`);
const cfg = { days: 14, allowProjects: [] as string[], blockProjects: [] as string[] };
const temps: string[] = [];

beforeAll(() => {
  const age = (p: string, days: number) => {
    const when = new Date(Date.now() - days * 86_400_000);
    utimesSync(p, when, when);
  };
  age(file('C--work-billing-app', '11111111-1111-4111-8111-111111111111'), 1);
  age(file('C--work-seo-site', '22222222-2222-4222-8222-222222222222'), 2);
  age(file('C--work-old-thing', '33333333-3333-4333-8333-333333333333'), 40);
});

afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

const build = async (overrides: Partial<typeof cfg> = {}, root = ROOT) => {
  const index = new SessionIndex(root, { ...cfg, ...overrides });
  await index.refresh();
  return index;
};

function tempRoot(lines: string[]): string {
  const root = mkdtempSync(path.join(tmpdir(), 'wingman-index-'));
  temps.push(root);
  mkdirSync(path.join(root, 'C--tmp-proj'));
  writeFileSync(path.join(root, 'C--tmp-proj', 's.jsonl'), lines.join('\n'));
  return root;
}

const user = (content: string) => JSON.stringify({ type: 'user', message: { role: 'user', content } });

describe('SessionIndex', () => {
  test('indexes only files modified within the window', async () => {
    expect((await build()).search('ancientmammoth')).toEqual([]);
    expect((await build({ days: 60 })).search('ancientmammoth')).toHaveLength(1);
  });

  test('keeps user and assistant text, skips tool and meta noise', async () => {
    const index = await build();
    expect(index.search('doing too much')[0]?.text).toContain('doing too much');
    expect(index.search('tax calculation module').length).toBeGreaterThan(0);
    for (const noise of ['zebratooluse', 'giraffetoolresult', 'walrusmeta', 'ocelotreminder']) {
      expect(index.search(noise)).toEqual([]);
    }
  });

  test('ranks the session about the query first, with project and date', async () => {
    const results = (await build()).search('billing refactor');
    expect(results[0].project).toBe('billing-app');
    expect(results[0].date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  test('snippets come out redacted', async () => {
    const [hit] = (await build()).search('staging pelican box');
    expect(hit.text).toContain('[redacted]');
    expect(hit.text).not.toContain('FAKEfixtureKEY');
    expect((await build()).search('FAKEfixtureKEY000111222333')).toEqual([]);
  });

  test('respects allow and block lists', async () => {
    const projects = async (o: Partial<typeof cfg>) =>
      [...new Set((await build(o)).search('pelican').map((s) => s.project))].sort();
    expect(await projects({})).toEqual(['billing-app', 'seo-site']);
    expect(await projects({ allowProjects: ['seo-site'] })).toEqual(['seo-site']);
    expect(await projects({ blockProjects: ['SEO'] })).toEqual(['billing-app']);
    expect(await projects({ allowProjects: ['C--work-seo-site'], blockProjects: ['seo'] })).toEqual([]);
  });

  test('survives corrupt lines and a 5 MB line', async () => {
    const root = tempRoot([
      '{not json',
      'null',
      '[1,2]',
      '{"type":"user","message":{"content":[null,{"type":"text"}]}}',
      user(`hugeline ${'x'.repeat(5 * 1024 * 1024)}`),
      user('survivor after the junk'),
      '{"type":"assistant","mess',
    ]);
    const index = await build({}, root);
    expect(index.search('survivor')).toHaveLength(1);
    expect(index.search('hugeline')).toEqual([]);
  });

  test('keeps records containing raw U+2028 and CRLF line endings', async () => {
    const root = tempRoot([user('before \u2028 narwhal after') + '\r', user('second line') + '\r']);
    const index = await build({}, root);
    expect(index.search('narwhal')).toHaveLength(1);
  });

  test('snippets are at most 500 characters and contain the match', async () => {
    const root = tempRoot([user(`${'filler words here '.repeat(100)} needlematch ${'more text '.repeat(100)}`)]);
    const [hit] = (await build({}, root)).search('needlematch');
    expect(hit.text.length).toBeLessThanOrEqual(500);
    expect(hit.text).toContain('needlematch');
  });

  test('redacts before chunking so a secret on a chunk boundary cannot leak', async () => {
    const lines = Array.from({ length: 40 }, (_, i) =>
      user(`boundary ${'a '.repeat(380 + i)}password="zq ${'leakpart '.repeat(8)}"`),
    );
    const results = (await build({}, tempRoot(lines))).search('leakpart boundary', 100);
    expect(results.length).toBeGreaterThan(0);
    for (const r of results) expect(r.text).not.toContain('leakpart');
  });

  test('honours k, picks up changes on refresh, tolerates a missing root', async () => {
    const root = tempRoot([user('otter one')]);
    const index = await build({}, root);
    writeFileSync(path.join(root, 'C--tmp-proj', 's.jsonl'), [user('otter one'), user('badger two')].join('\n'));
    await index.refresh();
    expect(index.search('badger')).toHaveLength(1);
    expect(index.search('pelican otter', 0)).toEqual([]);
    expect(index.search('the and of')).toEqual([]);
    expect((await build({}, path.join(root, 'nope'))).search('otter')).toEqual([]);
  });
});
