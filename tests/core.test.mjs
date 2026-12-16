import test from "node:test";
import assert from "node:assert/strict";
import { DemoAudioAdapter, EnergyGate, FeedbackEngine, microOffset, mockAnalysis, scoresFromT } from "../dist/core.js";

const target = mockAnalysis(0, [1, 1, 1, 1]);
function advance(engine, analysis, ms) {
  let state;
  for (let elapsed = 0; elapsed < ms; elapsed += 20) state = engine.update(analysis, 20);
  return state;
}
test("B changes clarity without changing T geometry", () => {
  const a = new FeedbackEngine(), b = new FeedbackEngine();
  const blurry = advance(a, mockAnalysis(0.9, scoresFromT(0.3)), 2000);
  const clear = advance(b, mockAnalysis(0, scoresFromT(0.3)), 2000);
  assert.deepEqual(blurry.heights, clear.heights);
  assert.ok(blurry.blur > 8 && clear.blur < 0.01);
  assert.ok(blurry.opacity < clear.opacity);
});
test("T converges all four bar heights, independent of B", () => {
  const engine = new FeedbackEngine();
  const unequal = advance(engine, mockAnalysis(0, scoresFromT(0)), 2000);
  assert.ok(Math.max(...unequal.heights) - Math.min(...unequal.heights) > 150);
  const equal = advance(engine, target, 2000);
  assert.ok(Math.max(...equal.heights) - Math.min(...equal.heights) < 0.1);
});
test("entry requires smoothed evidence plus 400 ms dwell", () => {
  const engine = new FeedbackEngine();
  assert.equal(advance(engine, target, 400).locked, false);
  assert.equal(advance(engine, target, 600).locked, true);
});
test("one bad sub-score blocks target even if the average is high", () => {
  const state = advance(new FeedbackEngine(), mockAnalysis(0, [1, 1, 0.7, 1]), 4000);
  assert.equal(state.locked, false);
});
test("positive and negative B outside target prevent lock", () => {
  for (const value of [-0.5, 0.5]) {
    assert.equal(advance(new FeedbackEngine(), mockAnalysis(value, [1, 1, 1, 1]), 3000).locked, false);
  }
});
test("brief invalid audio is tolerated, sustained silence releases", () => {
  const engine = new FeedbackEngine();
  advance(engine, target, 2000);
  assert.equal(advance(engine, null, 200).locked, true);
  const released = advance(engine, null, 1500);
  assert.equal(released.locked, false);
  assert.ok(released.glow < 0.01);
});
test("hysteresis keeps a marginal target without flicker", () => {
  const engine = new FeedbackEngine();
  advance(engine, target, 2000);
  assert.equal(advance(engine, mockAnalysis(0.21, [0.81, 0.81, 0.81, 0.81]), 3000).locked, true);
});
test("longer dwell increases glow gradually and reset removes it", () => {
  const engine = new FeedbackEngine();
  const first = advance(engine, target, 1100);
  const stable = advance(engine, target, 3200);
  assert.ok(stable.glow > first.glow && stable.glow > 0.98);
  engine.reset();
  assert.equal(engine.update(null, 20).glow, 0);
});
test("single-frame jumps are smoothed and long suspended frames cannot lock", () => {
  const engine = new FeedbackEngine();
  const first = engine.update(mockAnalysis(-1, scoresFromT(0)), 16);
  assert.ok(first.b < 0 && first.b > -0.15);
  assert.ok(first.presence > 0 && first.presence < 0.2);
  assert.equal(engine.update(target, 100000).locked, false);
});
test("NaN evidence cannot lock or poison UI state", () => {
  const state = advance(new FeedbackEngine(), { ...target, b: NaN }, 1000);
  assert.equal(state.valid, false);
  assert.ok(Number.isFinite(state.blur));
  const invalidScores = advance(new FeedbackEngine(), { ...target, scores: [1, NaN, 1, 1] }, 1000);
  assert.equal(invalidScores.locked, false);
});
test("silence fails gate and retains unimplemented features as null", () => {
  const frame = { samples: new Float32Array(2048), spectrum: new Float32Array(1024).fill(-Infinity), sampleRate: 48000, at: 0 };
  const valid = new EnergyGate().evaluate(frame);
  assert.equal(valid, false);
  const analysis = new DemoAudioAdapter().analyze(frame, valid);
  assert.equal(analysis.kind, "audio-proxy");
  assert.equal(analysis.valid, false);
  assert.ok(Object.values(analysis.features).every(value => value === null));
  assert.ok(analysis.scores.every(value => Number.isFinite(value) && value >= 0 && value <= 1));
});
test("synthetic periodic audio drives bounded display proxies, not invented formants", () => {
  const samples = Float32Array.from({ length: 2048 }, (_, i) => 0.1 * Math.sin(2 * Math.PI * 220 * i / 48000));
  const spectrum = new Float32Array(1024).fill(-100); spectrum[10] = -20;
  const frame = { samples, spectrum, sampleRate: 48000, at: 0 };
  const valid = new EnergyGate().evaluate(frame);
  assert.equal(valid, true);
  const analysis = new DemoAudioAdapter().analyze(frame, valid);
  assert.equal(analysis.b, null);
  assert.ok(analysis.features.spectralCentroid > 200);
  assert.equal(analysis.features.f1, null);
  assert.equal(analysis.features.cpps, null);
});

test("idle is four exact clean circles, without texture, motion or glow", () => {
  const state = advance(new FeedbackEngine(), null, 1000);
  assert.deepEqual(state.heights, [58, 58, 58, 58]);
  assert.equal(state.presence, 0);
  for (const key of ["blur", "grain", "jitter", "glow"]) assert.equal(state[key], 0);
  assert.ok(state.opacity > 0.95);
  assert.equal(state.locked, false);
});
test("positive B is blurred, negative B is textured, zero is clean with identical geometry", () => {
  const at = value => advance(new FeedbackEngine(), mockAnalysis(value, scoresFromT(0.4)), 3000);
  const negative = at(-0.9), positive = at(0.9), clean = at(0);
  assert.ok(positive.blur > 9); assert.equal(positive.grain, 0); assert.equal(positive.jitter, 0);
  assert.equal(negative.blur, 0); assert.ok(negative.grain > 0.85); assert.ok(negative.jitter > 2);
  assert.equal(clean.blur, 0); assert.equal(clean.grain, 0); assert.equal(clean.jitter, 0);
  assert.deepEqual(negative.heights, positive.heights);
  assert.deepEqual(positive.heights, clean.heights);
});
test("input and silence morph continuously; settled silence removes all surface effects", () => {
  const engine = new FeedbackEngine();
  const first = engine.update(mockAnalysis(0.9, [1, 1, 1, 1]), 20);
  assert.ok(first.heights[1] > 58 && first.heights[1] < 100);
  const full = advance(engine, mockAnalysis(0.9, [1, 1, 1, 1]), 1500);
  const fading = engine.update(null, 20);
  assert.ok(fading.heights[1] < full.heights[1] && fading.heights[1] > 58);
  const idle = advance(engine, null, 1000);
  assert.deepEqual(idle.heights, [58, 58, 58, 58]);
  assert.equal(idle.grain, 0); assert.equal(idle.blur, 0); assert.equal(idle.jitter, 0);
});
test("target contracts back into unlit dots after no input", () => {
  const engine = new FeedbackEngine(); advance(engine, target, 3000);
  const idle = advance(engine, null, 1000);
  assert.equal(idle.locked, false); assert.equal(idle.glow, 0);
  assert.deepEqual(idle.heights, [58, 58, 58, 58]);
});
test("jitter never exceeds 2.4 px and reduced motion disables it", () => {
  for (let at = 0; at < 3000; at += 17) {
    for (let index = 0; index < 4; index++) {
      const point = microOffset(10, at, index);
      assert.ok(Math.hypot(point.x, point.y) <= 2.4);
      assert.deepEqual(microOffset(2.4, at, index, true), { x: 0, y: 0 });
    }
  }
});
test("a louder pure tone cannot invent pressed voice or a calibrated B score", () => {
  const makeFrame = amplitude => ({
    samples: Float32Array.from({ length: 4096 }, (_, i) => amplitude * Math.sin(2 * Math.PI * 112 * i / 48000)),
    spectrum: new Float32Array(2048).fill(-60), sampleRate: 48000, at: 0,
  });
  for (const amplitude of [.04, .4]) {
    const result = new DemoAudioAdapter().analyze(makeFrame(amplitude), true);
    assert.equal(result.b, null);
    assert.equal(result.features.h1h2, null);
    assert.ok(result.features.cpps > 0);
  }
});
test("missing B evidence never becomes a neutral target", () => {
  const result = advance(new FeedbackEngine(), { ...target, b: null }, 5000);
  assert.equal(result.valid, false); assert.equal(result.locked, false); assert.equal(result.glow, 0);
});
