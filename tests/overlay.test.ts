// The overlay script against a minimal stand-in for the DOM, just enough for banners and state.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('../src/renderer/audio', () => ({ startCapture: vi.fn(), stopCapture: vi.fn() }));
vi.mock('../src/renderer/markdown', () => ({ renderMarkdown: (s: string) => s }));

class FakeElement {
  children: FakeElement[] = [];
  parent?: FakeElement;
  className = '';
  hidden = false;
  dataset = {};
  private text = '';
  private attributes = new Map<string, string>();
  classList = {
    contains: (name: string) => this.className.split(' ').includes(name),
    add: () => {},
    remove: () => {},
    toggle: () => {},
  };
  constructor(readonly tag = 'div') {}
  get textContent(): string {
    return this.text + this.children.map((c) => c.textContent).join('');
  }
  set textContent(value: string) {
    this.text = value;
    this.children = [];
  }
  get childElementCount() {
    return this.children.length;
  }
  get firstElementChild() {
    return this.children[0] ?? null;
  }
  append(...items: FakeElement[]) {
    for (const item of items) item.parent = this;
    this.children.push(...items);
  }
  replaceChildren(...items: FakeElement[]) {
    this.children = [];
    this.append(...items);
  }
  remove() {
    if (this.parent) this.parent.children = this.parent.children.filter((c) => c !== this);
  }
  querySelector(tag: string) {
    return this.children.find((c) => c.tag === tag) ?? null;
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }
  removeAttribute(name: string) {
    this.attributes.delete(name);
  }
  getAttribute(name: string) {
    return this.attributes.get(name) ?? null;
  }
  addEventListener() {}
}

let elements: Map<string, FakeElement>;
let listeners: Map<string, (payload: unknown) => void>;

const element = (id: string) => elements.get(id) ?? elements.set(id, new FakeElement()).get(id)!;
const send = (channel: string, payload: unknown) => listeners.get(channel)!(payload);
const banner = (text: string, kind: string) => send('banner', { text, kind });
const banners = () => element('banners').children.map((c) => c.querySelector('span')!.textContent);
const state = (recording: boolean, captions: boolean, muted = false) =>
  send('state', { recording, muted, elapsedSec: 0, captions });

beforeEach(async () => {
  vi.useFakeTimers();
  vi.resetModules();
  elements = new Map();
  listeners = new Map();
  vi.stubGlobal('document', {
    getElementById: element,
    createElement: (tag: string) => new FakeElement(tag),
    querySelectorAll: () => [],
  });
  vi.stubGlobal('window', {
    wingman: { send: () => {}, on: (c: string, l: (payload: unknown) => void) => void listeners.set(c, l) },
  });
  await import('../src/renderer/overlay');
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('at the cap, the oldest info banner goes first, so warnings stay', () => {
  banner('budget', 'warn');
  banner('saved 1', 'info');
  banner('saved 2', 'info');
  banner('broken', 'error');
  expect(banners()).toEqual(['budget', 'saved 2', 'broken']);
  banner('keys', 'warn');
  expect(banners()).toEqual(['budget', 'broken', 'keys']);
});

it('with no info banner left, the oldest warn or error goes', () => {
  for (const text of ['a', 'b', 'c', 'd']) banner(text, 'warn');
  expect(banners()).toEqual(['b', 'c', 'd']);
});

it('an info banner never pushes out a warning', () => {
  for (const text of ['a', 'b', 'c']) banner(text, 'warn');
  banner('saved', 'info');
  expect(banners()).toEqual(['a', 'b', 'c']);
});

it('marks the dot while a recording has no captions', () => {
  const dot = element('dot');
  state(true, false);
  expect(dot.className.split(' ')).toEqual(['dot', 'recording', 'no-captions']);
  expect(dot.getAttribute('aria-label')).toBe('captions off');
  state(true, true);
  expect(dot.classList.contains('no-captions')).toBe(false);
  expect(dot.getAttribute('aria-label')).toBeNull();
  state(true, false, true);
  expect(dot.className.split(' ')).toEqual(['dot', 'muted', 'no-captions']);
  state(false, false);
  expect(dot.classList.contains('no-captions')).toBe(false);
});
