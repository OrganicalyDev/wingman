# Wingman — invisible AI meeting assistant for Windows (design)

Date: 2026-12-29 · Status: draft, awaiting approval

## Intent and why

The user runs meetings/calls for Organicaly and wants a Cluely-style personal
meeting assistant on their Windows 11 machine: it listens to the call, shows a
live transcript, and on demand gives AI answers in a floating overlay that is
**invisible to screen sharing**. Questions about their actual work should be
answered from their recent Claude Code sessions; everything else (SEO, general
business, anything) should be answered as a smart general assistant — "never
left without an AI". They have ~$100/mo of Anthropic API credits and ~$100/mo
of OpenAI API credits to spend.

## Goals

1. Live transcription of the call: what others say (system audio) and what the
   user says (mic), labeled "Them" / "You".
2. On-demand AI help via global hotkey, streamed into the overlay in seconds:
   - answer the question just asked in the call, or
   - answer a question the user types.
3. Grounding in the user's recent Claude Code sessions when the question is
   about their work; general knowledge + optional web search otherwise.
4. Overlay excluded from screen capture (Zoom/Meet/Teams/OBS) while remaining
   visible and usable on the user's own monitor.
5. Post-meeting markdown notes: transcript, summary, action items, saved locally.
6. Everything local except the two API calls (OpenAI STT, Anthropic answers).
   No accounts, no telemetry, no server.

## Non-goals (v1)

- Proactive/unprompted suggestions (Cluely-style auto-popups). V1 answers only
  when asked via hotkey or typed question. Keeps cost and distraction down;
  can be added later.
- macOS/Linux support. Windows 10 2004+ only (required for the capture-exclusion flag).
- Meeting-bot joining (no fake participant); this is purely local audio capture.
- Multi-monitor overlay cloning; overlay lives on one screen, movable by hotkey.

## Anti-goals

- No anti-detection beyond the capture-exclusion window flag: no process-name
  hiding, no log evasion, no proctoring-software evasion. (Cluely sells those;
  we deliberately do not build them.)
- Never auto-speaks or types into the meeting. Output is for the user's eyes only.
- No uploading of Claude session contents anywhere except as context inside
  Anthropic API calls.

## Constraints

- Windows 11, single developer machine. Must coexist with Zoom/Meet/Teams
  running simultaneously (so transcription must be cloud, not local GPU).
- Budget: ≤ $100/mo each on OpenAI and Anthropic. STT is the always-on cost:
  OpenAI `gpt-4o-mini-transcribe` realtime (~$0.003/audio-min/stream ⇒ two
  streams ≈ $0.36/hr of meeting). Claude calls are on-demand.
- API keys supplied by the user, stored locally (Electron `safeStorage`,
  encrypted at rest; `.env` supported for dev).
- Consent: the user is responsible for complying with recording/consent rules
  on their calls. The app shows a small "listening" indicator to the user and
  has a one-key mute (stops capture instantly).

## Approaches considered

1. **Electron + cloud STT (chosen).** `setContentProtection(true)` maps to the
   Windows `WDA_EXCLUDEFROMCAPTURE` display affinity — the exact mechanism
   Cluely and its open-source clones use; system-audio loopback capture is
   built into Electron's display-media handler (`audio: 'loopback'`), so no
   virtual audio cable. Trade-off: ~200MB RAM. Fastest, most proven path.
2. **Tauri/native Rust.** Lighter, but hand-rolled WASAPI loopback + window
   affinity + WebView quirks ≈ 3× the build time for no feature gain. Rejected.
3. **Local Whisper STT.** Free, but competes for CPU/GPU with the live call on
   the same machine, adds latency, and saves only ~$0.40/hr. Rejected.

User handed the how to the builder; picks below are the builder's calls.

## Decisions (the how)

### Stack
- Electron (current stable) + TypeScript. Main process: audio session control,
  hotkeys, API clients, session indexing, notes writing. Renderer: the overlay
  UI (plain TS/DOM, no framework; esbuild for bundling). npm scripts; packaged
  later with electron-builder if the user wants an installer (v1 runs via
  `npm start`).

### Meeting lifecycle (builder's call)
- The app launches **idle**: overlay bar visible, no audio captured, nothing
  sent anywhere. A **Start meeting** button (or Ctrl+Alt+R) begins capture and
  creates `meetings/<date>-<time>/`; **End meeting** stops capture, writes
  notes, and returns to idle. Multiple meetings per app run.
- Rationale: always-on capture would transcribe ~8h/day of ambient audio
  (~$60/mo of STT burned outside meetings) and ship room audio to OpenAI all
  day. Per-meeting capture keeps cost and privacy sane.
- "Never left without an AI" still holds while idle: the typed-question box
  (Ctrl+Alt+Space) works anytime — without transcript context, it's simply a
  general Claude ask with the session-search and web-search tools available.

### Overlay window
- Frameless, transparent, always-on-top (`screen-saver` level), `skipTaskbar`,
  `setContentProtection(true)` from creation. Default: slim horizontal bar
  (~720×56px) top-center; expands downward to a panel (~720×420px) when a
  transcript/answer is shown.
- No tray icon and no taskbar button (a full-screen share includes the taskbar;
  the overlay itself is capture-excluded but the taskbar isn't). Quit via
  hotkey or the overlay's ✕.
- Bar contents: listening indicator + elapsed time, live caption line (last
  utterance), buttons: Ask (✦), Transcript, Notes, Settings, Hide, Quit.
- Panel: scrollable transcript view and answer view (streamed markdown),
  cost-so-far estimate in the footer.

### Global hotkeys (all registered via Electron `globalShortcut`)
Electron global shortcuts swallow the key combination system-wide, so defaults
must not collide with the meeting apps themselves (Ctrl+Enter sends chat in
Zoom/Teams, Ctrl+M mutes in some clients). Defaults therefore use Ctrl+Alt
chords (builder's call; all configurable in `config.json`):
- **Ctrl+Alt+Enter** — "help me now": send transcript tail to Claude, stream answer.
- **Ctrl+Alt+S** — same but attach a screenshot of the primary display
  (the overlay auto-excludes itself from its own capture, a free side effect
  of the affinity flag).
- **Ctrl+Alt+Space** — focus the typed-question box.
- **Ctrl+Alt+H** — hide/show overlay instantly.
- **Ctrl+Alt+M** — mute/unmute capture (hard stop of both audio streams).
- **Ctrl+Alt+R** — start/end meeting.
- **Ctrl+Alt+Arrow keys** — nudge/move the overlay; **Ctrl+Alt+Q** — quit.

### Audio & transcription
- "Them": system audio loopback via `session.setDisplayMediaRequestHandler`
  with `audio: 'loopback'` (no video track requested; if Electron requires a
  video track to grant loopback audio, request the screen track and discard it).
- "You": default mic via `getUserMedia`.
- Each stream: AudioWorklet downsamples to 16 kHz mono PCM16, chunks sent over
  its own WebSocket to OpenAI's realtime transcription API
  (`gpt-4o-mini-transcribe`, server-side VAD). Two parallel sessions, deltas
  tagged `them`/`you`, merged into one time-ordered transcript store.
- Reconnect with backoff on socket drop; transcript store appends to
  `meetings/<date>-<time>/transcript.jsonl` as it goes (crash-safe).
- Builder may fall back to `gpt-4o-transcribe` if mini accuracy disappoints;
  config-selectable.
- STT sits behind a small provider interface. With no OpenAI key configured,
  the app still runs (asks, session search, web search, notes from typed
  content) — only live captions are off, with a banner saying why. User's
  OpenAI API credit is unconfirmed as of approval (2026-12-29).

### AI answers (Anthropic)
- `@anthropic-ai/sdk` from the main process. Model: `claude-opus-5-6`
  (default; configurable in config.json). Streaming always. Adaptive thinking
  (omit the `thinking` param), `output_config.effort` configurable, default
  `"low"` for meeting-speed answers. Server-side refusal fallbacks enabled by
  default (`betas: ["server-side-fallback-2026-07-01"]`, `fallbacks: "default"`).
- Request shape per ask: system prompt (user identity: works at Organicaly;
  style: concise, bulleted, answer-first, ≤150 words unless asked) + recent
  transcript window (last ~15 min, capped ~6k tokens) + optional screenshot
  (base64 image block) + the ask ("answer what was just asked" or the typed
  question).
- Tools on every ask, `tool_choice: auto`:
  - `search_claude_sessions` (client tool, `strict: true`): query → top-k
    snippets from the local session index (below). Tool loop runs max 3 rounds.
  - `web_search_20260318` (server tool) — on by default, toggle in settings;
    gives current info for SEO-type questions.
- Each meeting is one conversation (message history kept, so follow-up asks
  have context); history trimmed from the top past ~50k tokens.

### Claude Code session grounding
- Index source: `~/.claude/projects/*/*.jsonl` (Claude Code session transcripts)
  modified in the last 14 days (window configurable).
- At app start + every 10 min: build/refresh an in-memory index. Per session:
  project dir, mtime, summary records if present, user-message texts, and
  assistant text chunks (tool noise stripped). Search = keyword/BM25-ish
  scoring over chunks; returns top 5 snippets (each ≤500 chars) with project
  + date labels. No embeddings in v1 — simple and free; swap-in later if recall
  disappoints.
- The tool description tells Claude: "use when the question concerns the
  user's own projects, code, or recent work at Organicaly."
- **Secret redaction (builder's call):** before any snippet leaves the index,
  strings matching common secret patterns (API keys `sk-…`/`ghp_…`/AWS keys,
  `Bearer` tokens, password/connection-string assignments, long high-entropy
  literals) are masked to `[redacted]`. Claude Code sessions routinely contain
  pasted keys; once sent, they're sent.
- Config supports an optional project allowlist/blocklist; default is all
  projects included (redaction on).

### Notes
- "End meeting" (button or quit while recording) → one Claude call summarizing
  the full transcript → `meetings/<date>-<time>/notes.md`: title, attendees if
  inferable, summary, decisions, action items, followed by the raw transcript.
  Folder lives next to the app (`cluely rip/meetings/`), configurable.

### Config & keys
- `config.json` in the project folder (hotkeys, models, effort, web-search
  toggle, transcript window, notes dir, STT model).
- Keys: `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` from `.env` if present, else
  prompted in the settings panel and stored encrypted via `safeStorage` in
  `userData`. Keys never logged.

### Cost guardrails
- Footer shows live estimate: STT minutes × rate + per-call token usage from
  API responses. Soft warning banner at a configurable monthly estimate
  (default $80) — warns only, never blocks.

## Left to the builder

- Exact overlay styling/theme (dark glassy default), markdown renderer choice.
- Transcript merge details (interim vs final utterances, timestamps).
- Exact system prompt wording and tool descriptions.
- Reconnect/backoff parameters, chunk sizes, audio worklet internals.
- Directory layout, build scripts, packaging.

## Risks

- **Loopback audio API quirks** across Electron versions — mitigated by a
  10-minute spike at build start (step 1 of the plan): prove loopback capture +
  `setContentProtection` on this machine before building the rest.
- **STT realtime API shape drift** — builder verifies current OpenAI realtime
  transcription endpoint/params from the official docs during build, not from
  memory.
- **Screen-share invisibility is per-window-flag**, honored by DWM-based
  capture. Some capture methods (e.g. a phone camera, some driver-level
  recorders) still see the screen physically; the user should verify with
  their actual meeting tool once (test checklist included in the plan).
