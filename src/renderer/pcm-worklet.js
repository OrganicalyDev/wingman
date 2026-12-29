// Converts mono float32 audio to PCM16 and posts it in fixed-size buffers. A 'flush'
// message posts what is left over, then null.
const CHUNK_SAMPLES = 4096;

class PcmWorklet extends AudioWorkletProcessor {
  constructor() {
    super();
    this.chunk = new Int16Array(CHUNK_SAMPLES);
    this.filled = 0;
    this.port.onmessage = () => {
      if (this.filled > 0) {
        const rest = this.chunk.buffer.slice(0, this.filled * 2);
        this.port.postMessage(rest, [rest]);
        this.filled = 0;
      }
      this.port.postMessage(null);
    };
  }

  process(inputs) {
    // No channels once the source has stopped.
    const samples = inputs[0][0];
    if (!samples) return true;
    for (const sample of samples) {
      const clamped = Math.max(-1, Math.min(1, sample));
      this.chunk[this.filled++] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
      if (this.filled === CHUNK_SAMPLES) {
        this.port.postMessage(this.chunk.buffer, [this.chunk.buffer]);
        this.chunk = new Int16Array(CHUNK_SAMPLES);
        this.filled = 0;
      }
    }
    return true;
  }
}

registerProcessor('pcm-worklet', PcmWorklet);
