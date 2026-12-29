// Decides when the user's own talk has earned a cue-card refresh.

/** Phrases that say "I am presenting now": a cue fires without waiting for the word count. */
const OPENERS =
  /\b(let me (walk|take|talk) you through|here('s| is) (the|my|our) plan|the plan is|what we (changed|built|shipped|did|fixed)|i('ll| will) (walk|take) you through|let me (explain|show you)|so what('s| is) (new|changed)|quick (update|recap) on)\b/i;

export interface CueTrackerOpts {
  /** Words you must say before a routine refresh. */
  minWords?: number;
  /** Shortest time between routine refreshes. */
  minGapMs?: number;
  /** Shortest time between refreshes even for an opener phrase. */
  openerGapMs?: number;
}

const DEFAULTS = { minWords: 25, minGapMs: 40_000, openerGapMs: 10_000 };

/** Feed it each utterance you finish; it says when to refresh the cue card. */
export class CueTracker {
  private readonly opts: Required<CueTrackerOpts>;
  private words = 0;
  private lastFire = Number.NEGATIVE_INFINITY;

  constructor(opts: CueTrackerOpts = {}) {
    this.opts = { ...DEFAULTS, ...opts };
  }

  /** A new meeting starts from silence. */
  reset(): void {
    this.words = 0;
    this.lastFire = Number.NEGATIVE_INFINITY;
  }

  /** True when a cue refresh should fire now. */
  onYouFinal(text: string, now: number): boolean {
    this.words += text.split(/\s+/).filter(Boolean).length;
    const since = now - this.lastFire;
    if (since < this.opts.openerGapMs) return false;
    const due = OPENERS.test(text) || (this.words >= this.opts.minWords && since >= this.opts.minGapMs);
    if (!due) return false;
    this.words = 0;
    this.lastFire = now;
    return true;
  }
}
