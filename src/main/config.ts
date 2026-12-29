import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export interface Config {
  hotkeys: Record<string, string>;
  anthropicModel: string;
  effort: 'low' | 'medium' | 'high';
  sttModel: string;
  webSearch: boolean;
  /** Answer a question from the other side as soon as the captions catch it. */
  autoAnswer: boolean;
  /** While you talk, keep a cue card of supporting specifics beside the Q&A. */
  cueCards: boolean;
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
    type: 'Ctrl+Alt+K',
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
  autoAnswer: true,
  cueCards: true,
  transcriptWindowMinutes: 15,
  notesDir: 'meetings',
  sessionIndex: { days: 14, allowProjects: [], blockProjects: [] },
  monthlyBudgetWarnUsd: 80,
};

// Both src/main (tests) and dist/main (bundle) sit two levels below the root.
// A packaged app passes its own writable path instead; this default only fits a checkout.
export const defaultConfigPath = path.resolve(__dirname, '../../config.json');

export function mergeConfig(partial: Partial<Config>): Config {
  const defaults = structuredClone(DEFAULTS);
  return {
    ...defaults,
    ...partial,
    hotkeys: { ...defaults.hotkeys, ...partial.hotkeys },
    sessionIndex: { ...defaults.sessionIndex, ...partial.sessionIndex },
  };
}

// Windows editors may save a BOM, which JSON.parse rejects.
const readPartial = (file: string): Partial<Config> =>
  existsSync(file) ? JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) : {};

export function loadConfig(file: string = defaultConfigPath): Config {
  return mergeConfig(readPartial(file));
}

/** Writes the settings-panel toggles back, leaving the other settings as they are. */
export function saveToggles(
  update: Partial<Pick<Config, 'webSearch' | 'autoAnswer' | 'cueCards'>>,
  file: string = defaultConfigPath,
): void {
  writeFileSync(file, `${JSON.stringify({ ...readPartial(file), ...update }, null, 2)}\n`);
}

export function saveWebSearch(webSearch: boolean, file: string = defaultConfigPath): void {
  saveToggles({ webSearch }, file);
}
