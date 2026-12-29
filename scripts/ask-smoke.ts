// Live check of the answer engine: npx tsx scripts/ask-smoke.ts "What did I work on recently?"
// Uses ANTHROPIC_API_KEY (environment or .env), else the `ant` CLI sign-in.
import { homedir } from 'node:os';
import path from 'node:path';
import { AnswerEngine } from '../src/main/claude/engine';
import { loadConfig } from '../src/main/config';
import { CostMeter } from '../src/main/cost';
import { getKeys } from '../src/main/keys';
import { SessionIndex } from '../src/main/sessions/indexer';
import { TranscriptStore } from '../src/main/transcript';

async function main(): Promise<void> {
  const question = process.argv[2] ?? 'What did I work on recently?';
  const cfg = loadConfig();
  const index = new SessionIndex(path.join(homedir(), '.claude', 'projects'), cfg.sessionIndex);
  await index.refresh();
  const engine = new AnswerEngine({ cfg, keys: getKeys(), index, transcript: new TranscriptStore() });
  const cost = new CostMeter();

  console.log(`model ${cfg.anthropicModel}, effort ${cfg.effort}: ${question}\n`);
  for await (const event of engine.ask({ mode: 'typed', question })) {
    if (event.type === 'text') process.stdout.write(event.delta);
    else if (event.type === 'usage') cost.addClaude(event.inputTokens, event.outputTokens, cfg.anthropicModel);
    else {
      console.error(`\nask smoke failed: ${event.message}`);
      process.exitCode = 1;
    }
  }
  console.log(`\n\nestimated cost $${cost.totalUsd().toFixed(4)}`);
}

main().catch((error: Error) => {
  console.error(`ask smoke failed: ${error.message}`);
  process.exitCode = 1;
});
