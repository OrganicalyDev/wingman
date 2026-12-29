/**
 * API keys, main process only: never log them or send them to the renderer.
 * Each key comes from the environment (or .env) first, else from a file
 * encrypted with Electron's safeStorage. Importing this needs no Electron app.
 */
import { config as loadEnv } from 'dotenv';
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export interface Keys {
  anthropic?: string;
  openai?: string;
}

export interface KeyStore {
  file: string;
  encryptString(plain: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

/** Overrides for tests; the app passes nothing. */
export interface KeyDeps {
  env?: NodeJS.ProcessEnv;
  envPath?: string;
  store?: KeyStore;
}

// Both src/main (tests) and dist/main (bundle) sit two levels below the root.
const ENV_PATH = path.resolve(__dirname, '../../.env');

/** Undefined outside Electron, before the app is ready, or without OS encryption. */
function electronStore(): KeyStore | undefined {
  try {
    // Required lazily: outside Electron this module has no app or safeStorage.
    const { app, safeStorage } = require('electron') as typeof import('electron');
    if (!app?.isReady() || !safeStorage.isEncryptionAvailable()) return undefined;
    return {
      file: path.join(app.getPath('userData'), 'keys.bin'),
      encryptString: (plain) => safeStorage.encryptString(plain),
      decryptString: (encrypted) => safeStorage.decryptString(encrypted),
    };
  } catch {
    return undefined;
  }
}

function readStored(store: KeyStore | undefined): Keys {
  if (!store) return {};
  try {
    return JSON.parse(store.decryptString(readFileSync(store.file))) as Keys;
  } catch {
    return {}; // Missing, or written under another Windows account.
  }
}

/** True when keys were saved but cannot be read back. */
export function storedKeysUnreadable(deps: KeyDeps = {}): boolean {
  const store = deps.store ?? electronStore();
  if (!store || !existsSync(store.file)) return false;
  try {
    JSON.parse(store.decryptString(readFileSync(store.file)));
    return false;
  } catch {
    return true;
  }
}

/** Without the empty entries. */
const present = (keys: Keys): Keys =>
  Object.fromEntries(Object.entries(keys).filter(([, value]) => typeof value === 'string' && value !== ''));

export function getKeys(deps: KeyDeps = {}): Keys {
  const env = deps.env ?? process.env;
  loadEnv({ path: deps.envPath ?? ENV_PATH, processEnv: env as Record<string, string>, quiet: true });
  return {
    ...present(readStored(deps.store ?? electronStore())),
    ...present({ anthropic: env.ANTHROPIC_API_KEY, openai: env.OPENAI_API_KEY }),
  };
}

/** For the settings UI. Keys not named are kept; an empty string removes one. */
export function setKeys(keys: Keys, deps: KeyDeps = {}): void {
  const store = deps.store ?? electronStore();
  if (!store) throw new Error('Secure storage is unavailable, so keys were not saved');
  // Overwriting would destroy any key not named here, so keep a copy of what we cannot read.
  if (storedKeysUnreadable({ store })) copyFileSync(store.file, `${store.file}.bak`);
  writeFileSync(store.file, store.encryptString(JSON.stringify(present({ ...readStored(store), ...keys }))));
}
