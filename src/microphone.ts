import type { AudioFrame } from "./core.js";

type InputEnvironment = {
  getUserMedia: (constraints: MediaStreamConstraints) => Promise<MediaStream>;
  createContext: () => AudioContext;
};
/** Input owns hardware only. No feature interpretation, storage, or network. */
export class MicrophoneInput {
  private generation = 0;
  private stream: MediaStream | null = null;
  private context: AudioContext | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private analyser: AnalyserNode | null = null;
  private capture: AudioWorkletNode | null = null;
  private flush: ((ok: boolean) => void) | null = null;
  private samples = new Float32Array(2048);
  private spectrum = new Float32Array(1024);
  constructor(private env: InputEnvironment = {
    getUserMedia: constraints => navigator.mediaDevices.getUserMedia(constraints),
    createContext: () => new AudioContext(),
  }) {}
  async start(): Promise<boolean> {
    this.stop();
    const generation = this.generation;
    let context: AudioContext | null = null;
    let stream: MediaStream | null = null;
    try {
      // Create/resume during the gesture, before the permission promise resolves.
      context = this.env.createContext();
      this.context = context;
      const resumed = context.resume().then(() => null, error => error as Error);
      stream = await this.env.getUserMedia({ audio: {
        echoCancellation: false, noiseSuppression: false, autoGainControl: false,
      } });
      if (generation !== this.generation) {
        stream.getTracks().forEach(track => track.stop());
        return false;
      }
      this.stream = stream;
      const resumeError = await resumed;
      if (generation !== this.generation) return false;
      if (resumeError) throw resumeError;
      this.analyser = context.createAnalyser();
      // At least 80 ms at the actual device rate, including 96/192 kHz devices.
      this.analyser.fftSize = Math.min(32768, 2 ** Math.ceil(Math.log2(context.sampleRate * .085)));
      this.samples = new Float32Array(this.analyser.fftSize);
      this.spectrum = new Float32Array(this.analyser.fftSize / 2);
      this.analyser.smoothingTimeConstant = 0;
      this.source = context.createMediaStreamSource(stream);
      this.source.connect(this.analyser);
      // Intentionally no connection to speakers (no feedback/monitoring).
      return true;
    } catch (error) {
      stream?.getTracks().forEach(track => track.stop());
      if (generation === this.generation) { this.stop(); throw error; }
      return false;
    }
  }
  read(at: number): AudioFrame | null {
    if (!this.analyser || this.context?.state !== "running" ||
        !this.stream?.getAudioTracks().some(track => track.readyState === "live")) return null;
    this.analyser.getFloatTimeDomainData(this.samples);
    this.analyser.getFloatFrequencyData(this.spectrum);
    return { samples: this.samples, spectrum: this.spectrum, sampleRate: this.context.sampleRate, at };
  }
  async startPcm(onSamples: (samples: Float32Array, rate: number) => void, onLimit: () => void, onError: () => void) {
    const context = this.context, generation = this.generation;
    if (!context || !this.source || !context.audioWorklet || typeof AudioWorkletNode === 'undefined') throw Error('pcm_unsupported');
    await context.audioWorklet.addModule(new URL('../voice-capture-worklet.js', import.meta.url).href);
    if (generation !== this.generation) return false;
    const node = new AudioWorkletNode(context, 'form-voice-capture', { channelCount: 1, channelCountMode: 'explicit',
      numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1], processorOptions: { maxSeconds: 20 } });
    this.capture = node;
    node.port.onmessage = ({ data }) => {
      if (generation !== this.generation) return;
      if (data.type === 'samples' && data.samples instanceof Float32Array) onSamples(data.samples, context.sampleRate);
      if (data.type === 'limit') onLimit();
      if (data.type === 'stopped') this.flush?.(true);
    };
    node.onprocessorerror = onError;
    this.source!.connect(node); node.connect(context.destination); // Existing worklet outputs silence only.
    return true;
  }
  async finishPcm() {
    if (!this.capture) return false;
    const generation = this.generation;
    this.stream?.getTracks().forEach(track => track.stop());
    const ok = await new Promise<boolean>(resolve => {
      const timer = setTimeout(() => { this.flush = null; resolve(false); }, 1500);
      this.flush = value => { clearTimeout(timer); this.flush = null; resolve(value); };
      this.capture!.port.postMessage('stop');
    });
    if (generation !== this.generation) return false;
    this.stop(); return ok;
  }
  stop() {
    this.generation++;
    this.flush?.(false); this.flush = null;
    if (this.capture) { this.capture.onprocessorerror = null; this.capture.port.onmessage = null; this.capture.port.close(); this.capture.disconnect(); this.capture = null; }
    this.stream?.getTracks().forEach(track => track.stop());
    this.source?.disconnect(); this.analyser?.disconnect();
    if (this.context && this.context.state !== "closed") void this.context.close().catch(() => {});
    this.stream = this.context = this.source = this.analyser = null;
  }
}
