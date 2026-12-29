// Captures system audio ("them") and the microphone ("you") and hands 16 kHz
// mono PCM16 chunks to the main process.
import type { AudioChannel } from '../preload';

const SAMPLE_RATE = 16000;

type Stop = () => void;

/** Non-null while capturing or starting; replaced by every new capture. */
let session: { stops: Stop[] } | null = null;

export async function startCapture(): Promise<void> {
  if (session) return;
  const current: { stops: Stop[] } = { stops: [] };
  session = current;

  const open = async (channel: AudioChannel, getStream: () => Promise<MediaStream>) => {
    const stop = await getStream()
      .then((stream) => pipe(channel, stream))
      .catch((error: unknown) => {
        const source = channel === 'them' ? 'system audio' : 'microphone';
        throw new Error(`${source}: ${error instanceof Error ? error.message : String(error)}`);
      });
    // stopCapture() may have run while the stream was still opening.
    if (session === current) current.stops.push(stop);
    else stop();
  };

  // One source failing (e.g. no microphone) must not take down the other.
  const results = await Promise.allSettled([
    open('them', getSystemAudio),
    open('you', () => navigator.mediaDevices.getUserMedia({ audio: true })),
  ]);
  const failure = results.find((result) => result.status === 'rejected');
  if (!failure) return;
  // With nothing running, let the next startCapture() try again.
  if (session === current && current.stops.length === 0) session = null;
  throw failure.reason;
}

export function stopCapture(): void {
  session?.stops.forEach((stop) => stop());
  session = null;
}

async function getSystemAudio(): Promise<MediaStream> {
  // Chromium only grants display audio alongside a video track; drop it at once.
  const stream = await navigator.mediaDevices.getDisplayMedia({
    // Voice processing is on by default and would distort the call's audio.
    audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
    video: true,
  });
  stream.getVideoTracks().forEach((track) => {
    track.stop();
    stream.removeTrack(track);
  });
  return stream;
}

/** Starts streaming `stream` to main and returns the function that ends it. */
async function pipe(channel: AudioChannel, stream: MediaStream): Promise<Stop> {
  const stopTracks = () => stream.getTracks().forEach((track) => track.stop());
  let context: AudioContext | undefined;
  try {
    if (stream.getAudioTracks().length === 0) throw new Error(`no audio track for "${channel}"`);
    context = new AudioContext({ sampleRate: SAMPLE_RATE });
    await context.audioWorklet.addModule('pcm-worklet.js');
    const node = new AudioWorkletNode(context, 'pcm-worklet', {
      numberOfOutputs: 0,
      // Down-mix stereo sources to mono.
      channelCount: 1,
      channelCountMode: 'explicit',
    });
    node.port.onmessage = (event: MessageEvent<ArrayBuffer>) => {
      window.wingman.sendAudio(channel, event.data);
    };
    context.createMediaStreamSource(stream).connect(node);
    const running = context;
    return () => {
      // Drops chunks already queued, so nothing is sent after a stop.
      node.port.onmessage = null;
      stopTracks();
      void running.close();
    };
  } catch (error) {
    stopTracks();
    void context?.close();
    throw error;
  }
}
