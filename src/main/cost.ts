/** Running estimate of API spend, for the footer and the budget warning. */

const STT_USD_PER_MINUTE = 0.003; // per audio stream

// USD per million tokens: [input, output].
const CLAUDE_USD_PER_MTOK: Record<string, [number, number]> = {
  'claude-opus-5-6': [4, 20],
  'claude-opus-5-5': [4, 20],
  'claude-opus-5': [5, 25],
  'claude-opus-4-8': [5, 25],
  'claude-sonnet-5-6': [2, 10],
  'claude-sonnet-5-5': [2, 10],
  'claude-haiku-5-5': [0.1, 0.5],
  'claude-fable-5-2': [8, 40],
  'claude-fable-5-1': [10, 50],
};

export class CostMeter {
  private usd = 0;

  /** Seconds of audio sent on one stream; two streams are two calls. */
  addStt(seconds: number): void {
    this.usd += (seconds / 60) * STT_USD_PER_MINUTE;
  }

  addClaude(inTok: number, outTok: number, model: string): void {
    const [input, output] = CLAUDE_USD_PER_MTOK[model] ?? CLAUDE_USD_PER_MTOK['claude-opus-5-6'];
    this.usd += (inTok * input + outTok * output) / 1_000_000;
  }

  totalUsd(): number {
    return this.usd;
  }
}
