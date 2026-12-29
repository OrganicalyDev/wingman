// Live check of the OpenAI transcription client: npx tsx scripts/stt-smoke.ts [file.wav]
// Needs OPENAI_API_KEY (environment or .env). Streams a 16 kHz mono PCM16 WAV in
// real time; without one (argument or debug-them.wav) it synthesizes a sentence
// with the Windows speech voice.
import 'dotenv/config';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/main/config';
import { createStt } from '../src/main/stt/provider';

const CHUNK_BYTES = 3200; // 100 ms
const SENTENCE = 'Hello, this is a transcription test. How much organic traffic did we get last month?';

function synthesize(): string {
  const file = path.join(tmpdir(), 'wingman-stt-smoke.wav');
  const script = `
    Add-Type -AssemblyName System.Speech
    $format = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(16000, 'Sixteen', 'Mono')
    $voice = New-Object System.Speech.Synthesis.SpeechSynthesizer
    $voice.SetOutputToWaveFile('${file.replace(/'/g, "''")}', $format)
    $voice.Speak('${SENTENCE}')
    $voice.Dispose()`;
  execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script]);
  return file;
}

/** The sample data of a 16 kHz mono PCM16 WAV file. */
function readPcm(file: string): Buffer {
  const wav = readFileSync(file);
  let format = '';
  for (let at = 12; at + 8 <= wav.length; ) {
    const id = wav.toString('ascii', at, at + 4);
    const size = wav.readUInt32LE(at + 4);
    if (id === 'fmt ') format = [wav.readUInt16LE(at + 10), wav.readUInt32LE(at + 12), wav.readUInt16LE(at + 22)].join('/');
    if (id === 'data') {
      if (format !== '1/16000/16') throw new Error(`need 16 kHz mono PCM16, got channels/rate/bits ${format}`);
      return wav.subarray(at + 8, at + 8 + size);
    }
    at += 8 + size + (size % 2);
  }
  throw new Error(`no audio data in ${file}`);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function main(): Promise<void> {
  const cfg = loadConfig();
  const stt = createStt(cfg, { openai: process.env.OPENAI_API_KEY });
  if (!stt) throw new Error('OPENAI_API_KEY is not set');

  const file = process.argv[2] ?? (existsSync('debug-them.wav') ? 'debug-them.wav' : synthesize());
  // Trailing silence lets server VAD close the last turn.
  const pcm = Buffer.concat([readPcm(file), Buffer.alloc(CHUNK_BYTES * 15)]);
  console.log(`model ${cfg.sttModel}, ${file} (${(pcm.length / 32000).toFixed(1)} s)`);

  let finals = 0;
  let connected = false;
  stt.on('status', ({ ch, text }) => {
    console.log(`[${ch}] ${text}`);
    if (ch === 'them' && text === 'connected') connected = true;
  });
  stt.on('delta', ({ text }) => text && console.log(`  … ${text}`));
  stt.on('final', ({ text }) => {
    if (text.trim()) finals++;
    console.log(`final: ${text}`);
  });

  try {
    await stt.start();
    for (let waited = 0; !connected; waited += 100) {
      if (waited >= 15_000) throw new Error('not connected after 15 s');
      await sleep(100);
    }
    for (let at = 0; at < pcm.length; at += CHUNK_BYTES) {
      // Copy: a subarray would share the whole file's ArrayBuffer.
      stt.feed('them', new Uint8Array(pcm.subarray(at, at + CHUNK_BYTES)).buffer);
      await sleep(100);
    }
    await sleep(5000);
  } finally {
    stt.stop();
  }
  if (finals === 0) throw new Error('no transcript received');
}

main().catch((error: Error) => {
  console.error(`stt smoke failed: ${error.message}`);
  process.exitCode = 1;
});
