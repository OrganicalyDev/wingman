import { globalShortcut } from 'electron';
import type { Config } from './config';

const NAMES = [
  'ask',
  'askWithScreen',
  'type',
  'hide',
  'mute',
  'meeting',
  'quit',
  'moveUp',
  'moveDown',
  'moveLeft',
  'moveRight',
] as const;

export type HotkeyActions = Record<(typeof NAMES)[number], () => void>;

type Shortcuts = { register(accelerator: string, callback: () => void): boolean };

/** Registers every configured chord. Those that cannot be had are reported in one warning. */
export function registerHotkeys(
  cfg: Pick<Config, 'hotkeys'>,
  actions: HotkeyActions,
  warn: (text: string) => void,
  shortcuts: Shortcuts = globalShortcut,
): void {
  const failed: string[] = [];
  for (const name of NAMES) {
    const chord = cfg.hotkeys[name];
    if (!chord) continue;
    let registered = false;
    try {
      registered = shortcuts.register(chord, actions[name]);
    } catch {
      // An accelerator Electron cannot parse.
    }
    if (!registered) failed.push(chord);
  }
  if (failed.length > 0) warn(`hotkey ${failed.join(', ')} in use`);
}
