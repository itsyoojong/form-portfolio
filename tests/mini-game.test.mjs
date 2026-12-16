import test from "node:test";
import assert from "node:assert/strict";
import { detectVoice, VoiceControlEngine } from "../dist/voice-control.js";
import { MiniGameEngine, PhraseCapture, recommendGame } from "../dist/mini-game.js";
import { mockAnalysis } from "../dist/core.js";

const sample = (f0 = 220, rms = .06) => ({ f0, rms, voiced: true, confidence: .99 });
const control = (valid = true, offset = 0) => ({ valid, candidate: valid, offset, referenceF0: 220, activeMs: valid ? 20 : 0 });
const target = mockAnalysis(0, [1, 1, 1, 1]);
function steps(engine, value, count) { let state; for (let i = 0; i < count; i++) state = engine.update(value, 20); return state; }
function wave(f0, amplitude = .1, rate = 48000) {
  return { samples: Float32Array.from({ length: 2048 }, (_, i) => amplitude * (Math.sin(i * 2 * Math.PI * f0 / rate) + .3 * Math.sin(i * 4 * Math.PI * f0 / rate))),
    spectrum: new Float32Array(1024), sampleRate: rate, at: 0 };
}
test("voice detector rejects silence, DC, weak input and deterministic broadband noise", () => {
  const silence = wave(220, 0); assert.equal(detectVoice(silence).voiced, false);
  const dc = { ...silence, samples: new Float32Array(2048).fill(.1) }; assert.equal(detectVoice(dc).voiced, false);
  assert.equal(detectVoice(wave(220, .001)).voiced, false);
  let seed = 12345;
  const noise = { ...silence, samples: Float32Array.from({ length: 2048 }, () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return (seed / 2 ** 32 - .5) * .5;
  }) };
  assert.equal(detectVoice(noise).voiced, false);
});
test("voice detector finds synthetic harmonic F0 at 44.1/48 kHz", () => {
  for (const rate of [44100, 48000]) for (const f0 of [110, 220, 440]) {
    const result = detectVoice(wave(f0, .1, rate));
    assert.equal(result.voiced, true);
    assert.ok(Math.abs(result.f0 - f0) < 3);
  }
});
test("anti-alias filtering rejects upper-band tones while preserving vocal F0", () => {
  for (const sampleRate of [44100, 48000, 96000, 192000]) {
    const count = Math.ceil(sampleRate * .085);
    const tone = frequency => Float32Array.from({ length: count }, (_, i) =>
      .1 * Math.sin(2 * Math.PI * frequency * i / sampleRate));
    const frame = samples => ({ samples, spectrum: new Float32Array(1), sampleRate, at: 0 });
    const high = tone(11780);
    assert.equal(detectVoice(frame(high)).voiced, false, `${sampleRate} Hz upper-band tone`);
    const voice = tone(220);
    const clean = detectVoice(frame(voice));
    assert.equal(clean.voiced, true);
    assert.ok(Math.abs(clean.f0 - 220) < 1);
    const mixed = voice.map((value, i) => value + high[i] * 2);
    const result = detectVoice(frame(mixed));
    assert.equal(result.voiced, true);
    assert.ok(Math.abs(result.f0 - 220) < 1, `${sampleRate} Hz voice with interference`);
  }
});
test("calibration/attack/release gate and frozen reference survive silence", () => {
  const engine = new VoiceControlEngine();
  assert.equal(steps(engine, sample(), 5).valid, false);
  assert.equal(steps(engine, sample(), 20).valid, true);
  assert.equal(steps(engine, null, 5).valid, true);
  const paused = steps(engine, null, 10); assert.equal(paused.valid, false);
  assert.equal(paused.referenceF0, 220);
  assert.equal(steps(engine, sample(440), 4).valid, false);
  const resumed = steps(engine, sample(440), 50);
  assert.equal(resumed.valid, true); assert.equal(resumed.referenceF0, 220);
  assert.ok(resumed.offset > 11.9);
});
test("weak-confidence input cannot progress a round", () => {
  const engine = new VoiceControlEngine();
  assert.equal(steps(engine, { ...sample(), confidence: .2 }, 100).valid, false);
  assert.equal(steps(engine, { ...sample(), f0: NaN }, 100).valid, false);
});
test("silence freezes both coordinates, elapsed time and light; only continuous hold resets", () => {
  const game = new MiniGameEngine("flow");
  let before;
  for (let i = 0; i < 450; i++) before = game.update(control(), target, 20);
  assert.ok(before.glow > .9); assert.ok(before.holdMs >= 8000);
  let paused;
  for (let i = 0; i < 100; i++) paused = game.update(control(false, 10), null, 20);
  for (const key of ["distance", "pitch", "elapsedMs", "glow"]) assert.equal(paused[key], before[key]);
  assert.equal(paused.holdMs, 0); assert.equal(paused.complete, false);
  assert.ok(game.update(control(), target, 20).distance > paused.distance);
});
test("loudness cannot change speed and long wall-time silence cannot finish a game", () => {
  const quietControl = new VoiceControlEngine(), loudControl = new VoiceControlEngine();
  const quiet = new MiniGameEngine("pitch"), loud = new MiniGameEngine("pitch");
  for (let i = 0; i < 100; i++) {
    quiet.update(quietControl.update(sample(220, .03), 20), target, 20);
    loud.update(loudControl.update(sample(220, .3), 20), target, 20);
  }
  assert.equal(quiet.snapshot().distance, loud.snapshot().distance);
  for (let i = 0; i < 2000; i++) quiet.update(control(false), null, 20);
  assert.equal(quiet.snapshot().complete, false);
});
test("resonance freezes its last geometry then returns to dots after 1.8 seconds", () => {
  const game = new MiniGameEngine("resonance");
  let active;
  for (let i = 0; i < 100; i++) active = game.update(control(), target, 20);
  let frozen;
  for (let i = 0; i < 50; i++) frozen = game.update(control(false), null, 20);
  assert.deepEqual(frozen.balance, active.balance);
  for (let i = 0; i < 100; i++) frozen = game.update(control(false), null, 20);
  assert.deepEqual(frozen.balance.heights, [58, 58, 58, 58]);
  assert.equal(frozen.elapsedMs, active.elapsedMs);
});
test("summary uses sustained markers, recommends one game and preserves snapshot immutability", () => {
  const capture = new PhraseCapture("mock");
  for (let i = 0; i < 20; i++) capture.update(control(), mockAnalysis(.8, [1, 1, 1, 1]), 20);
  capture.update(control(false), null, 20);
  assert.equal(capture.snapshot().markers.length, 0);
  for (let i = 0; i < 100; i++) capture.update(control(), mockAnalysis(.8, [1, 1, 1, 1]), 20);
  const first = capture.snapshot();
  assert.equal(recommendGame(first).kind, "flow");
  first.markers[0].endMs = -1; first.trace.push(1000);
  assert.ok(capture.snapshot().markers[0].endMs > 0);
  assert.ok(!capture.snapshot().trace.includes(1000));
});
test("missing features remain missing and neutral evidence gets an explicit fallback", () => {
  const capture = new PhraseCapture("mic");
  for (let i = 0; i < 400; i++) capture.update(control(), null, 20);
  assert.equal(capture.snapshot().meanB, null); assert.equal(capture.snapshot().meanT, null);
  assert.equal(recommendGame(capture.snapshot()).fallback, true);
  assert.equal(capture.complete, true);
});

test("Flow counts sustained exit episodes, rearms only after stable return and ends on three exits", () => {
  const game = new MiniGameEngine("flow");
  for (let i = 0; i < 10; i++) game.update(control(true, 10), null, 20);
  assert.equal(game.snapshot().exits, 0);
  for (let i = 0; i < 20; i++) game.update(control(), null, 20);
  for (let exit = 1; exit <= 3; exit++) {
    for (let i = 0; i < 20; i++) game.update(control(true, 10), null, 20);
    assert.equal(game.snapshot().exits, exit);
    if (exit < 3) {
      for (let i = 0; i < 20; i++) game.update(control(true, 10), null, 20);
      assert.equal(game.snapshot().exits, exit, "one continuous departure is one exit");
      for (let i = 0; i < 20; i++) game.update(control(), null, 20);
    }
  }
  const failed = game.snapshot();
  assert.equal(failed.failed, true); assert.equal(failed.failureReason, "exits");
  assert.equal(failed.complete, false);
  assert.deepEqual(game.update(control(), target, 20), failed);
});
test("Flow cannot complete outside the road; silence and release tails incur no penalties", () => {
  const game = new MiniGameEngine("flow");
  for (let i = 0; i < 25; i++) game.update(control(true, 10), null, 20);
  const before = game.snapshot();
  for (let i = 0; i < 100; i++) game.update({ ...control(true, 10), candidate: false }, null, 20);
  assert.equal(game.snapshot().exits, before.exits);
  assert.equal(game.snapshot().offPathMs, before.offPathMs);
  assert.equal(game.snapshot().distance, before.distance);
  for (let i = 0; i < 125; i++) game.update(control(true, 10), null, 20);
  assert.equal(game.snapshot().failed, true);
  assert.equal(game.snapshot().failureReason, "off-path");
  assert.equal(game.snapshot().exits, 1);
});
test("brief boundary reentries do not consume extra lives; a fresh round resets failure", () => {
  const game = new MiniGameEngine("flow");
  for (let i = 0; i < 20; i++) game.update(control(true, 10), null, 20);
  for (let i = 0; i < 5; i++) game.update(control(), null, 20);
  for (let i = 0; i < 20; i++) game.update(control(true, 10), null, 20);
  assert.equal(game.snapshot().exits, 1);
  const fresh = new MiniGameEngine("flow").snapshot();
  assert.equal(fresh.exits, 0); assert.equal(fresh.failed, false);
  const pitch = new MiniGameEngine("pitch");
  for (let i = 0; i < 200; i++) pitch.update(control(true, 10), null, 20);
  assert.equal(pitch.snapshot().failed, false);
});
