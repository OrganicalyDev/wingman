import { afterEach, beforeEach, expect, test } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { getKeys, setKeys, storedKeysUnreadable, type KeyDeps } from '../src/main/keys';

let dir: string;
let deps: KeyDeps;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'keys-'));
  deps = {
    env: {},
    envPath: path.join(dir, '.env'),
    store: {
      file: path.join(dir, 'keys.bin'),
      // Reversed text stands in for OS encryption.
      encryptString: (s) => Buffer.from([...s].reverse().join(''), 'utf8'),
      decryptString: (b) => [...b.toString('utf8')].reverse().join(''),
    },
  };
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

test('no sources means no keys, and importing needs no electron app', () => {
  expect(getKeys({ env: {}, envPath: path.join(dir, 'missing') })).toEqual({});
  expect(getKeys()).toBeTypeOf('object');
});

test('stored keys are encrypted and read back', () => {
  setKeys({ anthropic: 'test-anthropic', openai: 'test-openai' }, deps);
  expect(readFileSync(deps.store!.file, 'utf8')).not.toContain('test-anthropic');
  expect(getKeys(deps)).toEqual({ anthropic: 'test-anthropic', openai: 'test-openai' });
});

test('.env and environment win over the stored file, per key', () => {
  setKeys({ anthropic: 'stored-a', openai: 'stored-o' }, deps);
  writeFileSync(deps.envPath!, 'ANTHROPIC_API_KEY=from-dotenv\n');
  expect(getKeys(deps)).toEqual({ anthropic: 'from-dotenv', openai: 'stored-o' });
});

test('setting one key keeps the other; an empty string removes a key', () => {
  setKeys({ anthropic: 'a' }, deps);
  setKeys({ openai: 'o' }, deps);
  expect(getKeys(deps)).toEqual({ anthropic: 'a', openai: 'o' });
  setKeys({ anthropic: '' }, deps);
  expect(getKeys(deps)).toEqual({ openai: 'o' });
});

test('an unreadable key file is ignored', () => {
  writeFileSync(deps.store!.file, 'garbage');
  expect(getKeys(deps)).toEqual({});
});

test('setKeys refuses to write when secure storage is unavailable', () => {
  expect(() => setKeys({ openai: 'o' }, { env: {}, envPath: deps.envPath })).toThrow(/secure storage/i);
  expect(existsSync(deps.store!.file)).toBe(false);
});

test('an unreadable key file is reported, and backed up before being overwritten', () => {
  expect(storedKeysUnreadable(deps)).toBe(false);
  writeFileSync(deps.store!.file, 'garbage');
  expect(storedKeysUnreadable(deps)).toBe(true);
  setKeys({ openai: 'o' }, deps);
  expect(readFileSync(`${deps.store!.file}.bak`, 'utf8')).toBe('garbage');
  expect(getKeys(deps)).toEqual({ openai: 'o' });
  expect(storedKeysUnreadable(deps)).toBe(false);
});
