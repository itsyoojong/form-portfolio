import { AcousticExtractor, fft, type AcousticEstimate } from './acoustics.js';
import { VOICE_CONFIG, type VoiceSample } from './voice-control.js';

export const RANGE_CONFIG = { ...VOICE_CONFIG, minF0: 50, maxF0: 1500 };
export const PITCH_HOLD_MS = 1300;
// Reference intervals only, not a voice-type classifier. MIDI uses C4 = 60.
// SF Opera, People at the Opera; Mezzo: Andrew Hugill, Orchestra Manual.
export const VOICE_RANGES = [
  { name: 'Bass', korean: '베이스', low: 40, high: 64 },
  { name: 'Baritone', korean: '바리톤', low: 43, high: 67 },
  { name: 'Tenor', korean: '테너', low: 48, high: 69 },
  { name: 'Alto', korean: '알토', low: 53, high: 79 },
  { name: 'Mezzo', korean: '메조소프라노', low: 55, high: 82 },
  { name: 'Soprano', korean: '소프라노', low: 60, high: 84 },
] as const;
/** Unvalidated display heuristic: equal endpoint distance in semitones, never gender/timbre inference. */
export function compareRange(low: number, high: number) {
  if (![low, high].every(Number.isFinite) || low < RANGE_CONFIG.minF0 || high > RANGE_CONFIG.maxF0 || high < low)
    return { matches: [], reason: 'invalid' } as const;
  const lo = midi(low), hi = midi(high);
  if (hi - lo < 12) return { matches: [], reason: 'narrow' } as const;
  const ranked = VOICE_RANGES.map((range, index) => ({ index, distance: (Math.abs(lo - range.low) + Math.abs(hi - range.high)) / 2 }))
    .sort((a, b) => a.distance - b.distance);
  if (ranked[0].distance > 7) return { matches: [], reason: 'distant' } as const;
  return { matches: ranked.filter(r => r.distance - ranked[0].distance <= 1).map(r => r.index).sort((a, b) => a - b), reason: 'reference' } as const;
}
export const MEASUREMENT_VERSION = 'form-guided-spectrum-v2';
export const SPECTRUM_CAPTURE = {
  targetSeconds: 2.4, minSeconds: 1.5, maxSeconds: 7, releaseSeconds: .28, maxGapSeconds: .16,
} as const;
const SPECTRUM_SIGNAL_GATE = Object.freeze({ minRms: .006, minCpps: 3, minPeriodicity: .12 });
const SPECTRUM_COMPARISON = Object.freeze({
  bandCount: 16, bandScaleDb: 48, cppsScaleDb: 12, hnrScaleDb: 20,
  minReferenceDistanceSquared: .04, minResidualLimitSquared: .09,
  residualDistanceScale: .75, extrapolationAllowance: .2,
});
export const TASKS = [
  { label: '아', instruction: '편한 음정으로 아—를 이어주세요. 소리가 2~3초 모이면 자동으로 멈춥니다.' },
  { label: '하', instruction: '같은 음정과 크기로 숨이 섞인 하—를 이어주세요. 2~3초 뒤 자동으로 멈춥니다.' },
] as const;
export function midi(f0: number) { return 69 + 12 * Math.log2(f0 / 440); }
export function note(f0: number | null) {
  if (f0 === null || !Number.isFinite(f0) || f0 <= 0) return '—';
  const n = Math.round(midi(f0));
  return ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B'][((n % 12) + 12) % 12] + (Math.floor(n / 12) - 1);
}
const median = (values: number[]) => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b), i = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[i] : (sorted[i - 1] + sorted[i]) / 2;
};
/** Only contiguous, stable 1.3-second windows can update a range endpoint. */
export class PitchRangeTracker {
  private samples: { at: number; f0: number }[] = [];
  best: number | null = null;
  progress = 0;
  constructor(readonly direction: 'low' | 'high') {}
  update(sample: VoiceSample | null, at: number, clipped = false) {
    const last = this.samples.at(-1);
    if (last && (at <= last.at || at - last.at > 160)) this.samples = [];
    if (!sample?.voiced || !Number.isFinite(sample.f0) || sample.f0! < RANGE_CONFIG.minF0 ||
        sample.f0! > RANGE_CONFIG.maxF0 || sample.confidence < RANGE_CONFIG.confidenceThreshold ||
        sample.rms < RANGE_CONFIG.rmsThreshold || clipped) {
      this.samples = []; this.progress = 0; return null;
    }
    const f0 = sample.f0!;
    if (this.samples.length && Math.abs(midi(f0) - midi(median(this.samples.map(s => s.f0))!)) > .65) this.samples = [];
    this.samples.push({ at, f0 });
    this.samples = this.samples.filter(s => at - s.at <= PITCH_HOLD_MS + 160);
    const span = at - this.samples[0].at;
    this.progress = Math.min(1, span / PITCH_HOLD_MS);
    if (span >= PITCH_HOLD_MS) {
      const value = median(this.samples.map(s => s.f0))!;
      if (this.best === null || (this.direction === 'low' ? value < this.best : value > this.best)) this.best = value;
    }
    return f0;
  }
}
export type SpectrumFrame = {
  startSample: number; endSample: number; startSec: number; endSec: number;
  bands: number[] | null; acoustic: AcousticEstimate;
};
/** Capture and live comparison require the same finite feature contract.
 * Weak breathy vowels may pass with finite HNR even when H1-H2 is unavailable.
 */
export function isSpectrumVoice(frame: SpectrumFrame): boolean {
  const a = frame.acoustic;
  return comparisonVector({ bands: frame.bands, cpps: a.cpps, hnr: a.hnr }) !== null &&
    !a.clipped && a.rms >= SPECTRUM_SIGNAL_GATE.minRms &&
    a.cpps! >= SPECTRUM_SIGNAL_GATE.minCpps && a.periodicity >= SPECTRUM_SIGNAL_GATE.minPeriodicity;
}
/** Select one contiguous utterance; never concatenate separate attempts across silence. */
export function spectrumCaptureState(frames: SpectrumFrame[]) {
  type Run = { startSample: number; endSample: number; startSec: number; endSec: number; validSeconds: number };
  let run: Run | null = null;
  let best: Run | null = null;
  for (const frame of frames) {
    if (!isSpectrumVoice(frame)) continue;
    if (!run || frame.startSec - run.endSec > SPECTRUM_CAPTURE.maxGapSeconds || frame.startSec < run.startSec) {
      run = { startSample: frame.startSample, endSample: frame.endSample, startSec: frame.startSec, endSec: frame.endSec, validSeconds: frame.endSec - frame.startSec };
    } else {
      run.validSeconds += frame.endSec - Math.max(frame.startSec, run.endSec);
      run.endSample = frame.endSample; run.endSec = frame.endSec;
    }
    if (!best || run.validSeconds > best.validSeconds) best = { ...run };
    if (best.validSeconds >= SPECTRUM_CAPTURE.targetSeconds - 1e-6) break;
  }
  const tail = frames.at(-1)?.endSec ?? 0;
  return { selection: best && best.validSeconds >= SPECTRUM_CAPTURE.minSeconds ? best : null,
    validSeconds: best?.validSeconds ?? 0,
    complete: !!best && (best.validSeconds >= SPECTRUM_CAPTURE.targetSeconds - 1e-6 ||
      (best.validSeconds >= SPECTRUM_CAPTURE.minSeconds && tail - best.endSec >= SPECTRUM_CAPTURE.releaseSeconds)) };
}
/** Separate browser study features, NOT the frozen Mapping extractor/projection. */
export function relativeBands(samples: Float32Array, sampleRate: number): number[] | null {
  if (!samples.length || !samples.every(Number.isFinite)) return null;
  const mean = samples.reduce((a, b) => a + b, 0) / samples.length;
  const energy = samples.reduce((a, b) => a + (b - mean) ** 2, 0) / samples.length;
  if (energy < .002 ** 2 || samples.some(v => Math.abs(v) >= .999)) return null;
  const size = 2 ** Math.ceil(Math.log2(samples.length));
  const re = new Float64Array(size), im = new Float64Array(size);
  samples.forEach((v, i) => { re[i] = (v - mean) * (.5 - .5 * Math.cos(2 * Math.PI * i / (samples.length - 1))); });
  fft(re, im);
  const mel = (f: number) => 2595 * Math.log10(1 + f / 700);
  const edges = Array.from({ length: 18 }, (_, i) => 700 * (10 ** ((mel(60) + (mel(8000) - mel(60)) * i / 17) / 2595) - 1));
  const powers = Array.from({ length: 16 }, (_, band) => {
    let sum = 0;
    for (let i = 1; i < size / 2; i++) {
      const f = i * sampleRate / size;
      const w = Math.max(0, Math.min((f - edges[band]) / (edges[band + 1] - edges[band]), (edges[band + 2] - f) / (edges[band + 2] - edges[band + 1])));
      sum += w * (re[i] ** 2 + im[i] ** 2);
    }
    return sum;
  });
  const total = powers.reduce((a, b) => a + b, 0);
  return total ? powers.map(p => 10 * Math.log10(Math.max(1e-12, p / total))) : null;
}
/** Bounded PCM collection; features retain exact window sample bounds. */
export class SpectrumRecording {
  private pcm: Float32Array;
  private count = 0;
  private next = 0;
  private extractor = new AcousticExtractor();
  frames: SpectrumFrame[] = [];
  constructor(readonly sampleRate: number) {
    if (!Number.isInteger(sampleRate) || sampleRate < 16000 || sampleRate > 192000) throw Error('sample_rate');
    this.pcm = new Float32Array(sampleRate * 20);
  }
  get duration() { return this.count / this.sampleRate; }
  append(chunk: Float32Array) {
    if (!chunk.every(Number.isFinite) || this.count + chunk.length > this.pcm.length) throw Error('capture_limit');
    this.pcm.set(chunk, this.count); this.count += chunk.length;
    const size = Math.ceil(this.sampleRate * .08), hop = Math.round(this.sampleRate * .04);
    while (this.next + size <= this.count) {
      const start = this.next, end = start + size, samples = this.pcm.slice(start, end);
      this.frames.push({ startSample: start, endSample: end, startSec: start / this.sampleRate, endSec: end / this.sampleRate,
        bands: relativeBands(samples, this.sampleRate), acoustic: this.extractor.analyze(samples, this.sampleRate, end / this.sampleRate * 1000) });
      this.next += hop;
    }
  }
  wav() {
    const data = new ArrayBuffer(44 + this.count * 4), v = new DataView(data);
    const text = (at: number, s: string) => { [...s].forEach((c, i) => v.setUint8(at + i, c.charCodeAt(0))); };
    text(0, 'RIFF'); v.setUint32(4, data.byteLength - 8, true); text(8, 'WAVE'); text(12, 'fmt ');
    v.setUint32(16, 16, true); v.setUint16(20, 3, true); v.setUint16(22, 1, true);
    v.setUint32(24, this.sampleRate, true); v.setUint32(28, this.sampleRate * 4, true);
    v.setUint16(32, 4, true); v.setUint16(34, 32, true); text(36, 'data'); v.setUint32(40, this.count * 4, true);
    for (let i = 0; i < this.count; i++) v.setFloat32(44 + i * 4, this.pcm[i], true);
    return new Blob([data], { type: 'audio/wav' });
  }
}
export function summarize(frames: SpectrumFrame[], start: number, end: number) {
  const selected = frames.filter(f => f.startSec >= start - 1e-9 && f.endSec <= end + 1e-9 && isSpectrumVoice(f));
  const acoustic = (key: 'cpps' | 'hnr' | 'h1h2' | 'spectralTilt' | 'rms' | 'f0') => median(selected.flatMap(f => {
    const value = f.acoustic[key]; return value !== null && Number.isFinite(value) ? [value] : [];
  }));
  return { count: selected.length, bands: selected.length ? Array.from({ length: 16 }, (_, i) => median(selected.map(f => f.bands![i]))!) : null,
    cpps: acoustic('cpps'), hnr: acoustic('hnr'), h1h2: acoustic('h1h2'), spectralTilt: acoustic('spectralTilt'), rms: acoustic('rms'), f0: acoustic('f0') };
}

export type SpectrumSummary = ReturnType<typeof summarize>;
/** Fixed feature scales; no fitted normalization/PCA or B labels. F0 and volume are excluded. */
function comparisonVector(s: Pick<SpectrumSummary, 'bands' | 'cpps' | 'hnr'>) {
  if (!s.bands || s.bands.length !== SPECTRUM_COMPARISON.bandCount || !s.bands.every(Number.isFinite) ||
      s.cpps === null || s.hnr === null || !Number.isFinite(s.cpps) || !Number.isFinite(s.hnr)) return null;
  return [
    ...s.bands.map(v => v / SPECTRUM_COMPARISON.bandScaleDb),
    s.cpps / SPECTRUM_COMPARISON.cppsScaleDb,
    s.hnr / SPECTRUM_COMPARISON.hnrScaleDb,
  ];
}
export class SpectrumReferenceLine {
  private a: number[] | null;
  private h: number[] | null;
  readonly usable: boolean;
  constructor(a: SpectrumSummary, h: SpectrumSummary) {
    this.a = comparisonVector(a); this.h = comparisonVector(h);
    this.usable = !!this.a && !!this.h && this.h.reduce((sum, v, i) => sum + (v - this.a![i]) ** 2, 0) >= SPECTRUM_COMPARISON.minReferenceDistanceSquared;
  }
  locate(sample: Pick<SpectrumSummary, 'bands' | 'cpps' | 'hnr'>): number | null {
    const x = comparisonVector(sample);
    if (!this.usable || !this.a || !this.h || !x) return null;
    const d = this.h.map((v, i) => v - this.a![i]), length2 = d.reduce((sum, v) => sum + v * v, 0);
    const t = d.reduce((sum, v, i) => sum + (x[i] - this.a![i]) * v, 0) / length2;
    const residual = x.reduce((sum, v, i) => sum + (v - this.a![i] - t * d[i]) ** 2, 0);
    // Abstain from off-axis or extrapolated sounds rather than pinning them to an endpoint.
    if (t < -SPECTRUM_COMPARISON.extrapolationAllowance || t > 1 + SPECTRUM_COMPARISON.extrapolationAllowance ||
        residual > Math.max(SPECTRUM_COMPARISON.minResidualLimitSquared, length2 * SPECTRUM_COMPARISON.residualDistanceScale)) return null;
    return Math.min(1, Math.max(0, t));
  }
}
