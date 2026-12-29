import type Anthropic from '@anthropic-ai/sdk';
import type { Config } from './config';
import type { Utterance } from './transcript';

export type NotesClient = Pick<Anthropic, 'beta'>;

/** Writes the meeting notes and returns their path, or '' when nothing was written. */
export type WriteNotes = (meetingDir: string, transcript: Utterance[], client: NotesClient, cfg: Config) => Promise<string>;

// Task 9 replaces this stub.
export const writeNotes: WriteNotes = async (meetingDir, transcript, _client, _cfg) => {
  console.log(`notes: not written yet (${transcript.length} utterances in ${meetingDir})`);
  return '';
};
