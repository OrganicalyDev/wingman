// The overlay: a bar, banners and a panel with Transcript, Answer and Settings tabs.
import type { BannerEvent, KeysUpdate, MainEvents, MeetingEntry } from '../preload';
import { startCapture, stopCapture } from './audio';
import { renderMarkdown } from './markdown';
import { formatMeetingName } from './notes-view';

const BAR_HEIGHT = 56;
const PANEL_HEIGHT = 420;
const BANNER_HEIGHT = 36;
const MAX_BANNERS = 3;
const INFO_MS = 6000;
const HIDE_CONFIRM_MS = 3000;

type Tab = 'transcript' | 'answer' | 'notes' | 'settings';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const { wingman } = window;

const on = <K extends keyof MainEvents>(channel: K, listener: (payload: MainEvents[K]) => void) =>
  wingman.on(channel, (payload) => listener(payload as MainEvents[K]));

const click = (id: string, handler: () => void) => $(id).addEventListener('click', handler);

/** Runs `change`, then keeps the view at the bottom if it was there before. */
function keepBottom(element: HTMLElement, change: () => void): void {
  const atBottom = element.scrollHeight - element.scrollTop - element.clientHeight < 24;
  change();
  if (atBottom) element.scrollTop = element.scrollHeight;
}

// --- panel and window height ---

let openTab: Tab | null = null;

function fitWindow(): void {
  const banners = $('banners').childElementCount;
  wingman.send('set-height', openTab ? PANEL_HEIGHT : BAR_HEIGHT + banners * BANNER_HEIGHT);
}

function show(tab: Tab | null): void {
  openTab = tab;
  $('panel').hidden = !tab;
  for (const name of ['transcript', 'answer', 'notes', 'settings']) $(`page-${name}`).hidden = name !== tab;
  document.querySelectorAll<HTMLElement>('[data-tab]').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
  if (tab === 'transcript') $('transcript').scrollTop = $('transcript').scrollHeight;
  if (tab === 'notes') void showMeetingList();
  fitWindow();
}

document.querySelectorAll<HTMLElement>('[data-tab]').forEach((button) =>
  button.addEventListener('click', () => {
    const tab = button.dataset.tab as Tab;
    // A second click on the bar button closes the panel.
    show(openTab === tab && button.closest('.bar') ? null : tab);
  }),
);
click('collapse', () => show(null));

// --- banners ---

function banner({ text, kind }: BannerEvent): void {
  const list = $('banners');
  [...list.children].find((c) => c.querySelector('span')?.textContent === text)?.remove();
  const item = document.createElement('div');
  item.className = `banner ${kind}`;
  const message = document.createElement('span');
  message.textContent = text;
  const close = document.createElement('button');
  close.type = 'button';
  close.textContent = '✕';
  const dismiss = () => {
    item.remove();
    fitWindow();
  };
  close.addEventListener('click', dismiss);
  item.append(message, close);
  list.append(item);
  // Info banners go first: a warning may be shown only once (the budget, captions off).
  while (list.childElementCount > MAX_BANNERS) {
    ([...list.children].find((c) => c.classList.contains('info')) ?? list.firstElementChild!).remove();
  }
  if (kind === 'info') setTimeout(dismiss, INFO_MS);
  fitWindow();
}
on('banner', banner);

// --- meeting state ---

let clock: ReturnType<typeof setInterval> | undefined;

let wasRecording = false;

on('state', ({ recording, muted, elapsedSec, captions }) => {
  clearInterval(clock);
  // A new meeting starts with an empty transcript; its line ids begin again at 0.
  if (recording && !wasRecording) clearTranscript();
  wasRecording = recording;
  const silent = recording && !captions;
  $('dot').className = `dot ${muted ? 'muted' : recording ? 'recording' : ''}${silent ? ' no-captions' : ''}`;
  // Not `title`: its tooltip would show on a shared screen.
  if (silent) $('dot').setAttribute('aria-label', 'captions off');
  else $('dot').removeAttribute('aria-label');
  $('meeting').textContent = recording ? 'End' : 'Start';
  $('mute').hidden = !recording;
  $('mute').textContent = muted ? 'Unmute' : 'Mute';
  const since = Date.now() - elapsedSec * 1000;
  const tick = () => {
    const seconds = Math.floor((Date.now() - since) / 1000);
    $('timer').textContent = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
  };
  if (!recording) return void ($('timer').textContent = 'idle');
  tick();
  clock = setInterval(tick, 1000);
});

click('meeting', () => wingman.send('meeting-toggle'));
click('mute', () => wingman.send('mute-toggle'));
click('quit', () => wingman.send('quit'));

// --- the notes tab: all past meetings, readable in place ---

/** The meeting open in the viewer, or null while the list is shown. */
let openMeeting: string | null = null;

const emptyLine = (text: string): HTMLElement => {
  const p = document.createElement('p');
  p.className = 'empty';
  p.textContent = text;
  return p;
};

const DELETE_CONFIRM_MS = 3000;

/** First click arms the button ("Sure?"), a second within a few seconds acts. */
function armable(button: HTMLElement, label: string, action: () => void): void {
  let armed: ReturnType<typeof setTimeout> | undefined;
  const disarm = () => {
    clearTimeout(armed);
    armed = undefined;
    button.textContent = label;
    button.classList.remove('armed');
  };
  button.addEventListener('click', (event) => {
    event.stopPropagation();
    if (armed) {
      disarm();
      return action();
    }
    button.textContent = 'Sure?';
    button.classList.add('armed');
    armed = setTimeout(disarm, DELETE_CONFIRM_MS);
  });
}

async function deleteMeeting(name: string): Promise<void> {
  let result: { ok: true } | { error: string };
  try {
    result = await wingman.invoke('meeting-delete', name);
  } catch {
    result = { error: 'Could not delete this meeting.' };
  }
  if ('error' in result) banner({ kind: 'error', text: result.error });
  await showMeetingList();
}

async function showMeetingList(): Promise<void> {
  openMeeting = null;
  $('notes-back').hidden = true;
  $('notes-delete').hidden = true;
  $('notes-title').textContent = 'Meetings';
  const view = $('notes-view');
  let meetings: MeetingEntry[];
  try {
    ({ meetings } = await wingman.invoke('meetings-list'));
  } catch {
    return view.replaceChildren(emptyLine('The meetings folder could not be read.'));
  }
  if (openMeeting !== null) return; // a meeting was opened while the list loaded
  if (!meetings.length) {
    return view.replaceChildren(emptyLine('No meetings yet. Notes land here after your first one.'));
  }
  view.replaceChildren(
    ...meetings.map(({ name, hasNotes }) => {
      const row = document.createElement('div');
      row.className = 'meeting-row';
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'meeting-item';
      const when = document.createElement('span');
      when.textContent = formatMeetingName(name);
      const badge = document.createElement('span');
      badge.className = 'badge';
      badge.textContent = hasNotes ? 'notes' : 'transcript only';
      item.append(when, badge);
      item.addEventListener('click', () => void showMeeting(name));
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'meeting-del';
      del.textContent = '✕';
      del.setAttribute('aria-label', `delete ${name}`);
      armable(del, '✕', () => void deleteMeeting(name));
      row.append(item, del);
      return row;
    }),
  );
  view.scrollTop = 0;
}

async function showMeeting(name: string): Promise<void> {
  openMeeting = name;
  $('notes-back').hidden = false;
  $('notes-delete').hidden = false;
  $('notes-title').textContent = formatMeetingName(name);
  const view = $('notes-view');
  view.replaceChildren(emptyLine('Loading…'));
  let result: { markdown: string } | { error: string };
  try {
    result = await wingman.invoke('meeting-notes', name);
  } catch {
    result = { error: 'This meeting could not be read.' };
  }
  if (openMeeting !== name) return; // the user moved on while the file loaded
  if ('markdown' in result) view.innerHTML = renderMarkdown(result.markdown);
  else view.replaceChildren(emptyLine(result.error));
  view.scrollTop = 0;
}

click('notes-back', () => void showMeetingList());
click('notes-folder', () => wingman.send('open-notes', openMeeting ?? undefined));
armable($('notes-delete'), 'Delete', () => {
  if (openMeeting) void deleteMeeting(openMeeting);
});

// Hiding asks for a second click: a hidden overlay gives no sign that it is still there.
let hideArmed: ReturnType<typeof setTimeout> | undefined;
const disarmHide = () => {
  clearTimeout(hideArmed);
  hideArmed = undefined;
  $('hide').textContent = 'Hide';
  $('hide').classList.remove('armed');
};
click('hide', () => {
  if (hideArmed) {
    disarmHide();
    return wingman.send('hide');
  }
  $('hide').textContent = 'Sure?';
  $('hide').classList.add('armed');
  hideArmed = setTimeout(disarmHide, HIDE_CONFIRM_MS);
});

// --- transcript ---

const lines = new Map<number, HTMLElement>();

function clearTranscript(): void {
  lines.clear();
  const empty = document.createElement('p');
  empty.className = 'empty';
  empty.textContent = 'Nothing transcribed yet.';
  $('transcript').replaceChildren(empty);
  $('caption').textContent = 'Wingman';
}

on('caption', ({ ch, text, id, final }) => {
  const line = `${ch === 'you' ? 'You' : 'Them'}: ${text}`;
  keepBottom($('transcript'), () => {
    let element = lines.get(id);
    if (!element) {
      if (lines.size === 0) $('transcript').replaceChildren();
      element = document.createElement('p');
      lines.set(id, element);
      $('transcript').append(element);
    }
    element.textContent = line;
    element.className = final ? '' : 'interim';
  });
  // The bar follows the newest utterance, not a late correction of an older one.
  if (text && id >= lines.size - 1) $('caption').textContent = line;
});

// --- answers ---

const input = $<HTMLInputElement>('ask-input');
let answer = '';
let render: ReturnType<typeof setTimeout> | undefined;

function renderAnswer(): void {
  clearTimeout(render);
  render = undefined;
  keepBottom($('answer-scroll'), () => ($('answer').innerHTML = renderMarkdown(answer)));
}

on('answer-start', ({ mode, question }) => {
  answer = '';
  $('question').textContent = mode === 'typed' ? question : question ? `They asked: ${question}` : 'Help with the call';
  $('answer').innerHTML = '<p class="empty">Thinking…</p>';
  $('answer-status').hidden = true;
  // Styled, not disabled: a disabled submit button also blocks Enter, and main's refusal would never show.
  $('help-now').classList.add('busy');
  if (mode === 'typed' && input.value.trim() === question) input.value = '';
  show('answer');
});
on('answer-status', ({ message }) => {
  const status = $('answer-status');
  status.textContent = message;
  status.hidden = false;
});
on('answer-delta', ({ delta }) => {
  $('answer-status').hidden = true;
  answer += delta;
  render ??= setTimeout(renderAnswer, 60);
});
on('answer-done', () => {
  $('help-now').classList.remove('busy');
  $('answer-status').hidden = true;
  if (answer) renderAnswer();
  else $('answer').innerHTML = '<p class="empty">No answer.</p>';
});

// --- cue card: its own stream, so it never touches a running answer ---

let cue = '';
let cueRender: ReturnType<typeof setTimeout> | undefined;

/** A refresh with nothing to say keeps the previous card. */
const cueIdle = () => cue.trim() === '' || cue.trim() === '(listening)';

function renderCue(): void {
  clearTimeout(cueRender);
  cueRender = undefined;
  if (cueIdle()) return;
  $('cue-card').hidden = false;
  $('cue').innerHTML = renderMarkdown(cue);
}

on('cue-start', () => {
  cue = '';
  $('cue-live').hidden = false;
});
on('cue-delta', ({ delta }) => {
  cue += delta;
  cueRender ??= setTimeout(renderCue, 120);
});
on('cue-done', () => {
  $('cue-live').hidden = true;
  renderCue();
  // Proactive by design: surface the card when nothing else is on screen, never steal an open tab.
  if (!cueIdle() && openTab === null) show('answer');
});

// Enter submits: a typed question, or with an empty box, help with the call.
$('ask-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const question = input.value.trim();
  wingman.send('ask', question ? { mode: 'typed', question } : { mode: 'transcript' });
});
const focusAsk = () => {
  show('answer');
  input.focus();
};
click('ask', focusAsk);
on('focus-ask', focusAsk);

// --- settings and cost ---

const keyInputs = { anthropic: $<HTMLInputElement>('key-anthropic'), openai: $<HTMLInputElement>('key-openai') };
const webSearch = $<HTMLInputElement>('web-search');
const autoAnswer = $<HTMLInputElement>('auto-answer');
const cueCards = $<HTMLInputElement>('cue-cards');

on('settings', (settings) => {
  for (const name of ['anthropic', 'openai'] as const) {
    const saved = settings[name];
    keyInputs[name].placeholder = saved || 'not set';
    $(`note-${name}`).textContent = settings.fromEnv[name]
      ? 'Set by the environment or .env, which wins over a key saved here.'
      : saved
        ? `Current key: ${saved}`
        : name === 'anthropic'
          ? 'Not set: an `ant auth login` sign-in is used if there is one.'
          : 'Not set: captions are off.';
  }
  webSearch.checked = settings.webSearch;
  autoAnswer.checked = settings.autoAnswer;
  cueCards.checked = settings.cueCards;
  if (settings.openai) {
    for (const item of $('banners').children) {
      if (item.textContent?.startsWith('captions off: no OpenAI key')) item.remove();
    }
    fitWindow();
  }
});

function saveKeys(update: KeysUpdate): void {
  wingman.send('save-keys', update);
  keyInputs.anthropic.value = '';
  keyInputs.openai.value = '';
}
$('settings-form').addEventListener('submit', (event) => {
  event.preventDefault();
  saveKeys({ anthropic: keyInputs.anthropic.value, openai: keyInputs.openai.value });
});
document.querySelectorAll<HTMLElement>('[data-remove]').forEach((button) =>
  button.addEventListener('click', () => {
    const update: KeysUpdate = { anthropic: '', openai: '' };
    update[button.dataset.remove as keyof KeysUpdate] = null;
    saveKeys(update);
  }),
);
webSearch.addEventListener('change', () => wingman.send('set-web-search', webSearch.checked));
autoAnswer.addEventListener('change', () => wingman.send('set-auto-answer', autoAnswer.checked));
cueCards.addEventListener('change', () => wingman.send('set-cue-cards', cueCards.checked));

on('cost', ({ usd }) => {
  $('cost').textContent = `about $${usd.toFixed(3)} this run`;
});

// --- audio capture ---

wingman.on('capture-start', () => {
  startCapture().catch((error: unknown) => {
    console.error('audio capture failed:', error);
    wingman.send('capture-error', error instanceof Error ? error.message : String(error));
  });
});
wingman.on('capture-stop', () => stopCapture());

wingman.send('ui-ready');
