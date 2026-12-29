import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

export interface Config {
  hotkeys: Record<string, string>;
  anthropicModel: string;
  effort: 'low' | 'medium' | 'high';
  sttModel: string;
  webSearch: boolean;
  transcriptWindowMinutes: number;
  /** Relative paths are relative to the project root. */
  notesDir: string;
  sessionIndex: { days: number; allowProjects: string[]; blockProjects: string[] };
  monthlyBudgetWarnUsd: number;
}

const DEFAULTS: Config = {
  hotkeys: {
    ask: 'Ctrl+Alt+Enter',
    askWithScreen: 'Ctrl+Alt+S',
    type: 'Ctrl+Alt+Space',
    hide: 'Ctrl+Alt+H',
    mute: 'Ctrl+Alt+M',
    meeting: 'Ctrl+Alt+R',
    quit: 'Ctrl+Alt+Q',
    moveUp: 'Ctrl+Alt+Up',
    moveDown: 'Ctrl+Alt+Down',
    moveLeft: 'Ctrl+Alt+Left',
    moveRight: 'Ctrl+Alt+Right',
  },
  anthropicModel: 'claude-opus-5-6',
  effort: 'low',
  sttModel: 'gpt-4o-mini-transcribe',
  webSearch: true,
  transcriptWindowMinutes: 15,
  notesDir: 'meetings',
  sessionIndex: { days: 14, allowProjects: [], blockProjects: [] },
  monthlyBudgetWarnUsd: 80,
};

// Both src/main (tests) and dist/main (bundle) sit two levels below the root.
const CONFIG_PATH = path.resolve(__dirname, '../../config.json');

export function mergeConfig(partial: Partial<Config>): Config {
  const defaults = structuredClone(DEFAULTS);
  return {
    ...defaults,
    ...partial,
    hotkeys: { ...defaults.hotkeys, ...partial.hotkeys },
    sessionIndex: { ...defaults.sessionIndex, ...partial.sessionIndex },
  };
}

export function loadConfig(): Config {
  if (!existsSync(CONFIG_PATH)) return mergeConfig({});
  // Windows editors may save a BOM, which JSON.parse rejects.
  return mergeConfig(JSON.parse(readFileSync(CONFIG_PATH, 'utf8').replace(/^\uFEFF/, '')));
}
