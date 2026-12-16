import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { JSDOM } from "jsdom";


const html = await readFile(new URL("../index.html", import.meta.url), "utf8");
let trial = 0;
async function setup(networkSpy, guidePreference = null) {
  const dom = new JSDOM(html, { url: "http://localhost:4174", pretendToBeVisual: true });
  const { window } = dom;
  if (guidePreference !== null) window.localStorage.setItem('form:guided-intro:v1', guidePreference);
  const tracks = [], requests = [], contexts = [], denials = [];
  let level = 0.1, frequency = 112, noiseAmount = .3;
  const worklets = [];
  window.HTMLMediaElement.prototype.pause = function () {};
  window.HTMLMediaElement.prototype.load = function () {};
  window.HTMLMediaElement.prototype.play = async function () {};
  class FakeWorklet {
    port = { onmessage: null, close() {}, postMessage: () => { queueMicrotask(() => this.port.onmessage?.({ data: { type: 'stopped' } })); } };
    constructor() { worklets.push(this); }
    connect() {}
    disconnect() {}
  }
  const motion = { matches: false };
  window.matchMedia = () => motion;
  Object.defineProperty(window.navigator, "mediaDevices", { value: {
    getUserMedia: () => new Promise((resolve, reject) => { requests.push(resolve); denials.push(reject); }),
  } });
  class FakeAudioContext {
    state = "running";
    sampleRate = 48000;
    audioWorklet = { async addModule() {} };
    constructor() { contexts.push(this); }
    async resume() {}
    async close() { this.state = "closed"; }
    createAnalyser() { return { disconnect() {}, getFloatTimeDomainData(a) {
      let seed = 111;
      a.forEach((_, i) => {
        seed = (seed * 1664525 + 1013904223) >>> 0;
        const phase = 2 * Math.PI * frequency * i / 48000;
        a[i] = level * (Math.sin(phase) + .4 * Math.sin(2 * phase) + .2 * Math.sin(3 * phase) + noiseAmount * (seed / 4294967296 * 2 - 1));
      });
    }, getFloatFrequencyData(a) { a.fill(-80); } }; }
    createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
  }
  const callbacks = new Map(); let id = 0, time = 0;
  const replacements = { window, document: window.document, navigator: window.navigator,
    ...(networkSpy ? { fetch: networkSpy } : {}),
    HTMLElement: window.HTMLElement, Node: window.Node, AudioContext: FakeAudioContext,
    AudioWorkletNode: FakeWorklet,
    requestAnimationFrame: callback => { callbacks.set(++id, callback); return id; },
    cancelAnimationFrame: key => callbacks.delete(key),
  };
  const original = new Map();
  for (const [key, value] of Object.entries(replacements)) {
    original.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }
  trial++;
  await import(new URL(`../dist/app.js?test=${trial}`, import.meta.url).href);
  const $ = selector => window.document.querySelector(selector);
  $("#hold-surface").setPointerCapture = () => {};
  function step(count = 1) {
    for (let i = 0; i < count; i++) {
      time += 20; const pending = [...callbacks.values()]; callbacks.clear();
      pending.forEach(callback => callback(time));
    }
  }
  async function grant(index = 0) {
    const track = { readyState: "live", stopped: false, stop() { this.stopped = true; this.readyState = "ended"; } };
    tracks.push(track); requests[index]({ getTracks: () => [track], getAudioTracks: () => [track] });
    await new Promise(resolve => setImmediate(resolve)); return track;
  }
  function key(type, key, code = key) { window.dispatchEvent(new window.KeyboardEvent(type, { key, code, bubbles: true })); }
  function pointer(type, pointerType = "touch") {
    const event = new window.Event(type, { bubbles: true, cancelable: true });
    Object.defineProperties(event, { button: { value: 0 }, pointerId: { value: 7 }, pointerType: { value: pointerType } });
    $("#hold-surface").dispatchEvent(event);
  }
  function close() {
    window.dispatchEvent(new window.Event("pagehide")); dom.window.close();
    for (const [key, descriptor] of original) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  }
  return { $, window, key, pointer, grant, step, requests, contexts, close, motion, worklets, denials,
    setFrequency: value => { frequency = value; }, setLevel: value => { level = value; }, setNoiseAmount: value => { noiseAmount = value; } };
}

test("pitch range menu follows Mini game, opens its entry, and returns without capturing audio", async () => {
  const ui = await setup();
  try {
    assert.equal(ui.$("#menu-mini-game").nextElementSibling.id, "menu-pitch-range");
    ui.$("#menu-toggle").click();
    ui.$("#menu-pitch-range").click();
    assert.equal(ui.$("#main-menu").hidden, true);
    assert.equal(ui.$("#main-stage").hidden, true);
    assert.equal(ui.$("#mini-workspace").hidden, true);
    assert.equal(ui.$("#pitch-workspace").hidden, false);
    assert.equal(ui.window.document.activeElement.id, "pitch-title");
    ui.key("keydown", "Shift", "ShiftLeft");
    assert.equal(ui.requests.length, 0);
    ui.$("#pitch-back").click();
    assert.equal(ui.$("#pitch-workspace").hidden, true);
    assert.equal(ui.$("#main-stage").hidden, false);
    ui.$("#menu-pitch-range").click();
    ui.$("#menu-mini-game").click();
    assert.equal(ui.$("#pitch-workspace").hidden, true);
    assert.equal(ui.$("#mini-workspace").hidden, false);
  } finally { ui.close(); }
});

test('guided pitch measures stable low/high notes, stops tracks and shows a range', async () => {
  const ui = await setup();
  try {
    ui.$('#menu-pitch-range').click();
    assert.equal(ui.$('#measure-start').textContent, '낮은음 부터 측정 시작');
    assert.equal(ui.$('#measure-instruction').textContent, '편한 음정에서부터 내가 낼 수 있는 가장 낮은 음정을 잠시 유지해주세요.');
    assert.deepEqual([...ui.$('.measure-actions').children].filter(b => !b.hidden).map(b => b.id), ['measure-start']);
    assert.equal(ui.$('#measure-detail').hidden, true);
    assert.equal(ui.$('#measure-privacy').hidden, true);
    ui.$('#measure-start').click(); const lowTrack = await ui.grant();
    assert.deepEqual([...ui.$('.measure-actions').children].filter(b => !b.hidden).map(b => b.textContent), ['다시하기', '다음']);
    ui.step(50); assert.equal(ui.$('#measure-confirm').disabled, true);
    ui.step(25); assert.equal(ui.$('#measure-confirm').disabled, false);
    ui.$('#measure-confirm').click(); assert.equal(lowTrack.stopped, true);
    assert.match(ui.$('#measure-step').textContent, /높은 음/);
    assert.equal(ui.$('#measure-instruction').textContent, '내가 낼 수 있는 가장 높은 음정을 유지해주세요.');
    ui.setFrequency(440); const highTrack = await ui.grant(1);
    ui.step(50); assert.equal(ui.$('#measure-confirm').disabled, true);
    ui.step(25); ui.$('#measure-confirm').click();
    assert.equal(highTrack.stopped, true);
    assert.equal(ui.$('#measure-note').textContent, 'A4');
    assert.match(ui.$('.pitch-result-range').textContent, /A2 ~ A4/);
    assert.match(ui.$('.pitch-type-reel .is-selected').textContent, /Baritone/);
    assert.equal(ui.$('.pitch-graph-reel').children.length, 4);
    assert.match(ui.$('.pitch-graph-window').getAttribute('aria-label'), /이번 측정 A2에서 A4/);
    assert.equal(ui.$('#measure-needle').hidden, false);
    assert.match(ui.$('#measure-instruction').textContent, /이번에 확인한 범위/);
    const reel = ui.$('.pitch-type-reel');
    ui.window.dispatchEvent(new ui.window.Event('blur'));
    assert.equal(ui.$('.pitch-type-reel'), reel, 'same result does not restart animation on pause');
    ui.$('#measure-reset').click();
    assert.equal(ui.$('#pitch-result').hidden, true);
    assert.equal(ui.$('#pitch-result').children.length, 0);
    assert.equal(ui.$('#measure-needle').hidden, true);
  } finally { ui.close(); }
});

test('pitch retry discards the current endpoint, keeps confirmed low note and starts a fresh hold', async () => {
  const ui = await setup();
  try {
    ui.$('#menu-pitch-range').click(); ui.$('#measure-start').click(); const first = await ui.grant();
    ui.step(75); assert.equal(ui.$('#measure-confirm').disabled, false);
    ui.$('#measure-start').click();
    assert.equal(first.stopped, true); assert.equal(ui.$('#measure-confirm').disabled, true);
    await ui.grant(1); ui.step(50); assert.equal(ui.$('#measure-confirm').disabled, true);
    ui.step(25); ui.$('#measure-confirm').click();
    ui.setFrequency(440); const high = await ui.grant(2); ui.step(75);
    ui.$('#measure-start').click(); assert.equal(high.stopped, true);
    assert.equal(ui.$('#measure-confirm').disabled, true);
    assert.match(ui.$('#measure-step').textContent, /높은 음/);
    ui.setFrequency(330); await ui.grant(3); ui.step(75); ui.$('#measure-confirm').click();
    assert.match(ui.$('.pitch-result-range').textContent, /A2 ~ E4/);
    ui.$('#measure-reset').click();
    assert.equal(ui.$('#measure-start').textContent, '낮은음 부터 측정 시작');
    assert.equal(ui.$('#measure-reset').hidden, true);
    ui.$('#menu-spectrum').click();
    assert.equal(ui.$('#measure-detail').hidden, false);
    assert.equal(ui.$('#measure-privacy').hidden, false);
  } finally { ui.close(); }
});

test('guided pending permission is cancelled on navigation and silence never confirms a pitch', async () => {
  const ui = await setup();
  try {
    ui.$('#menu-pitch-range').click(); ui.$('#measure-start').click(); ui.$('#pitch-back').click();
    const late = await ui.grant(); assert.equal(late.stopped, true);
    ui.$('#menu-pitch-range').click(); ui.setLevel(0); ui.$('#measure-start').click();
    const current = await ui.grant(1); ui.step(90);
    assert.equal(ui.$('#measure-confirm').disabled, true);
    ui.window.dispatchEvent(new ui.window.Event('blur')); assert.equal(current.stopped, true);
  } finally { ui.close(); }
});

test('spectrum auto-selects two short references, exposes live position and clears on exit', async () => {
  const ui = await setup();
  const created = [], revoked = [], create = URL.createObjectURL, revoke = URL.revokeObjectURL;
  URL.createObjectURL = () => { const url = `blob:take-${created.length}`; created.push(url); return url; };
  URL.revokeObjectURL = url => revoked.push(url);
  try {
    ui.$('#menu-spectrum').click(); assert.match(ui.$('#pitch-title').textContent, /스펙트럼/);
    assert.equal(ui.$('#measure-from'), null);
    for (let i = 0; i < 2; i++) {
      ui.$('#measure-start').click(); const track = await ui.grant(i);
      await new Promise(resolve => setImmediate(resolve));
      let seed = 111;
      const samples = Float32Array.from({ length: 48000 * 3.2 }, (_, j) => {
        if (j < 48000 * .4) return 0;
        seed = (seed * 1664525 + 1013904223) >>> 0;
        const phase = 2 * Math.PI * 112 * j / 48000;
        return .1 * (Math.sin(phase) + .4 * Math.sin(2 * phase) + .2 * Math.sin(3 * phase) + (i ? 1.5 : .3) * (seed / 4294967296 * 2 - 1));
      });
      ui.worklets.at(-1).port.onmessage({ data: { type: 'samples', samples } });
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(track.stopped, true); assert.equal(ui.$('#measure-review').hidden, false);
      assert.match(ui.$('#measure-auto-selection').textContent, /자동으로/);
      ui.$('#measure-play').click(); await new Promise(resolve => setImmediate(resolve));
      assert.ok(ui.$('#measure-audio').currentTime > .1, 'leading silence is skipped');
      assert.equal(ui.$('#measure-accept').disabled, false);
      ui.$('#measure-accept').click();
    }
    assert.equal(ui.$('#measure-start').hidden, false);
    assert.equal(ui.$('#measure-start').textContent, '내 소리 위치 보기');
    assert.equal(ui.$('#spectrum-live').hidden, false);
    assert.equal(ui.$('#measure-results').querySelectorAll('button').length, 2);
    assert.equal(ui.$('#measure-results').querySelectorAll('path').length, 2);
    ui.$('#measure-start').click(); const live = await ui.grant(2); ui.step(20);
    assert.equal(ui.worklets.length, 2, 'live comparison does not record or allocate PCM');
    assert.equal(ui.$('#spectrum-marker').hidden, false);
    assert.match(ui.$('#spectrum-position').textContent, /아에 가까운/);
    ui.setNoiseAmount(1.5); ui.step(30);
    assert.equal(ui.$('#spectrum-marker').hidden, false);
    assert.match(ui.$('#spectrum-position').textContent, /하에 가까운/);
    assert.ok(parseFloat(ui.$('#spectrum-marker').style.left) > 65);
    ui.setLevel(0); ui.step(10); assert.equal(ui.$('#spectrum-marker').hidden, true);
    ui.$('#measure-stop').click(); assert.equal(live.stopped, true);
    ui.$('#pitch-back').click(); assert.deepEqual(revoked.sort(), created.sort());
    ui.$('#menu-spectrum').click(); assert.equal(ui.$('#measure-results').hidden, true);
  } finally { ui.close(); URL.createObjectURL = create; URL.revokeObjectURL = revoke; }
});

test('guided permission denial is visible and retryable, silent spectrum cannot become a reference', async () => {
  const ui = await setup();
  try {
    ui.$('#menu-spectrum').click(); ui.$('#measure-start').click();
    const denied = new Error('denied'); denied.name = 'NotAllowedError'; ui.denials[0](denied);
    await new Promise(resolve => setImmediate(resolve));
    assert.match(ui.$('#measure-status').textContent, /권한/);
    assert.equal(ui.$('#measure-start').disabled, false);
    ui.$('#measure-start').click(); const track = await ui.grant(1);
    await new Promise(resolve => setImmediate(resolve));
    ui.worklets.at(-1).port.onmessage({ data: { type: 'samples', samples: new Float32Array(48000 * 7) } });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(track.stopped, true); assert.equal(ui.$('#measure-review').hidden, true);
    assert.match(ui.$('#measure-status').textContent, /충분하지/);
  } finally { ui.close(); }
});

test("Mock presets, sliders, and keyboard reach target without requesting microphone", async () => {
  const ui = await setup();
  try {
    ui.$("#mock-mode").click(); ui.$('[data-preset="target"]').click(); ui.step(100);
    assert.equal(ui.$("#status").textContent, "TARGET LOCK");
    assert.equal(ui.$("#mock-controls").disabled, false);
    assert.equal(ui.requests.length, 0);
    assert.ok(Number(ui.$("#bars").style.getPropertyValue("--glow")) > 0.7);
    ui.key("keydown", "1"); ui.step(100);
    assert.notEqual(ui.$("#status").textContent, "TARGET LOCK");
    assert.ok(parseFloat(ui.$("#bars").style.getPropertyValue("--clarity-blur")) > 8);
    ui.$("#b-control").value = "0";
    ui.$("#b-control").dispatchEvent(new ui.window.Event("input")); ui.step(100);
    assert.ok(parseFloat(ui.$("#bars").style.getPropertyValue("--clarity-blur")) < 0.1);
    ui.$("#close-debug").click();
    assert.equal(ui.$("#debug-panel").hidden, true);
    assert.equal(ui.$(".disclosure").textContent, "샘플 데이터 · 실제 분석 아님");
  } finally { ui.close(); }
});

test("icon menu opens Mini game, handles Escape and returns without microphone access", async () => {
  const ui = await setup();
  try {
    ui.$("#menu-toggle").click();
    assert.equal(ui.$("#menu-toggle").getAttribute("aria-expanded"), "true");
    ui.key("keydown", "Escape");
    assert.equal(ui.$("#main-menu").hidden, true);
    assert.equal(ui.window.document.activeElement, ui.$("#menu-toggle"));
    ui.$("#menu-toggle").click(); ui.$("#menu-mini-game").click();
    assert.equal(ui.$("#mini-workspace").hidden, false);
    assert.equal(ui.$("#main-stage").hidden, true);
    ui.key("keydown", "Shift", "ShiftLeft");
    assert.equal(ui.requests.length, 0);
    ui.$("#mini-back").click();
    assert.equal(ui.$("#main-stage").hidden, false);
  } finally { ui.close(); }
});

test("game freezes position and timer under Mock silence and resumes without losing progress", async () => {
  const ui = await setup();
  try {
    ui.$("#mock-mode").click(); ui.$("#menu-toggle").click(); ui.$("#menu-mini-game").click();
    ui.$('[data-game="pitch"]').click(); ui.step(100);
    assert.equal(ui.$("#mini-svg").hasAttribute("hidden"), false);
    const progress = ui.$("#mini-progress-fill").style.width;
    assert.ok(parseFloat(progress) > 0);
    ui.key("keydown", "0"); ui.step(20);
    const stopped = ui.$("#mini-progress-fill").style.width;
    const position = ui.$("#mini-player").getAttribute("cy");
    ui.$("#mini-f0").value = "440"; ui.step(100);
    assert.equal(ui.$("#mini-progress-fill").style.width, stopped);
    assert.equal(ui.$("#mini-player").getAttribute("cy"), position);
    ui.key("keydown", "2"); ui.step(60);
    assert.ok(parseFloat(ui.$("#mini-progress-fill").style.width) > parseFloat(stopped));
    assert.ok(Number(ui.$("#mini-player").getAttribute("cy")) < Number(position));
    ui.$("#menu-toggle").click(); ui.step(100);
    const menuPause = ui.$("#mini-progress-fill").style.width;
    ui.step(100); assert.equal(ui.$("#mini-progress-fill").style.width, menuPause);
    assert.equal(ui.$("#mini-input-mock").hidden, false);
    assert.equal(ui.requests.length, 0);
  } finally { ui.close(); }
});

test("complete Before → one recommendation → training → After comparison using the same phrase", async () => {
  const ui = await setup();
  try {
    ui.$("#mock-mode").click(); ui.$("#menu-toggle").click(); ui.$("#menu-mini-game").click();
    ui.$("#mini-phrase").value = "테스트 한 구절"; ui.$("#mini-loop").click();
    ui.step(430);
    assert.equal(ui.$("#mini-workspace").dataset.phase, "recommend");
    assert.match(ui.$("#mini-result-title").textContent, /Flow Trail|Pitch Path|Resonance Balance/);
    ui.$("#mini-next").click(); ui.step(1020);
    assert.equal(ui.$("#mini-workspace").dataset.phase, "done");
    ui.$("#mini-next").click();
    assert.match(ui.$("#mini-round-note").textContent, /테스트 한 구절/);
    ui.step(420);
    assert.equal(ui.$("#mini-workspace").dataset.phase, "compare");
    assert.equal(ui.$("#mini-before-trace path").getAttribute("stroke-dasharray"), "4 3");
    assert.ok(ui.$("#mini-after-trace path").getAttribute("d").length > 20);
    assert.match(ui.$("#mini-comparison-detail").textContent, /기준음 220.00/);
    assert.equal(ui.requests.length, 0);
    ui.$("#mic-mode").click();
    assert.equal(ui.$("#mini-workspace").hidden, true);
    assert.equal(ui.$("#pitch-workspace").hidden, false);
    assert.equal(ui.requests.length, 0);
    ui.$("#pitch-back").click();
    ui.$("#menu-toggle").click();
    ui.$("#menu-mini-game").click();
    assert.equal(ui.$("#mini-workspace").dataset.phase, "library");
  } finally { ui.close(); }
});

test("grain and idle presets work without audio; reduced-motion changes stop jitter", async () => {
  const ui = await setup();
  try {
    ui.$("#mock-mode").click(); ui.key("keydown", "4"); ui.step(100);
    assert.ok(Number(ui.$("#bars").style.getPropertyValue("--grain")) > 0.8);
    assert.equal(ui.$("#bars").style.getPropertyValue("--clarity-blur"), "0.00px");
    assert.notEqual(ui.$(".bar").style.getPropertyValue("--jitter-x"), "0.000px");
    ui.motion.matches = true; ui.step(2);
    assert.equal(ui.$(".bar").style.getPropertyValue("--jitter-x"), "0.000px");
    assert.equal(ui.$(".bar").style.getPropertyValue("--jitter-y"), "0.000px");
    ui.key("keydown", "0"); ui.step(100);
    assert.equal(ui.$("#mock-voice").checked, false);
    assert.equal(ui.$("#bars").dataset.state, "idle");
    assert.equal(ui.$("#bars").style.getPropertyValue("--grain"), "0.000");
    assert.equal(ui.requests.length, 0);
    ui.$("#mock-voice").click(); ui.step(100);
    assert.equal(ui.$("#bars").dataset.state, "input");
    assert.ok(Number(ui.$("#bars").style.getPropertyValue("--grain")) > 0.8);
  } finally { ui.close(); }
});
test("desktop click and Space cannot activate microphone; Escape pauses Mock", async () => {
  const ui = await setup();
  try {
    ui.pointer("pointerdown", "mouse"); ui.$("#hold-surface").focus();
    ui.$("#hold-surface").dispatchEvent(new ui.window.KeyboardEvent("keydown", { key: " ", code: "Space", bubbles: true }));
    assert.equal(ui.requests.length, 0);
    ui.$("#mock-mode").click(); ui.key("keydown", "3"); ui.step(100);
    ui.key("keydown", "Escape"); ui.step(100);
    assert.equal(ui.$("#bars").dataset.state, "idle");
    assert.equal(ui.$("#bars").style.getPropertyValue("--glow"), "0.000");
    assert.equal(ui.$("#debug-panel").hidden, true);
  } finally { ui.close(); }
});

test("idle motion requests no audio and yields immediately to input or reduced motion", async () => {
  const ui = await setup();
  try {
    ui.step(100);
    assert.equal(ui.$("#bars").dataset.idlePattern, "stretch");
    assert.notEqual(ui.$(".bar").style.getPropertyValue("--idle-scale-y"), "1.0000");
    assert.equal(ui.requests.length, 0);
    assert.equal(ui.$("#bars").style.getPropertyValue("--glow"), "0.000");
    ui.motion.matches = true; ui.step();
    assert.equal(ui.$("#bars").dataset.idlePattern, "rest");
    assert.equal(ui.$(".bar").style.getPropertyValue("--idle-scale-y"), "1.0000");
    ui.motion.matches = false; ui.step(100);
    assert.equal(ui.$("#bars").dataset.idlePattern, "stretch");
    ui.$("#mock-mode").click(); ui.key("keydown", "3"); ui.step();
    assert.equal(ui.$("#bars").dataset.idlePattern, "rest");
    assert.equal(ui.$(".bar").style.getPropertyValue("--idle-x"), "0.0000");
    assert.equal(ui.$(".bar").style.getPropertyValue("--idle-scale-y"), "1.0000");
    ui.step(100); assert.equal(ui.$("#status").textContent, "TARGET LOCK");
    ui.key("keydown", "0"); ui.step(160);
    assert.equal(ui.$("#bars").dataset.state, "idle");
    assert.equal(ui.$("#bars").dataset.idlePattern, "stretch");
    assert.equal(ui.requests.length, 0);
  } finally { ui.close(); }
});
test("Flow road visibly scrolls with voiced progress, freezes in silence, and respects reduced motion", async () => {
  const ui = await setup();
  try {
    ui.$("#mock-mode").click(); ui.$("#menu-toggle").click(); ui.$("#menu-mini-game").click();
    ui.$('[data-game="flow"]').click(); ui.step(80);
    const at = ui.$("#mini-road-ticks").getAttribute("stroke-dashoffset");
    ui.step(25);
    assert.notEqual(ui.$("#mini-road-ticks").getAttribute("stroke-dashoffset"), at);
    ui.key("keydown", "0"); ui.step(20);
    const stopped = ui.$("#mini-road-ticks").getAttribute("stroke-dashoffset");
    ui.step(50); assert.equal(ui.$("#mini-road-ticks").getAttribute("stroke-dashoffset"), stopped);
    ui.motion.matches = true; ui.key("keydown", "2"); ui.step(30);
    assert.equal(ui.$("#mini-road-ticks").getAttribute("stroke-dashoffset"), "0");
  } finally { ui.close(); }
});
test("Flow game over offers a fresh retry with restored lives", async () => {
  const ui = await setup();
  try {
    ui.$("#mock-mode").click(); ui.$("#menu-toggle").click(); ui.$("#menu-mini-game").click();
    ui.$('[data-game="flow"]').click(); ui.step(40);
    ui.$("#mini-f0").value = "440"; ui.step(55);
    assert.match(ui.$("#mini-lives").textContent, /남은 기회 2/);
    ui.step(140);
    assert.equal(ui.$("#mini-workspace").dataset.phase, "failed");
    assert.equal(ui.$("#mini-eyebrow").textContent, "GAME OVER");
    ui.$("#mini-next").click(); ui.step(30);
    assert.equal(ui.$("#mini-workspace").dataset.phase, "game");
    assert.match(ui.$("#mini-lives").textContent, /남은 기회 3/);
  } finally { ui.close(); }
});
test('public demo starts in mock, cannot send voice to a server, and keeps local pitch tools accessible', async () => {
  let network = 0;
  const ui = await setup(async () => { network++; throw Error('Unexpected network'); });
  try {
    ui.step(20);
    assert.equal(ui.$('#mock-mode').getAttribute('aria-pressed'), 'true');
    assert.equal(ui.$('#mic-mode').textContent, "음역 측정");
    assert.equal(ui.$('#debug-panel').hidden, true);
    assert.equal(ui.$('#bars').dataset.state, 'idle');
    ui.key('keydown','Shift','ShiftLeft'); ui.step(20);
    assert.equal(ui.requests.length, 0); assert.equal(network, 0);
    ui.$('#menu-pitch-range').click(); ui.$('#measure-start').click();
    await ui.grant(); ui.step(75);
    assert.equal(ui.$('#measure-confirm').disabled, false); assert.equal(network, 0);
    ui.$('#pitch-back').click(); assert.equal(ui.contexts[0].state, 'closed');
  } finally { ui.close(); }
});


test('public guide is a labeled synthetic walkthrough and sends no microphone requests or PCM', async () => {
  const uploads = [];
  const ui = await setup(async (...args) => { uploads.push(args); throw Error('public upload'); });
  try {
    assert.match(ui.$('#guide-primary').textContent, /화면 가이드/);
    assert.match(ui.$('#guide-source').textContent, /마이크 사용 없음/);
    assert.equal(ui.$('#guide-source').hidden, false);
    ui.$('#guide-primary').click(); ui.step(90);
    assert.match(ui.$('#guide-title').textContent, /형태로 바뀌어요/);
    assert.match(ui.$('#accessible-status').textContent, /화면 예시/);
    assert.equal(ui.$('#guide-primary').disabled, false);
    ui.$('#menu-toggle').click();
    const paused = ui.$('#guide-progress').getAttribute('aria-valuenow');
    ui.step(150); assert.equal(ui.$('#guide-progress').getAttribute('aria-valuenow'), paused);
    ui.key('keydown', 'Escape');
    ui.$('#guide-primary').click(); ui.step(180);
    assert.equal(ui.$('#guide-primary').disabled, false);
    ui.$('#guide-primary').click(); ui.step(140);
    assert.equal(ui.$('#guide-primary').disabled, false);
    assert.match(ui.$('#guide-source').textContent, /실제 발성 판정 아님/);
    ui.$('#guide-primary').click(); ui.$('#guide-primary').click();
    assert.equal(ui.requests.length, 0);
    assert.equal(uploads.length, 0);
    assert.equal(ui.$('#guide-panel').hidden, true);
  } finally { ui.close(); }
});

test('returning users start free, while blocked preference storage never blocks the guide', async () => {
  const returning = await setup(undefined, 'complete');
  try {
    assert.equal(returning.$('#guide-panel').hidden, true);
    assert.equal(returning.requests.length, 0);
  } finally { returning.close(); }
  const ui = await setup();
  try {
    Object.defineProperty(ui.window, 'localStorage', { configurable: true, get() { throw Error('storage denied'); } });
    assert.doesNotThrow(() => ui.$('#guide-secondary').click());
    assert.equal(ui.$('#guide-panel').hidden, true);
  } finally { ui.close(); }
});


test('Escape and focus loss pause synthetic guidance until an explicit resume', async () => {
  const ui = await setup();
  try {
    ui.$('#guide-primary').click(); ui.step(20);
    ui.key('keydown', 'Escape'); ui.step(100);
    assert.equal(ui.$('#guide-progress').getAttribute('aria-valuenow'), '0');
    assert.match(ui.$('#guide-primary').textContent, /계속 보기/);
    assert.equal(ui.$('#guide-primary').disabled, false);
    assert.equal(ui.$('#bars').dataset.state, 'idle');
    ui.$('#guide-primary').click(); ui.step(70);
    assert.equal(ui.$('#guide-primary').textContent, '다음');
    assert.equal(ui.$('#guide-primary').disabled, false);
    ui.$('#guide-primary').click(); ui.step(30);
    const before = ui.$('#guide-progress').getAttribute('aria-valuenow');
    ui.window.dispatchEvent(new ui.window.Event('blur')); ui.step(150);
    assert.equal(ui.$('#guide-progress').getAttribute('aria-valuenow'), before);
    assert.match(ui.$('#guide-primary').textContent, /계속 보기/);
    ui.$('#guide-primary').click(); ui.step(150);
    assert.equal(ui.$('#guide-primary').disabled, false);
    assert.equal(ui.requests.length, 0);
  } finally { ui.close(); }
});


test('closing developer controls during the guide restores focus to its visible title', async () => {
  const ui = await setup();
  try {
    ui.$('#guide-primary').click();
    ui.key('keydown', 'd');
    assert.equal(ui.$('#debug-panel').hidden, false);
    assert.equal(ui.window.document.activeElement.id, 'close-debug');
    ui.$('#close-debug').click();
    assert.equal(ui.$('#debug-panel').hidden, true);
    assert.equal(ui.window.document.activeElement.id, 'guide-title');
  } finally { ui.close(); }
});
