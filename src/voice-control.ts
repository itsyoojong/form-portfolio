import { clamp, type AudioFrame } from "./core.js";
import { resampleAudioTail } from "./audio-resampling.js";

const VOICE_ANALYSIS_SAMPLE_RATE = 12000;

export const VOICE_CONFIG = Object.freeze({
  rmsThreshold: 0.008, confidenceThreshold: 0.78, yinThreshold: 0.18,
  minF0: 75, maxF0: 700, attackMs: 120, releaseMs: 200,
  calibrationMs: 400, pitchSmoothingMs: 150, maxOffset: 12, staleMs: 180,
});
export type VoiceConfig = { [Key in keyof typeof VOICE_CONFIG]: number };
export interface VoiceSample { rms: number; f0: number | null; confidence: number; voiced: boolean; }
export interface VoiceControl {
  valid: boolean; candidate: boolean; referenceF0: number | null;
  offset: number; activeMs: number;
}

/** Local YIN-style periodicity detector. Rejects silence/DC/broadband noise;
 * a periodic instrument/hum can still pass. It is not a speaker/semantic VAD.
 */
export function detectVoice(frame: AudioFrame, config: VoiceConfig = VOICE_CONFIG): VoiceSample {
  if (!Number.isFinite(frame.sampleRate) || frame.sampleRate <= 0 || frame.samples.length < 2) {
    return { rms: 0, f0: null, confidence: 0, voiced: false };
  }
  const rate = Math.min(frame.sampleRate, VOICE_ANALYSIS_SAMPLE_RATE);
  const outputSamples = Math.floor(frame.samples.length * rate / frame.sampleRate);
  if (outputSamples < 2) return { rms: 0, f0: null, confidence: 0, voiced: false };
  const values = resampleAudioTail(frame.samples, frame.sampleRate, rate, outputSamples);
  const mean = values.reduce((s, v) => s + v, 0) / values.length;
  let energy = 0;
  for (let i = 0; i < values.length; i++) { values[i] -= mean; energy += values[i] ** 2; }
  const rms = Math.sqrt(energy / values.length);
  const none = { rms, f0: null, confidence: 0, voiced: false };
  if (!Number.isFinite(rms) || rms < config.rmsThreshold) return none;
  const minLag = Math.max(2, Math.floor(rate / config.maxF0));
  const maxLag = Math.min(Math.ceil(rate / config.minF0), Math.floor(values.length / 2) - 1);
  if (maxLag <= minLag) return none;
  const window = values.length - maxLag - 1;
  const differences = new Float64Array(maxLag + 2);
  let accumulated = 0;
  for (let lag = 1; lag <= maxLag + 1; lag++) {
    let sum = 0;
    for (let i = 0; i < window; i++) sum += (values[i] - values[i + lag]) ** 2;
    accumulated += sum;
    differences[lag] = accumulated ? sum * lag / accumulated : 1;
  }
  let best = -1;
  for (let lag = minLag; lag <= maxLag; lag++) {
    if (differences[lag] < config.yinThreshold) {
      best = lag;
      while (best < maxLag && differences[best + 1] < differences[best]) best++;
      break;
    }
  }
  if (best < 0) return none;
  const left = differences[best - 1], center = differences[best], right = differences[best + 1];
  const denominator = left - 2 * center + right;
  const adjustment = denominator ? clamp((left - right) / (2 * denominator), -.5, .5) : 0;
  const f0 = rate / (best + adjustment);
  const confidence = clamp(1 - center);
  const voiced = confidence >= config.confidenceThreshold && f0 >= config.minF0 && f0 <= config.maxF0;
  return { rms, f0: voiced ? f0 : null, confidence, voiced };
}

export class VoiceControlEngine {
  private attack = 0;
  private release = 0;
  private calibration = 0;
  private reference: number | null = null;
  private baseline: number[] = [];
  private valid = false;
  private offset = 0;
  constructor(private config: VoiceConfig = VOICE_CONFIG) {}
  reset() { this.pause(); this.reference = null; this.baseline = []; this.calibration = 0; this.offset = 0; }
  pause() { this.valid = false; this.attack = this.release = 0; }
  get referenceF0() { return this.reference; }
  update(sample: VoiceSample | null, elapsedMs: number): VoiceControl {
    const dt = clamp(elapsedMs, 0, 80);
    const candidate = !!sample?.voiced && Number.isFinite(sample.f0) && sample.f0! >= this.config.minF0 &&
      sample.f0! <= this.config.maxF0 && sample.confidence >= this.config.confidenceThreshold && sample.rms >= this.config.rmsThreshold;
    if (candidate) {
      this.attack += dt; this.release = 0;
      if (!this.reference) {
        this.baseline.push(sample!.f0!); this.calibration += dt;
        if (this.calibration >= this.config.calibrationMs) {
          const sorted = [...this.baseline].sort((a, b) => a - b);
          this.reference = sorted[Math.floor(sorted.length / 2)]; this.baseline = [];
        }
      }
      if (this.attack >= this.config.attackMs && this.reference) this.valid = true;
    } else {
      this.attack = 0; this.release += dt;
      if (this.release >= this.config.releaseMs) {
        this.valid = false;
        if (!this.reference) { this.baseline = []; this.calibration = 0; }
      }
    }
    if (this.valid && candidate && this.reference) {
      const target = clamp(12 * Math.log2(sample!.f0! / this.reference), -this.config.maxOffset, this.config.maxOffset);
      this.offset += (target - this.offset) * (1 - Math.exp(-dt / this.config.pitchSmoothingMs));
    }
    return { valid: this.valid, candidate, referenceF0: this.reference, offset: this.offset, activeMs: this.valid ? dt : 0 };
  }
}
