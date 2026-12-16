import { FEEDBACK_POLICY, type FeedbackPolicy } from "./feedback-policy.js";
import { AcousticExtractor, ACOUSTIC_VERSION } from "./acoustics.js";
/** Versioned adapter boundary: replace the demo adapter, not the animation. */
export type Scores = [number, number, number, number];
export type AcousticFeatures = {
  f0: number | null; cpps: number | null; hnr: number | null; h1h2: number | null;
  spectralTilt: number | null; f1: number | null; f2: number | null; f3: number | null;
  formantAmplitude: Scores | null; formantBandwidth: Scores | null;
  harmonicFormantAlignment: number | null; spectralCentroid: number | null;
};
export type Analysis = {
  version: string;
  kind: "mock" | "audio-proxy";
  valid: boolean;
  b: number | null;
  bReason?: string;
  scores: Scores;

  features: AcousticFeatures;
};
export interface AudioFrame {
  samples: Float32Array<ArrayBuffer>;
  spectrum: Float32Array<ArrayBuffer>;
  sampleRate: number;
  at: number;
}
export interface VoiceGate { evaluate(frame: AudioFrame): boolean; }
export interface AnalysisAdapter { analyze(frame: AudioFrame, valid: boolean): Analysis; }
export const clamp = (value: number, min = 0, max = 1) => Math.min(max, Math.max(min, value));
export const unavailableFeatures = (): AcousticFeatures => ({
  f0: null, cpps: null, hnr: null, h1h2: null, spectralTilt: null,
  f1: null, f2: null, f3: null, formantAmplitude: null,
  formantBandwidth: null, harmonicFormantAlignment: null, spectralCentroid: null,
});
export function rms(samples: Float32Array) {
  return Math.sqrt(samples.reduce((sum, value) => sum + value * value, 0) / samples.length);
}
/** Conservative level gate only. This is NOT a speech/voice classifier. */
export class EnergyGate implements VoiceGate {
  evaluate(frame: AudioFrame) { return rms(frame.samples) > 0.008; }
}
/** Signal estimates only. A microphone frame never produces a training target. */
export class DemoAudioAdapter implements AnalysisAdapter {
  private extractor = new AcousticExtractor();
  reset() { this.extractor.reset(); }
  analyze(frame: AudioFrame, valid: boolean): Analysis {
    if (!valid) {
      this.reset();
      return { version: ACOUSTIC_VERSION, kind: "audio-proxy", valid: false, b: null,
        bReason: "no-input", scores: [0, 0, 0, 0], features: unavailableFeatures() };
    }
    const acoustic = this.extractor.analyze(frame.samples, frame.sampleRate, frame.at);

    let total = 0, weighted = 0;
    frame.spectrum.forEach((db, index) => {
      const frequency = index * frame.sampleRate / (frame.spectrum.length * 2);
      if (frequency < 70 || frequency > 8000) return;
      const energy = Number.isFinite(db) ? 10 ** (db / 10) : 0;
      total += energy; weighted += frequency * energy;
    });
    const centroid = total > 0 ? weighted / total : null;
    return {
      version: ACOUSTIC_VERSION, kind: "audio-proxy",
      valid: acoustic.cpps !== null && acoustic.f0 !== null, b: null, bReason: "uncalibrated",
      scores: [0, 0, 0, 0],
      features: { ...unavailableFeatures(), f0: acoustic.f0, cpps: acoustic.cpps, hnr: acoustic.hnr,
        h1h2: acoustic.h1h2, spectralTilt: acoustic.spectralTilt, spectralCentroid: centroid },
    };
  }
}
export function mockAnalysis(b: number, scores: Scores): Analysis {
  return { version: "mock-v1", kind: "mock", valid: true,
    b: clamp(b, -1, 1), scores: scores.map(value => clamp(value)) as Scores,
    features: unavailableFeatures() };
}
export function geometryAvailable(input: Analysis | null): boolean {
  return input?.kind === "mock" && input.valid && input.scores.every(Number.isFinite);
}
export function scoresFromT(t: number): Scores {
  return [0.02, 0.94, 0.48, 0.94].map(value => value + (1 - value) * clamp(t)) as Scores;
}
export interface VisualState {
  b: number; scores: Scores; heights: Scores; blur: number;
  opacity: number; grain: number; jitter: number; presence: number;
  glow: number; locked: boolean; valid: boolean;
}
/** Bounded, deterministic motion in CSS pixels; no randomness or extra clock. */
export function microOffset(amplitude: number, at: number, index: number, reducedMotion = false) {
  if (reducedMotion) return { x: 0, y: 0 };
  const size = clamp(amplitude, 0, 2.4);
  const phase = at / 1000;
  return { x: size * 0.8 * Math.sin(phase * 71 + index * 2.1),
    y: size * 0.6 * Math.sin(phase * 93 + index * 1.7) };
}

export type IdlePose = { x: number; y: number; scaleX: number; scaleY: number };
export type IdlePattern = "rest" | "stretch" | "hop" | "nudge";
type PoseKey = [time: number, x: number, y: number, scaleX: number, scaleY: number];
const restingPose = (): IdlePose => ({ x: 0, y: 0, scaleX: 1, scaleY: 1 });

function interpolatePose(progress: number, keys: PoseKey[]): IdlePose {
  if (progress <= 0 || progress >= 1) return restingPose();
  const next = keys.findIndex(key => key[0] >= progress);
  const from = keys[next - 1], to = keys[next];
  const t = (progress - from[0]) / (to[0] - from[0]);
  const eased = t * t * (3 - 2 * t);
  const mix = (index: number) => from[index] + (to[index] - from[index]) * eased;
  return { x: mix(1), y: mix(2), scaleX: mix(3), scaleY: mix(4) };
}

/** Decorative idle choreography only: no audio, analysis, randomness, or timers.
 * x is a fraction of the responsive gap, y is CSS pixels. Long rests are intentional.
 */
export function idleMotion(elapsedMs: number, reducedMotion = false): { pattern: IdlePattern; poses: IdlePose[] } {
  const poses = Array.from({ length: 4 }, restingPose);
  if (reducedMotion || !Number.isFinite(elapsedMs) || elapsedMs < 0) return { pattern: "rest", poses };
  const cycle = Math.floor(elapsedMs / 19200);
  const phase = elapsedMs % 19200;
  const reverse = cycle % 2 === 1;
  const slot = (index: number) => reverse ? 3 - index : index;
  if (phase >= 1400 && phase < 3600) {
    for (let i = 0; i < 4; i++) {
      poses[slot(i)] = interpolatePose((phase - 1400 - i * 260) / 1300, [
        [0, 0, 0, 1, 1], [.20, 0, 1, 1.04, .95],
        [.48, -.015, -3, .92, 1.18], [.58, .025, -3, .92, 1.18],
        [.69, -.015, -2, .94, 1.14], [1, 0, 0, 1, 1],
      ]);
    }
    return { pattern: "stretch", poses };
  }
  if (phase >= 6600 && phase < 8700) {
    for (let i = 0; i < 4; i++) {
      poses[slot(i)] = interpolatePose((phase - 6600 - i * 240) / 950, [
        [0, 0, 0, 1, 1], [.18, 0, 2, 1.09, .90],
        [.42, 0, -8, .97, 1.04], [.62, 0, -5, 1, 1],
        [.78, 0, 2, 1.11, .89], [1, 0, 0, 1, 1],
      ]);
    }
    return { pattern: "hop", poses };
  }
  if (phase >= 12400 && phase < 15100) {
    for (let pair = 0; pair < 3; pair++) {
      const progress = (phase - 12400 - pair * 850) / 850;
      if (progress <= 0 || progress >= 1) continue;
      const direction = reverse ? -1 : 1;
      const sender = interpolatePose(progress, [
        [0, 0, 0, 1, 1], [.18, -.10, 0, .97, 1.03],
        [.47, 1.08, 0, .98, 1.04], [.60, .65, 0, 1.04, .98], [1, 0, 0, 1, 1],
      ]);
      const receiver = interpolatePose(progress, [
        [0, 0, 0, 1, 1], [.39, 0, 0, 1, 1],
        [.47, .06, 0, .98, 1.04], [.62, .16, -1, 1.04, .98], [1, 0, 0, 1, 1],
      ]);
      poses[slot(pair)] = { ...sender, x: sender.x * direction };
      poses[slot(pair + 1)] = { ...receiver, x: receiver.x * direction };
    }
    return { pattern: "nudge", poses };
  }
  return { pattern: "rest", poses };
}
export class FeedbackEngine {
  constructor(private policy: FeedbackPolicy = FEEDBACK_POLICY) {}
  private b = 0;
  private presence = 0;
  private scores: Scores = scoresFromT(0);
  private entryMs = 0;
  private releaseMs = 0;
  private stableMs = 0;
  private glow = 0;
  private locked = false;
  reset() {
    this.entryMs = this.releaseMs = this.stableMs = this.glow = 0;
    this.locked = false;
    this.b = this.presence = 0; this.scores = scoresFromT(0);
  }
  update(input: Analysis | null, elapsedMs: number): VisualState {
    // A resumed/background tab cannot satisfy the dwell in a single frame.
    const dt = clamp(elapsedMs, 0, 80);
    const bValid = !!input?.valid && input.b !== null && Number.isFinite(input.b);
    const valid = bValid && geometryAvailable(input);
    const alpha = 1 - Math.exp(-dt / 170);
    this.presence += ((valid ? 1 : 0) - this.presence) * (1 - Math.exp(-dt / 105));
    if (Math.abs(this.presence - (valid ? 1 : 0)) < 0.002) this.presence = valid ? 1 : 0;
    const targetB = bValid ? clamp(input!.b!, -1, 1) : 0;
    // Keep prior proportions during contraction instead of reshuffling bars.
    const targetScores = valid ? input!.scores : this.scores;
    this.b += (targetB - this.b) * alpha;
    this.scores = this.scores.map((score, i) => score + (clamp(targetScores[i]) - score) * alpha) as Scores;
    const target = this.policy.target;
    const entry = bValid && geometryAvailable(input) && Math.abs(this.b) <= target.entryBMax && this.scores.every(score => score >= target.entryScoreMin);
    const sustain = bValid && geometryAvailable(input) && Math.abs(this.b) <= target.sustainBMax && this.scores.every(score => score >= target.sustainScoreMin);
    if (!this.locked) {
      this.entryMs = entry ? this.entryMs + dt : 0;
      if (this.entryMs >= target.entryMs) { this.locked = true; this.entryMs = 0; }
    } else {
      this.releaseMs = sustain ? 0 : this.releaseMs + dt;
      if (this.releaseMs >= target.releaseMs) {
        this.locked = false; this.releaseMs = 0; this.stableMs = 0;
      }
    }
    this.stableMs = this.locked && sustain ? this.stableMs + dt : this.stableMs;
    const targetGlow = this.locked ? 0.65 + 0.35 * clamp(this.stableMs / target.stableGlowMs) : 0;
    this.glow += (targetGlow - this.glow) * (1 - Math.exp(-dt / 220));
    // Surface convention: B+ excess breathiness -> diffuse; B- low breathiness -> texture.
    const diffuse = clamp((this.b - 0.05) / 0.80);
    const rough = clamp((-this.b - 0.05) / 0.95);
    return {
      b: this.b, scores: [...this.scores],
      // Scores already converge geometrically; light never controls geometry.
      heights: this.scores.map(s => this.policy.visual.dotHeight + this.presence * this.policy.visual.barExtension * s) as Scores,
      blur: 10 * diffuse ** 1.5 * this.presence,
      opacity: 0.98 - 0.34 * diffuse * this.presence,
      grain: rough * this.presence,
      jitter: valid ? 2.4 * rough * this.presence : 0,
      presence: this.presence,
      glow: this.glow * this.presence, locked: this.locked, valid,
    };
  }
}
