# Wingman

A personal meeting assistant for Windows: a small always-on-top overlay that transcribes your call, and on demand streams a Claude answer. Questions about your own work are answered from your recent Claude Code sessions; anything else (SEO, business, code) is answered as a general assistant, with web search when it helps.

The overlay is excluded from screen capture (Windows 10 version 2004 or later), so people you share your screen with should not see it. Test this once with your own meeting tool before you rely on it (see the checklist at the end). It is not hidden from a camera pointed at your monitor, and it does not hide its process from anything.

## Setup

You need Windows 10 2004+ or Windows 11, and Node.js.

```
npm install
npm start
```

A bar appears at the top of the screen. There is no tray icon or taskbar button. Starting Wingman again brings a hidden overlay back.

### Keys

| Key | Needed for |
|---|---|
| `ANTHROPIC_API_KEY` | Answers and meeting notes. **Not needed if the `ant` CLI is signed in** (`ant auth login`): Wingman uses that sign-in. |
| `OPENAI_API_KEY` | Live captions only. Without it the app shows "captions off" and everything else works. |

Add them in either of two ways:

- **Settings** (button on the bar): paste the key and press **Save keys**. It is stored encrypted for your Windows account. A new OpenAI key takes effect at the next meeting.
- **`.env`** file in the project root, one `NAME=value` per line. A key from the environment or `.env` wins over one saved in Settings. `.env` is gitignored.

The keys must have API credit. An API key from platform.openai.com is billed separately from a ChatGPT subscription.

## Using it

1. Press **Start** (or Ctrl+Alt+R) when the call begins. Audio is captured only from now until you end the meeting.
2. Ask for help with Ctrl+Alt+Enter, or type a question. Typing works without a meeting too.
3. With captions on, Wingman also answers by itself: when the other side asks a question, the answer appears, written to be said out loud. Turn **Auto-answer** off in Settings if you'd rather ask by hand.
   And while *you* talk — walking someone through a plan, describing what changed — a **cue card** above the answer fills with the specifics that back you up (what actually shipped, from your Claude Code sessions; dates; numbers; what to mention next). It refreshes as you keep talking, at most every ~40 seconds, and opener phrases like "let me walk you through…" refresh it at once. The cue card and the Q&A are separate: a question from the other side streams in below without touching your cues.
4. Press **End** (or Ctrl+Alt+R). Notes are written to `meetings/<date>-<time>/notes.md`, next to `transcript.jsonl` — and the **Notes** tab shows every past meeting right in the overlay. Deleting one there (✕, then Sure?) moves its folder to the Recycle Bin, so a slip is recoverable.

Drag the bar (or the tab row) anywhere that isn't a button to move the overlay; Ctrl+Alt+arrows nudge it too.

### Hotkeys

These work while another app has focus.

| Keys | Action |
|---|---|
| Ctrl+Alt+Enter | Answer what was just asked in the call |
| Ctrl+Alt+S | The same, with a screenshot of the primary display |
| Ctrl+Alt+K | Type a question |
| Ctrl+Alt+H | Hide or show the overlay |
| Ctrl+Alt+M | Mute or unmute capture |
| Ctrl+Alt+R | Start or end a meeting |
| Ctrl+Alt+Q | Quit (during a meeting, notes are saved first; press again to leave at once) |
| Ctrl+Alt+arrows | Move the overlay |

If another program already owns one of these, a banner names it; change it in `config.json`.

## config.json

In the project root. Restart Wingman after editing it.

| Setting | Default | Meaning |
|---|---|---|
| `hotkeys` | see above | One entry per action |
| `anthropicModel` | `claude-opus-5-6` | Model for answers and notes |
| `effort` | `low` | `low`, `medium` or `high`. Higher is slower and costs more |
| `sttModel` | `gpt-4o-mini-transcribe` | Caption model. **Deprecated by OpenAI, with shutdown on 2027-02-26.** Its successors need a change to how Wingman detects the end of a sentence, not only a new name here |
| `webSearch` | `true` | Also a checkbox in Settings, which rewrites this file |
| `autoAnswer` | `true` | Answer a question from the other side as soon as captions catch it. Also a checkbox in Settings |
| `cueCards` | `true` | While you talk, keep a card of supporting specifics above the Q&A. Also a checkbox in Settings |
| `transcriptWindowMinutes` | `15` | How much recent transcript goes with an ask |
| `notesDir` | `meetings` | Where meeting folders go; a relative path starts at the project root |
| `sessionIndex.days` | `14` | How far back to read Claude Code sessions |
| `sessionIndex.allowProjects` | `[]` | If not empty, only these projects are searched (exact folder or project name) |
| `sessionIndex.blockProjects` | `[]` | Never searched. Matches any part of a project name or path |
| `monthlyBudgetWarnUsd` | `80` | Warns when **this run's** estimate reaches it, and again at every further $20. It does not add up across runs or a month |

## Cost

- Live captions: about $0.36 per hour of meeting (both audio streams). Muted time is free.
- Each ask: roughly $0.03 to $0.15. Screenshots, session searches and web search push it up. Asks also get dearer through a long meeting, because the earlier conversation goes with each one: up to about 50,000 tokens, roughly $0.20 of input, sent again for every tool round. A late ask can cost well over $0.15.
- Auto-answer runs one such ask per question the other side asks, so a question-heavy hour adds up; turn it off in Settings if that bothers you.
- Cue cards run one more ask per refresh (at most one per ~40 seconds while you are talking). An hour of solid presenting might add $1–3. Also a Settings toggle.
- Notes: one more Claude call per meeting that has a transcript.

The figure in the panel footer is an estimate for the current run. It leaves out web search fees and the notes call. Check your Anthropic and OpenAI consoles for real spend and set spend limits there.

## Privacy

- Audio is captured only during a meeting. Mute stops both the microphone and system audio.
- With an OpenAI key, meeting audio is sent to OpenAI for transcription. Without one, it goes nowhere.
- An ask sends Anthropic your question, the recent transcript, the screenshot if you asked for one, and any session excerpts Claude searched for. Notes send the meeting transcript. With web search on, Claude also searches the web on your behalf. Later asks also send the earlier questions and answers (which can hold details from your sessions), the last lines of the transcript as they stood at each earlier ask, and the latest screenshot again, until you start a new meeting or quit. Ending a meeting does not clear them.
- Session excerpts have secrets (API keys, tokens, passwords) redacted before they leave the machine. This is pattern matching and can miss unusual forms. Use `blockProjects` for anything that must never be sent.
- Transcripts, questions and screenshots are **not** redacted.
- Everything else stays on your machine. Apart from the OpenAI and Anthropic API calls, Wingman sends nothing: no accounts, no telemetry, no server. Meeting folders are plain unencrypted files.

## Consent

You are responsible for following the recording and consent rules that apply to your calls. Many places require you to tell the other participants, or get their agreement, before a call is transcribed.

## Troubleshooting

- While Claude works, the answer page says what it is doing ("Searching the web…", "Searching your Claude Code sessions…", "Reading what it found…"). If an answer sends nothing for a whole minute it is cut off with a message — ask again.
- The packaged app writes a log to `%APPDATA%\Wingman\wingman.log` (rotated at 1 MB). When something dies quietly, look there.

## First-run checklist (human)

These need a real person and have not been verified by the automated pass.

- [ ] In a real Google Meet or Zoom call, share your screen and check from a second device or account that the overlay is invisible.
- [ ] After adding an OpenAI key, live captions label You and Them correctly.
- [ ] During a real call, Ctrl+Alt+Enter answers the last question asked aloud.
- [ ] When the other side asks a question, an answer appears on its own within a few seconds, phrased so you can read it out.
- [ ] Say "let me walk you through what we changed" and keep talking: a cue card appears with real specifics from your sessions, and it survives a question being answered below it.
- [ ] Drag the bar to another corner; it moves and stays put.
- [ ] Mute during a call: the last sentence you said before muting still appears.
- [ ] Press Alt-Tab and check by eye that Wingman is not listed.
- [ ] Type into the ask box by hand.
- [ ] Ask a work question and get an answer from a recent Claude session.
- [ ] Ask an SEO question that needs web search.
- [ ] After a real meeting, `notes.md` is complete.
- [ ] During a call longer than 25 minutes, no spurious "captions problem" warning appears (session renewal should be silent).
- [ ] Unplugging the microphone mid-meeting shows a capture problem banner and the app keeps running.

## Development

```
npm test
npm run typecheck
npm run build
```

`scripts/capture-test.ps1` saves a screen capture to `capture.png`; with Wingman running, the overlay must be missing from it. `npm start -- --debug-audio` also writes the captured audio to `debug-*.wav` files. Delete them afterwards.

## Package as a Windows app

```
npm run package
```

This writes a portable `release/Wingman-<version>.exe` — a single file, no installer; double-click to run. The packaged app keeps its settings in `%APPDATA%\Wingman\config.json` and writes meeting notes to `Documents\Wingman\meetings\` (a checkout uses the project folder for both). The exe is unsigned, so the first launch may show a SmartScreen prompt — choose "More info → Run anyway".
