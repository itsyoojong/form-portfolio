import test from 'node:test';
import assert from 'node:assert/strict';
import { AcousticExtractor, fft, ACOUSTIC_VERSION } from '../dist/acoustics.js';
const signal = ({ rate = 48000, f0 = 112, gain = .1, noise = 0, ratio = .5 } = {}) => {
  let seed = 719;
  return Float32Array.from({ length: Math.ceil(rate * .085) }, (_, i) => {
    seed = (1664525 * seed + 1013904223) >>> 0;
    const phase = 2 * Math.PI * f0 * i / rate;
    return gain * (Math.sin(phase) + ratio * Math.sin(2 * phase) + .2 * Math.sin(3 * phase) + .1 * Math.sin(4 * phase) + noise * (seed / 4294967296 * 2 - 1));
  });
};
const measure = options => {
  const extractor = new AcousticExtractor(); let result;
  for (let i = 0; i < 4; i++) result = extractor.analyze(signal(options), options?.rate ?? 48000, i * 40);
  return result;
};
test('FFT round-trip matches known complex samples', () => {
  const real = Float64Array.from([1, 2, 3, 4, 0, 0, 0, 0]), im = new Float64Array(8);
  fft(real, im); fft(real, im, true);
  real.forEach((v, i) => assert.ok(Math.abs(v - [1, 2, 3, 4, 0, 0, 0, 0][i]) < 1e-10));
});
test('known harmonic ratio gives ~6.02 dB H1-H2 and 112 Hz at 44.1/48/96 kHz', () => {
  for (const rate of [44100, 48000, 96000]) {
    const values = measure({ rate });
    assert.ok(Math.abs(values.f0 - 112) < .5, JSON.stringify(values));
    assert.ok(Math.abs(values.h1h2 - 20 * Math.log10(2)) < .2, JSON.stringify(values));
    assert.ok(values.cpps > 10); assert.ok(values.hnr > 25);
  }
});
test('shared resampling preserves the version-one acoustic reference numerics', () => {
  const snapshots = [
    [44100, { cpps: 11.062325408272066, hnr: 38.628608034177304, h1h2: 6.026923665890106,
      spectralTilt: -12.608036168644372, f0: 111.99545123513498, periodicity: .9998628866805795,
      rms: .0808079354982544, clipped: false, reason: 'estimated' }],
    [48000, { cpps: 11.886603584815946, hnr: 38.76190976661724, h1h2: 6.029058746524353,
      spectralTilt: -9.887671452056557, f0: 112.00072143799468, periodicity: .999867030733922,
      rms: .08081174302466465, clipped: false, reason: 'estimated' }],
    [96000, { cpps: 11.977517971799228, hnr: 41.871435913268904, h1h2: 6.015141372314505,
      spectralTilt: -9.916114357999346, f0: 111.99708416922836, periodicity: .9999350127463493,
      rms: .08078566766420582, clipped: false, reason: 'estimated' }],
  ];
  assert.equal(ACOUSTIC_VERSION, 'form-browser-acoustics-v1');
  for (const [rate, expected] of snapshots) {
    const actual = measure({ rate, noise: .03 });
    assert.deepEqual(Object.keys(actual).sort(), Object.keys(expected).sort());
    for (const [key, value] of Object.entries(expected)) {
      // libm/V8 may differ at the final bits across operating systems.
      if (typeof value === 'number') assert.ok(Number.isFinite(actual[key]) && Math.abs(actual[key] - value) < 1e-10, `${rate} Hz: ${key}`);
      else assert.equal(actual[key], value, key);
    }
  }
});
test('CPPS and HNR decrease with additive noise while gain does not change features', () => {
  const clean = measure({ noise: .03 }), noisy = measure({ noise: .8 });
  assert.ok(clean.cpps > noisy.cpps + 3, JSON.stringify({ clean, noisy }));
  assert.ok(clean.hnr > noisy.hnr + 10);
  const louder = measure({ noise: .03, gain: .4 });
  for (const key of ['cpps', 'hnr', 'h1h2']) assert.ok(Math.abs(clean[key] - louder[key]) < .02, key);
});
test('silence/DC, clipped, malformed and short frames abstain, never return fabricated features', () => {
  for (const samples of [new Float32Array(4096), new Float32Array(4096).fill(.3),
    new Float32Array(100), new Float32Array(4096).fill(NaN), signal({ gain: 2 })]) {
    const result = new AcousticExtractor().analyze(samples, 48000, 0);
    assert.equal(result.hnr, null); assert.equal(result.h1h2, null);
  }
});
test('reset, silence and long gaps remove preceding cepstral smoothing history', () => {
  const extractor = new AcousticExtractor();
  extractor.analyze(signal({ noise: .5 }), 48000, 0); extractor.reset();
  const expected = new AcousticExtractor().analyze(signal(), 48000, 40);
  assert.deepEqual(extractor.analyze(signal(), 48000, 40), expected);
  extractor.analyze(new Float32Array(4096), 48000, 80);
  assert.deepEqual(extractor.analyze(signal(), 48000, 120), expected);
  assert.deepEqual(extractor.analyze(signal(), 48000, 1000), expected);
});
