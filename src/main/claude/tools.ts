import type Anthropic from '@anthropic-ai/sdk';
import type { SessionIndex } from '../sessions/indexer';

const SEARCH_TOOL = 'search_claude_sessions';

export function buildTools(webSearch: boolean): Anthropic.Beta.BetaToolUnion[] {
  const tools: Anthropic.Beta.BetaToolUnion[] = [
    {
      name: SEARCH_TOOL,
      description:
        "Keyword search over the user's recent Claude Code sessions. Use when the question concerns the user's " +
        'own projects, code, or recent work at Organicaly. Returns short excerpts with project and date. ' +
        'Query with distinctive words (project, feature, file or client names), not a full sentence.',
      strict: true,
      input_schema: {
        type: 'object',
        properties: { query: { type: 'string' } },
        required: ['query'],
        additionalProperties: false,
      },
    },
  ];
  if (webSearch) tools.push({ type: 'web_search_20260318', name: 'web_search' });
  return tools;
}

/** Runs one client tool call. Snippets arrive from the index already redacted. */
export function runTool(index: SessionIndex, call: Anthropic.Beta.BetaToolUseBlock): Anthropic.Beta.BetaToolResultBlockParam {
  const result = (content: string, is_error?: boolean): Anthropic.Beta.BetaToolResultBlockParam => ({
    type: 'tool_result',
    tool_use_id: call.id,
    content,
    ...(is_error && { is_error }),
  });
  const query = (call.input as { query?: unknown } | null)?.query;
  if (call.name !== SEARCH_TOOL || typeof query !== 'string') return result('Unknown tool or invalid input.', true);
  try {
    const snippets = index.search(query);
    if (snippets.length === 0) return result('No matching sessions.');
    return result(snippets.map((s) => `[${s.project}, ${s.date}]\n${s.text}`).join('\n\n'));
  } catch {
    return result('Session search failed.', true);
  }
}
