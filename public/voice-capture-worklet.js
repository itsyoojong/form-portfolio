// Static capture code only. No user audio is persisted or transmitted.
class VoiceCapture extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.maxSeconds = options?.processorOptions?.maxSeconds === 20 ? 20 : 60;
    this.buffer = new Float32Array(4096);
    this.used = 0;
    this.total = 0;
    this.done = false;
    this.port.onmessage = ({ data }) => {
      if (data === "stop") {
        this.done = true;
        this.flush();
        this.port.postMessage({ type: "stopped" });
      }
    };
  }
  flush() {
    if (!this.used) return;
    const samples = this.buffer.slice(0, this.used);
    this.port.postMessage({ type: "samples", samples }, [samples.buffer]);
    this.used = 0;
  }
  process(inputs) {
    if (this.done) return true;
    const input = inputs[0]?.[0]; // Node explicitly requests mono downmix.
    if (!input) return true;
    for (const sample of input) {
      this.buffer[this.used++] = sample;
      this.total++;
      if (this.used === this.buffer.length) this.flush();
      if (this.total >= sampleRate * this.maxSeconds) {
        this.done = true;
        this.flush();
        this.port.postMessage({ type: "limit" });
        break;
      }
    }
    // Output stays silent: no microphone monitoring / feedback.
    return true;
  }
}
registerProcessor("form-voice-capture", VoiceCapture);
