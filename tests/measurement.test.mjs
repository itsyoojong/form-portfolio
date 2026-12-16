import test from 'node:test';
import assert from 'node:assert/strict';
import { PitchRangeTracker, PITCH_HOLD_MS, RANGE_CONFIG, VOICE_RANGES, SpectrumReferenceLine, compareRange, note, relativeBands, isSpectrumVoice, spectrumCaptureState, SpectrumRecording, summarize } from '../dist/measurement.js';
import { detectVoice } from '../dist/voice-control.js';
import { renderPitchResult } from '../dist/measurement-ui.js';
import { JSDOM } from 'jsdom';
import { AcousticExtractor } from '../dist/acoustics.js';
const sample = f0 => ({ f0, voiced: true, confidence: 1, rms: .1 });
const signal = (rate, seconds, f0 = 220, gain = .1) => Float32Array.from({ length: Math.round(rate * seconds) }, (_, i) => {
  const p = 2 * Math.PI * f0 * i / rate;
  return gain * (Math.sin(p) + .5 * Math.sin(p * 2) + .2 * Math.sin(p * 3) + .1 * Math.sin(p * 4));
});
test('range ignores brief extremes, silence, stale timestamps and clipping; accepts stable endpoints', () => {
  const range = new PitchRangeTracker('low');
  assert.equal(PITCH_HOLD_MS, 1300);
  for (let t = 0; t < 1300; t += 20) range.update(sample(220), t);
  assert.equal(range.best, null);
  range.update(sample(220), 1300); assert.equal(range.best, 220);
  range.update(sample(80), 1360); range.update(sample(220), 1420); assert.equal(range.best, 220);
  for (let t = 1480; t <= 2800; t += 60) range.update(sample(110), t);
  assert.equal(range.best, 110);
  const interrupted = new PitchRangeTracker('high');
  interrupted.update(sample(440), 0); interrupted.update(sample(440), 2000);
  assert.equal(interrupted.best, null);
  for (let t = 2060; t < 2660; t += 60) interrupted.update(sample(440), t, true);
  assert.equal(interrupted.best, null);
  interrupted.update(null, 2660); assert.equal(interrupted.progress, 0);
  assert.equal(note(440), 'A4'); assert.equal(note(null), '—');
});
test('reference comparison is semitone-based, handles ambiguous/narrow/outlying ranges without inventing a type', () => {
  const hz = n => 440 * 2 ** ((n - 69) / 12);
  VOICE_RANGES.forEach((r, i) => assert.deepEqual(compareRange(hz(r.low), hz(r.high)).matches, [i]));
  assert.deepEqual(compareRange(hz(41.5), hz(65.5)).matches, [0, 1]);
  assert.equal(compareRange(220, 230).reason, 'narrow');
  assert.equal(compareRange(50, 1500).reason, 'distant');
  for (const pair of [[NaN, 440], [100, Infinity], [440, 220], [0, 440], [40, 440]]) assert.equal(compareRange(...pair).reason, 'invalid');
});
test('result graph preserves measured endpoints on one semitone axis and leaves insufficient evidence unclassified', () => {
  const dom = new JSDOM('<section id="result"></section>');
  const previous = globalThis.document; globalThis.document = dom.window.document;
  try {
    const root = document.getElementById('result');
    renderPitchResult(root, 98, 392);
    const graph = root.querySelector('svg'), actual = graph.querySelector('.measured-line');
    const selected = graph.querySelector('.selected-line');
    assert.equal(root.querySelector('.is-selected').textContent, 'Baritone');
    assert.ok(Math.abs(Number(actual.getAttribute('x1')) - Number(selected.getAttribute('x1'))) < .1);
    assert.ok(Math.abs(Number(actual.getAttribute('x2')) - Number(selected.getAttribute('x2'))) < .1);
    renderPitchResult(root, 98, 392); assert.equal(root.querySelector('svg'), graph);
    renderPitchResult(root, 220, 230);
    assert.equal(root.querySelector('.selected-line'), null);
    assert.equal(root.querySelector('.pitch-type-reel'), null);
    assert.match(root.querySelector('[role="status"]').textContent, /비교할 음역이 좁아요/);
    renderPitchResult(root, 50, 1500);
    const wide = root.querySelector('.measured-line');
    assert.ok(Number(wide.getAttribute('x1')) >= 100);
    assert.ok(Number(wide.getAttribute('x2')) <= 610);
    assert.equal(root.querySelector('.selected-line'), null);
    renderPitchResult(root, null, null);
    assert.equal(root.hidden, true); assert.equal(root.children.length, 0);
  } finally { globalThis.document = previous; dom.window.close(); }
});
test('silence and discontinuities restart the whole 1.3-second hold instead of accumulating separate attempts', () => {
  const range = new PitchRangeTracker('high');
  for (let t = 0; t <= 1200; t += 60) range.update(sample(440), t);
  range.update(null, 1260);
  for (let t = 1320; t <= 2520; t += 60) range.update(sample(440), t);
  assert.equal(range.best, null);
  range.update(sample(440), 2580); range.update(sample(440), 2640);
  assert.equal(range.best, 440);
});
test('guided detector supports low and high synthetic notes without changing game limits', () => {
  for (const rate of [44100, 48000]) for (const f0 of [55, 110, 440, 1000, 1400]) {
    const result = detectVoice({ samples: signal(rate, .085, f0), spectrum: new Float32Array(1), sampleRate: rate, at: 0 }, RANGE_CONFIG);
    assert.ok(result.voiced, `${rate}/${f0}`); assert.ok(Math.abs(result.f0 - f0) / f0 < .02);
  }
});
test('relative band shape retains gain invariance and missing signal stays missing', () => {
  const a = relativeBands(signal(48000, .08, 220, .05), 48000), b = relativeBands(signal(48000, .08, 220, .2), 48000);
  a.forEach((v, i) => assert.ok(Math.abs(v - b[i]) < .01));
  assert.equal(relativeBands(new Float32Array(3840), 48000), null);
  assert.equal(relativeBands(new Float32Array(3840).fill(.3), 48000), null);
  assert.equal(relativeBands(new Float32Array(3840).fill(NaN), 48000), null);
});
test('automatic capture finds one sustained utterance, retains original times and rejects disconnected bursts', () => {
  const frames = (start, seconds, usable = true) => Array.from({ length: Math.round(seconds / .04) }, (_, i) => {
    const at = start + i * .04;
    return { startSample: Math.round(at * 16000), endSample: Math.round((at + .08) * 16000), startSec: at, endSec: at + .08,
      bands: usable ? new Array(16).fill(-15) : null,
      acoustic: { rms: .05, clipped: false, cpps: 6, periodicity: .3, hnr: -3.68, h1h2: null, spectralTilt: null, f0: 220, reason: 'estimated' } };
  });
  const capture = spectrumCaptureState([...frames(0, .8, false), ...frames(.8, 3)]);
  assert.equal(capture.complete, true);
  assert.equal(capture.selection.startSample, 12800);
  assert.ok(capture.selection.validSeconds >= 2.4 - 1e-6 && capture.selection.validSeconds < 2.45);
  assert.equal(capture.selection.endSample / 16000, capture.selection.endSec);
  assert.equal(spectrumCaptureState([...frames(0, .6), ...frames(1, .6), ...frames(2, .6)]).selection, null);
  assert.equal(spectrumCaptureState(frames(0, 3).map(f => ({ ...f, acoustic: { ...f.acoustic, clipped: true } }))).selection, null);
  assert.equal(spectrumCaptureState(frames(0, 3).map(f => ({ ...f, acoustic: { ...f.acoustic, periodicity: .05 } }))).selection, null);
  assert.equal(spectrumCaptureState([...frames(0, 1.6), ...frames(1.64, .4, false)]).complete, true);
});
test('capture rejects missing comparison features while retaining weak-harmonic breathy input', () => {
  const sampleRate = 48000;
  const noisy = noise => {
    let seed = 719;
    return Float32Array.from({ length: 4096 }, (_, i) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const phase = 2 * Math.PI * 112 * i / sampleRate;
      return .04 * (Math.sin(phase) + .5 * Math.sin(phase * 2) + noise * (seed / 2 ** 32 * 2 - 1));
    });
  };
  const frame = noise => {
    const samples = noisy(noise);
    return {
      acoustic: new AcousticExtractor().analyze(samples, sampleRate, 0),
      bands: relativeBands(samples, sampleRate),
      startSample: 0, endSample: 3840, startSec: 0, endSec: .08,
    };
  };
  const insufficient = frame(5);
  assert.ok(insufficient.acoustic.cpps > 3);
  assert.ok(insufficient.acoustic.periodicity > .12);
  assert.equal(insufficient.acoustic.hnr, null);
  assert.equal(isSpectrumVoice(insufficient), false);
  const frames = Array.from({ length: 70 }, (_, i) => ({
    ...insufficient, startSample: i * 1920, endSample: i * 1920 + 3840,
    startSec: i * .04, endSec: i * .04 + .08,
  }));
  assert.equal(spectrumCaptureState(frames).selection, null);
  assert.equal(spectrumCaptureState(frames).complete, false);
  assert.equal(summarize(frames, 0, 3).count, 0);

  const breathy = frame(3);
  assert.equal(breathy.acoustic.h1h2, null);
  assert.ok(Number.isFinite(breathy.acoustic.hnr));
  assert.equal(isSpectrumVoice(breathy), true);
  for (const bands of [new Array(15).fill(-20), new Array(16).fill(NaN)]) {
    assert.equal(isSpectrumVoice({ ...breathy, bands }), false);
  }
  assert.equal(isSpectrumVoice({ ...breathy, acoustic: { ...breathy.acoustic, hnr: NaN } }), false);
});
test('reference line locates endpoints and intermediate sounds, abstains on identical/missing/off-axis evidence', () => {
  const a = { bands: new Array(16).fill(-20), cpps: 12, hnr: 20, rms: .1, f0: 110 };
  const h = { ...a, cpps: 6, hnr: 0 };
  const line = new SpectrumReferenceLine(a, h);
  assert.equal(line.usable, true);
  assert.equal(line.locate(a), 0); assert.equal(line.locate(h), 1);
  assert.equal(line.locate({ ...a, cpps: 9, hnr: 10 }), .5);
  assert.equal(line.locate({ ...a, rms: .8, f0: 900 }), 0, 'pitch and gain are not coordinates');
  assert.equal(line.locate({ ...a, hnr: null }), null);
  assert.equal(line.locate({ ...a, bands: new Array(16).fill(NaN) }), null);
  assert.equal(line.locate({ ...a, bands: new Array(16).fill(20) }), null);
  assert.equal(line.locate({ ...h, hnr: -40 }), null);
  assert.equal(new SpectrumReferenceLine(a, a).usable, false);
  assert.equal(new SpectrumReferenceLine(a, { ...h, cpps: null }).usable, false);
});
test('PCM collection preserves original samples, deterministic windows, bounds and selected evidence', async () => {
  const pcm = signal(16000, .6), recording = new SpectrumRecording(16000), same = new SpectrumRecording(16000);
  recording.append(pcm.slice(0, 1337)); recording.append(pcm.slice(1337)); same.append(pcm);
  assert.deepEqual(recording.frames, same.frames);
  assert.equal(recording.duration, .6);
  for (const f of recording.frames) {
    assert.equal(f.startSample / 16000, f.startSec); assert.equal(f.endSample / 16000, f.endSec);
    assert.ok(f.endSample <= pcm.length);
  }
  const wav = new DataView(await recording.wav().arrayBuffer());
  assert.equal(wav.getUint32(24, true), 16000); assert.equal(wav.getUint16(20, true), 3);
  for (let i = 0; i < pcm.length; i++) assert.equal(wav.getFloat32(44 + i * 4, true), pcm[i]);
  assert.equal(summarize(recording.frames, 2, 3).bands, null);
  const selected = summarize(recording.frames, .12, .4);
  assert.equal(selected.count, recording.frames.filter(f => f.startSec >= .12 && f.endSec <= .4).length);
  assert.ok(selected.hnr !== null);
  assert.throws(() => recording.append(new Float32Array(16000 * 20)), /limit/);
});
