// --debug-audio: dumps each captured channel to a WAV file for listening.
import { openSync, writeSync } from 'node:fs';
import path from 'node:path';

const SAMPLE_RATE = 16000;
const HEADER_BYTES = 44;

/** Header of a 16 kHz mono PCM16 WAV file holding `dataBytes` of samples. */
function wavHeader(dataBytes: number): Buffer {
  const header = Buffer.alloc(HEADER_BYTES);
  header.write('RIFF', 0);
  header.writeUInt32LE(HEADER_BYTES - 8 + dataBytes, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16); // fmt chunk size
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(SAMPLE_RATE, 24);
  header.writeUInt32LE(SAMPLE_RATE * 2, 28); // bytes per second
  header.writeUInt16LE(2, 32); // bytes per sample frame
  header.writeUInt16LE(16, 34); // bits per sample
  header.write('data', 36);
  header.writeUInt32LE(dataBytes, 40);
  return header;
}

/**
 * Returns a writer for `debug-<channel>.wav` in `dir`, overwritten once per run.
 * The header is rewritten after every chunk, so the file is always playable.
 */
export function createWavDump(dir: string): (channel: string, pcm: ArrayBuffer) => void {
  const files = new Map<string, { fd: number; dataBytes: number }>();
  return (channel, pcm) => {
    let file = files.get(channel);
    if (!file) {
      file = { fd: openSync(path.join(dir, `debug-${channel}.wav`), 'w'), dataBytes: 0 };
      files.set(channel, file);
    }
    writeSync(file.fd, new Uint8Array(pcm), 0, pcm.byteLength, HEADER_BYTES + file.dataBytes);
    file.dataBytes += pcm.byteLength;
    writeSync(file.fd, wavHeader(file.dataBytes), 0, HEADER_BYTES, 0);
  };
}
