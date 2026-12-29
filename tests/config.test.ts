import { expect, test } from 'vitest';
import { mergeConfig } from '../src/main/config';

test('defaults apply when config.json keys are missing', () => {
  const cfg = mergeConfig({});            // exported helper used by loadConfig
  expect(cfg.anthropicModel).toBe('claude-opus-5-6');
  expect(cfg.effort).toBe('low');
  expect(cfg.hotkeys.ask).toBe('Ctrl+Alt+Enter');
});

test('user values override defaults', () => {
  expect(mergeConfig({ effort: 'high' }).effort).toBe('high');
});

test('nested objects merge key by key, keeping unspecified defaults', () => {
  const cfg = mergeConfig({
    hotkeys: { ask: 'Ctrl+Alt+A' },
    sessionIndex: { days: 3 } as ReturnType<typeof mergeConfig>['sessionIndex'],
  });
  expect(cfg.hotkeys.ask).toBe('Ctrl+Alt+A');
  expect(cfg.hotkeys.mute).toBe('Ctrl+Alt+M');
  expect(cfg.sessionIndex).toEqual({ days: 3, allowProjects: [], blockProjects: [] });
});

test('merging does not mutate the built-in defaults', () => {
  mergeConfig({}).sessionIndex.blockProjects.push('leak');
  mergeConfig({}).hotkeys.ask = 'leak';
  expect(mergeConfig({}).sessionIndex.blockProjects).toEqual([]);
  expect(mergeConfig({}).hotkeys.ask).toBe('Ctrl+Alt+Enter');
});
