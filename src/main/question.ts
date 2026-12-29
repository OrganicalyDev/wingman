// Decides whether an utterance from the other side is a question worth auto-answering.

/** Conversational tics that end in a question mark without asking anything. */
const FILLERS = new Set([
  'right?',
  'okay?',
  'ok?',
  'yeah?',
  'yes?',
  'no?',
  'really?',
  'you know?',
  'alright?',
  'all right?',
  'got it?',
  'see?',
  'huh?',
  'eh?',
  'you there?',
  'can you hear me?',
  'are you there?',
]);

const INTERROGATIVE =
  /^(what|who|whom|whose|which|when|where|why|how|can|could|would|will|shall|should|do|does|did|is|are|was|were|have|has|had|am|may|might)\b/i;

/**
 * The question in `text`, or null when there is none worth answering.
 * STT writes punctuation, so a missing question mark means no question.
 */
export function detectQuestion(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed.endsWith('?')) return null;
  // Only the last sentence: "...so that is done. What would caching cost?"
  const sentence = (trimmed.split(/(?<=[.!?])\s+/).at(-1) ?? '').trim();
  if (!sentence.endsWith('?')) return null;
  if (FILLERS.has(sentence.toLowerCase())) return null;
  const words = sentence.split(/\s+/).length;
  if (words < 3 && !INTERROGATIVE.test(sentence)) return null;
  return sentence;
}
