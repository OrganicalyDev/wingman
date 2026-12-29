// Captures system audio ("them") and the microphone ("you") and hands 16 kHz
// mono PCM16 chunks to the main process.
import type { AudioChannel } from '../preload';

const SAMPLE_RATE = 16000;
/** How long a stop waits for the worklet's last partial buffer. */
const FLUSH_TIMEOUT_MS = 200;

type Stop = () => void;

/** Non-null while capturing or starting; replaced by every new capture. */
let session: { stops: Stop[] } | null = null;

export async function startCapture(): Promise<void> {
  if (session) return;
  const current: { stops: Stop[] } = { stops: [] };
  session = current;

  const open = async (channel: AudioChannel, getStream: () => Promise<MediaStream>) => {
    const source = channel === 'them' ? 'system audio' : 'microphone';
    try {
      const stream = await getStream();
      const stopTracks = () => stream.getTracks().forEach((track) => track.stop());
      // stopCapture() may have run while the stream was still opening.
      if (session !== current) return stopTracks();
      // Registered before the worklet loads, so a stop meanwhile releases the device.
      current.stops.push(stopTracks);
      // `ended` means the device went away; stopping a track ourselves does not fire it.
      stream.getAudioTracks().forEach((track) =>
        track.addEventListener('ended', () => {
          window.wingman.send('capture-error', `${source} disconnected. Mute and unmute to reconnect it.`);
        }),
      );
      const stop = await pipe(channel, stream);
      if (session === current) current.stops.push(stop);
      else stop();
    } catch (error) {
      // A failure after a stop is of no interest to anyone.
      if (session !== current) return;
      throw new Error(`${source}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  // One source failing (e.g. no microphone) must not take down the other.
  const results = await Promise.allSettled([
    open('them', getSystemAudio),
    open('you', () => navigator.mediaDevices.getUserMedia({ audio: true })),
  ]);
  const failures = results.filter((result) => result.status === 'rejected');
  if (failures.length === 0) return;
  // With nothing running, let the next startCapture() try again. Otherwise the
  // failed source is retried by the stop and start of a mute or a new meeting.
  if (session === current && failures.length === results.length) stopCapture();
  throw new Error(failures.map((failure) => (failure.reason as Error).message).join('; '));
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
    const running = context;
    let flushTimeout: ReturnType<typeof setTimeout> | undefined;
    const close = () => {
      clearTimeout(flushTimeout);
      node.port.onmessage = null;
      if (running.state !== 'closed') void running.close();
    };
    // null follows the flushed buffer, after a stop.
    node.port.onmessage = (event: MessageEvent<ArrayBuffer | null>) => {
      if (event.data) window.wingman.sendAudio(channel, event.data);
      else close();
    };
    context.createMediaStreamSource(stream).connect(node);
    return () => {
      // The device is released at once; what it had already captured is still sent.
      stopTracks();
      node.port.postMessage('flush');
      flushTimeout = setTimeout(close, FLUSH_TIMEOUT_MS);
    };
  } catch (error) {
    stopTracks();
    void context?.close();
    throw error;
  }
}
