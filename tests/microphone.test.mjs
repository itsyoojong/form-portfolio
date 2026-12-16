import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import { MicrophoneInput } from "../dist/microphone.js";

function harness() {
  const requests = [], contexts = [], tracks = [];
  const environment = {
    getUserMedia() { return new Promise((resolve, reject) => requests.push({ resolve, reject })); },
    createContext() {
      const analyser = { fftSize: 0, smoothingTimeConstant: 0, disconnect() {},
        getFloatTimeDomainData(array) { array.fill(0.1); }, getFloatFrequencyData(array) { array.fill(-80); } };
      const context = { state: "running", sampleRate: 48000, closeCount: 0,
        async resume() {}, async close() { this.closeCount++; this.state = "closed"; },
        createAnalyser() { return analyser; },
        createMediaStreamSource() { return { connect() {}, disconnect() {} }; },
      };
      contexts.push(context); return context;
    },
  };
  function grant(index = 0) {
    const track = { readyState: "live", stopCount: 0, stop() { this.stopCount++; this.readyState = "ended"; } };
    tracks.push(track);
    requests[index].resolve({ getTracks: () => [track], getAudioTracks: () => [track] });
    return track;
  }
  return { input: new MicrophoneInput(environment), requests, contexts, tracks, grant };
}
test("release before permission resolution stops late stream", async () => {
  const h = harness(); const start = h.input.start();
  h.input.stop(); const track = h.grant();
  assert.equal(await start, false);
  assert.equal(track.stopCount, 1);
  assert.equal(h.contexts[0].state, "closed");
  assert.equal(h.input.read(0), null);
});
test("active input supplies frame, stop releases tracks and audio context", async () => {
  const h = harness(); const start = h.input.start(); const track = h.grant();
  assert.equal(await start, true);
  assert.equal(h.input.read(5).samples.length, 4096);
  h.input.stop(); h.input.stop();
  assert.equal(track.stopCount, 1);
  assert.equal(h.contexts[0].closeCount, 1);
  assert.equal(h.input.read(10), null);
});
test("new gesture cannot be overwritten by a stale permission result", async () => {
  const h = harness(); const first = h.input.start(); const second = h.input.start();
  const current = h.grant(1); assert.equal(await second, true);
  const stale = h.grant(0); assert.equal(await first, false);
  assert.equal(stale.stopCount, 1); assert.equal(current.stopCount, 0);
  assert.ok(h.input.read(0)); h.input.stop();
});
test("permission denial cleans context and permits retry", async () => {
  const h = harness(); const first = h.input.start();
  h.requests[0].reject(new Error("permission denied"));
  await assert.rejects(first, /permission denied/);
  assert.equal(h.contexts[0].state, "closed");
  const second = h.input.start(); h.grant(1);
  assert.equal(await second, true); h.input.stop();
});
test("a disconnected device cannot keep stale analysis active", async () => {
  const h = harness(); const start = h.input.start(); const track = h.grant();
  await start; track.readyState = "ended";
  assert.equal(h.input.read(0), null); h.input.stop();
});
test("release while context resume is pending ignores completion", async () => {
  const h = harness(); let resume;
  const original = h.input.env.createContext;
  h.input.env.createContext = () => {
    const context = original(); context.resume = () => new Promise(resolve => { resume = resolve; }); return context;
  };
  const start = h.input.start(); const track = h.grant();
  await Promise.resolve(); h.input.stop(); resume();
  assert.equal(await start, false); assert.equal(track.stopCount, 1);
});

test('PCM flush preserves final chunks; cancelled old flush cannot stop a new microphone', async () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'AudioWorkletNode');
  const nodes = [];
  let processorName;
  runInNewContext(await readFile(new URL('../public/voice-capture-worklet.js', import.meta.url), 'utf8'), {
    AudioWorkletProcessor: class {},
    registerProcessor(name) { processorName = name; },
  });
  assert.equal(processorName, 'form-voice-capture');
  class FakeNode {
    port = { onmessage: null, postMessage() {}, close() {} };
    constructor(_context, name) { assert.equal(name, processorName); nodes.push(this); }
    connect() {}
    disconnect() {}
  }
  Object.defineProperty(globalThis, 'AudioWorkletNode', { configurable: true, value: FakeNode });
  const h = harness();
  try {
    const start = h.input.start(); const firstTrack = h.grant(); await start;
    h.contexts[0].audioWorklet = { async addModule() {} };
    const chunks = [];
    await h.input.startPcm(chunk => chunks.push(chunk), () => {}, () => {});
    const finishing = h.input.finishPcm(); assert.equal(firstTrack.readyState, 'ended');
    nodes[0].port.onmessage({ data: { type: 'samples', samples: new Float32Array([.1, .2]) } });
    nodes[0].port.onmessage({ data: { type: 'stopped' } });
    assert.equal(await finishing, true); assert.equal(chunks.length, 1);
    const next = h.input.start(); h.grant(1); await next;
    h.contexts[1].audioWorklet = { async addModule() {} };
    await h.input.startPcm(() => {}, () => {}, () => {});
    const oldFlush = h.input.finishPcm();
    const replacement = h.input.start(); const currentTrack = h.grant(2); await replacement;
    assert.equal(await oldFlush, false); assert.equal(currentTrack.readyState, 'live');
    assert.ok(h.input.read(0));
  } finally {
    h.input.stop();
    if (original) Object.defineProperty(globalThis, 'AudioWorkletNode', original); else delete globalThis.AudioWorkletNode;
  }
});
