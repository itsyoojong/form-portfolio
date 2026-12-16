import { resampleAudioTail } from './audio-resampling.js';

/** Local, dependency-free acoustic estimates. Not numerically interchangeable with Praat.
 * Fixed 16 kHz, 80 ms window; causal 100 ms power-cepstrum smoothing.
 * Algorithm and preprocessing changes require a new extractor version.
 */
export const ACOUSTIC_VERSION = "form-browser-acoustics-v1";
export const ACOUSTIC_CONFIG = Object.freeze({ sampleRate: 16000, windowMs: 80,
  minF0: 70, maxF0: 700, smoothingMs: 100, minRms: .002, clippingFraction: .001 });
export type AcousticEstimate = {
  cpps: number | null; hnr: number | null; h1h2: number | null;
  spectralTilt: number | null; f0: number | null; periodicity: number;
  rms: number; clipped: boolean; reason: string;
};
const bound = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));

/** In-place radix-2 FFT. Inverse includes 1/N. */
export function fft(real: Float64Array, imaginary: Float64Array, inverse = false) {
  const n = real.length;
  if (n < 2 || (n & (n - 1)) || imaginary.length !== n) throw new Error("FFT length must be a matching power of two");
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { [real[i], real[j]] = [real[j], real[i]]; [imaginary[i], imaginary[j]] = [imaginary[j], imaginary[i]]; }
  }
  for (let size = 2; size <= n; size <<= 1) {
    const angle = (inverse ? 2 : -2) * Math.PI / size;
    const wr = Math.cos(angle), wi = Math.sin(angle);
    for (let start = 0; start < n; start += size) {
      let ur = 1, ui = 0;
      for (let j = 0; j < size / 2; j++) {
        const a = start + j, b = a + size / 2;
        const tr = real[b] * ur - imaginary[b] * ui, ti = real[b] * ui + imaginary[b] * ur;
        real[b] = real[a] - tr; imaginary[b] = imaginary[a] - ti;
        real[a] += tr; imaginary[a] += ti;
        const next = ur * wr - ui * wi; ui = ur * wi + ui * wr; ur = next;
      }
    }
  }
  if (inverse) for (let i = 0; i < n; i++) { real[i] /= n; imaginary[i] /= n; }
}

/** Preserve acoustic-v1's exact resampling and DC-removal order. */
function resampleTail(samples: Float32Array, sourceRate: number) {
  const rate = ACOUSTIC_CONFIG.sampleRate;
  const n = rate * ACOUSTIC_CONFIG.windowMs / 1000;
  const output = resampleAudioTail(samples, sourceRate, rate, n);
  const mean = output.reduce((a, b) => a + b, 0) / n;
  return output.map(v => v - mean);
}
function regression(x: number[], y: number[]) {
  const n = x.length, mx = x.reduce((a, b) => a + b, 0) / n, my = y.reduce((a, b) => a + b, 0) / n;
  let cross = 0, square = 0;
  x.forEach((v, i) => { cross += (v - mx) * (y[i] - my); square += (v - mx) ** 2; });
  const slope = square ? cross / square : 0;
  return { slope, intercept: my - slope * mx };
}
function empty(reason: string, rms = 0, clipped = false): AcousticEstimate {
  return { cpps: null, hnr: null, h1h2: null, spectralTilt: null, f0: null, periodicity: 0, rms, clipped, reason };
}
export class AcousticExtractor {
  private history: { at: number; power: Float64Array }[] = [];
  reset() { this.history = []; }
  analyze(samples: Float32Array, sampleRate: number, at: number): AcousticEstimate {
    if (!Number.isFinite(sampleRate) || sampleRate < 16000 || sampleRate > 192000 ||
        samples.length < sampleRate * .08 || !Number.isFinite(at) || !samples.every(Number.isFinite)) {
      this.reset(); return empty("insufficient-window");
    }
    const tail = samples.subarray(samples.length - Math.ceil(sampleRate * .08));
    const clipped = tail.reduce((n, v) => n + Number(Math.abs(v) >= .999), 0) / tail.length > ACOUSTIC_CONFIG.clippingFraction;
    const signal = resampleTail(samples, sampleRate), n = signal.length, rate = ACOUSTIC_CONFIG.sampleRate;
    const level = Math.sqrt(signal.reduce((a, b) => a + b * b, 0) / n);
    if (level < ACOUSTIC_CONFIG.minRms || clipped) { this.reset(); return empty(clipped ? "clipping" : "quiet", level, clipped); }
    const spectrum = new Float64Array(2048), imaginary = new Float64Array(2048);
    for (let i = 0; i < n; i++) spectrum[i] = signal[i] * (.5 - .5 * Math.cos(2 * Math.PI * i / (n - 1)));
    fft(spectrum, imaginary);
    const power = spectrum.map((v, i) => v * v + imaginary[i] ** 2);
    const maximum = Math.max(...power);
    const cepstrum = power.map(p => Math.log(Math.max(p, maximum * 1e-12)));
    fft(cepstrum, new Float64Array(2048), true);
    const cepstralPower = cepstrum.slice(0, 641).map(v => v * v);
    if (this.history.length && at <= this.history[this.history.length - 1].at) this.reset();
    this.history = this.history.filter(h => at - h.at <= ACOUSTIC_CONFIG.smoothingMs);
    this.history.push({ at, power: cepstralPower });
    // Temporal average in power, then a 3-bin (0.1875 ms) quefrency average, then dB.
    const db = new Float64Array(641);
    for (let q = 1; q < 640; q++) {
      let sum = 0;
      for (const h of this.history) sum += h.power[q - 1] + h.power[q] + h.power[q + 1];
      db[q] = 10 * Math.log10(Math.max(1e-24, sum / (3 * this.history.length)));
    }
    const qs = Array.from({ length: 623 }, (_, i) => i + 16); // 1–39.875 ms
    const trend = regression(qs, qs.map(q => db[q]));
    const lo = Math.ceil(rate / ACOUSTIC_CONFIG.maxF0), hi = Math.floor(rate / ACOUSTIC_CONFIG.minF0);
    let cpps = 0;
    for (let q = lo; q <= hi; q++) cpps = Math.max(cpps, db[q] - (trend.intercept + trend.slope * q));

    // Normalized cross-correlation HNR estimate, rectangular overlapping windows.
    const correlation = new Float64Array(hi + 2);
    for (let lag = lo - 1; lag <= hi + 1; lag++) {
      let cross = 0, a = 0, b = 0;
      for (let i = 0; i < n - lag; i++) { cross += signal[i] * signal[i + lag]; a += signal[i] ** 2; b += signal[i + lag] ** 2; }
      correlation[lag] = cross / (Math.sqrt(a * b) || 1);
    }
    const peaks: number[] = [];
    for (let lag = lo; lag <= hi; lag++) if (correlation[lag] >= correlation[lag - 1] && correlation[lag] > correlation[lag + 1]) peaks.push(lag);
    const max = Math.max(0, ...peaks.map(p => correlation[p]));
    const lag = peaks.find(p => correlation[p] >= Math.max(.25, max * .92));
    if (lag === undefined || cpps < 3) return { ...empty("aperiodic", level), cpps, periodicity: max };
    const left = correlation[lag - 1], mid = correlation[lag], right = correlation[lag + 1];
    const delta = bound(.5 * (left - right) / (left - 2 * mid + right || 1), -.5, .5);
    const periodicity = bound(mid - .25 * (left - right) * delta, .0001, .99999);
    const f0 = rate / (lag + delta);
    if (f0 < 70 || f0 > 700) return { ...empty("pitch-range", level), cpps };
    const hnr = 10 * Math.log10(periodicity / (1 - periodicity));
    // Evaluate Hann-windowed DFT at harmonic frequencies (not nearest FFT bins).
    const amplitude = (frequency: number) => {
      let re = 0, im = 0;
      for (let i = 0; i < n; i++) {
        const s = signal[i] * (.5 - .5 * Math.cos(2 * Math.PI * i / (n - 1)));
        const phase = 2 * Math.PI * frequency * i / rate;
        re += s * Math.cos(phase); im -= s * Math.sin(phase);
      }
      return Math.sqrt(re * re + im * im);
    };
    const h1 = amplitude(f0), h2 = amplitude(2 * f0);
    const noiseFloor = Math.sqrt(power.slice(1, 1024).sort()[Math.floor(1023 / 2)]);
    const h1h2 = periodicity >= .45 && Math.min(h1, h2) > noiseFloor * 3 && Math.min(h1, h2) > Math.max(h1, h2) * .001
      ? 20 * Math.log10(h1 / h2) : null;
    const freqs: number[] = [], levels: number[] = [];
    for (let k = 1; k * f0 <= 4000 && k <= 24; k++) {
      const amp = amplitude(k * f0);
      if (amp <= noiseFloor * 3) continue;
      freqs.push(Math.log2(k * f0 / 1000)); levels.push(20 * Math.log10(amp));
    }
    const spectralTilt = freqs.length >= 4 ? regression(freqs, levels).slope : null;
    return { cpps, hnr, h1h2, spectralTilt, f0, periodicity, rms: level, clipped: false,
      reason: h1h2 === null ? "weak-harmonics" : "estimated" };
  }
}
