import { FEEDBACK_POLICY } from "./feedback-policy.js";
import { FeedbackEngine, clamp, idleMotion, microOffset, mockAnalysis, scoresFromT } from "./core.js";
import type { Analysis, VisualState } from "./core.js";
import { MiniGameWorkspace } from "./mini-game-ui.js";
import { MeasurementWorkspace } from "./measurement-ui.js";
import { GuidedPracticeUI } from "./guided-practice-ui.js";

function element<T extends HTMLElement = HTMLElement>(id: string): T {
  const found = document.getElementById(id);
  if (!found) throw new Error(`Missing element: ${id}`);
  return found as T;
}
const engine = new FeedbackEngine();
const surface = element<HTMLButtonElement>("hold-surface");
const bars = element("bars");
const barElements = [...bars.querySelectorAll<HTMLElement>(".bar")];
const debug = element("debug-panel");
const debugToggle = element("debug-toggle");

const bControl = element<HTMLInputElement>("b-control");
const tControl = element<HTMLInputElement>("t-control");
const scoreControls = [0, 1, 2, 3].map(i => element<HTMLInputElement>(`score-${i}`));
const mockVoiceControl = element<HTMLInputElement>("mock-voice");
const motionPreference = window.matchMedia("(prefers-reduced-motion: reduce)");
let b = 0.65, t = 0.15;
let mockVoice = false;
let scores = scoresFromT(t);
let lastAnalysis: Analysis | null = null;
let lastFrame = 0, lastReadout = 0;
let animation = 0;
let lastAnnouncement = "";
let idleElapsed = 0;

let guide: GuidedPracticeUI | undefined;
const menu = element("main-menu");
const menuToggle = element("menu-toggle");

function setMenu(open: boolean, restoreFocus = false) {
  menu.hidden = !open; menuToggle.setAttribute("aria-expanded", String(open));
  if (open) element("menu-playground").focus();
  else if (restoreFocus) menuToggle.focus();
  guide?.setVisible(!open && !element("main-stage").hidden);
}
function closeMini() {
  stop(); measurement?.close();
  mini?.close(); element("mini-workspace").hidden = true;
  element("main-stage").hidden = false; element("mini-mock-controls").hidden = true;
  setMenu(false, true);
  guide?.setVisible(true);
}
menuToggle.addEventListener("click", () => { stop(); setDebug(false, false); setMenu(menu.hidden === true, true); });
element("menu-mini-game").addEventListener("click", () => {
  stop(); setMenu(false); setDebug(false, false);
  measurement?.close();
  guide?.setVisible(false);
  element("main-stage").hidden = true; element("mini-workspace").hidden = false;
  if (!mockVoice) preset("clear");
  element("mini-mock-controls").hidden = false; mini!.open("mock");
});
element("menu-playground").addEventListener("click", closeMini);
element("menu-guide").addEventListener("click", () => {
  closeMini(); guide?.begin('demo');
});
function openMeasurement(kind: 'pitch' | 'spectrum') {
  stop(); mini.close(); setMenu(false); setDebug(false, false);
  element("main-stage").hidden = true; element("mini-workspace").hidden = true;
  element("mini-mock-controls").hidden = true;
  guide?.setVisible(false);
  measurement!.open(kind);
}
element("menu-pitch-range").addEventListener("click", () => openMeasurement('pitch'));
element("menu-spectrum").addEventListener("click", () => openMeasurement('spectrum'));
element("pitch-back").addEventListener("click", closeMini);
menu.addEventListener("keydown", event => {
  const items = [...menu.querySelectorAll<HTMLButtonElement>("button")];
  const index = items.indexOf(document.activeElement as HTMLButtonElement);
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault(); items[(index + (event.key === "ArrowDown" ? 1 : items.length - 1)) % items.length].focus();
  }
  if (event.key === "Home") { event.preventDefault(); items[0].focus(); }
  if (event.key === "End") { event.preventDefault(); items[items.length - 1].focus(); }
});
document.addEventListener("click", event => {
  if (event.target instanceof Node && !menu.contains(event.target) && !menuToggle.contains(event.target)) setMenu(false);
});
menu.addEventListener("focusout", event => {
  if (event.relatedTarget instanceof Node && !menu.contains(event.relatedTarget) && !menuToggle.contains(event.relatedTarget)) setMenu(false);
});

function stop() {
  measurement?.pause();
  engine.reset();
  lastAnalysis = null;
  idleElapsed = 0;
  mini?.inputStopped();
  guide?.pause();
}
function showControls() {
  if (measurement.isOpen) return;
  if (guide?.shown) guide.dismiss();
  if (!mockVoice) preset("breathy");
  setDebug(true, false);
}
function setDebug(open: boolean, focus = true) {
  if (measurement?.isOpen && open) return;
  debug.hidden = !open;
  debugToggle.setAttribute("aria-expanded", String(open));
  if (focus) (open ? element("close-debug") : guide?.shown ? element("guide-title") : debugToggle).focus();
}
function syncControls() {
  bControl.value = String(b); tControl.value = String(t);
  element("b-output").textContent = b.toFixed(2);
  element("t-output").textContent = t.toFixed(2);
  scoreControls.forEach((control, i) => { control.value = String(scores[i]); });
}
function preset(name: string) {
  mockVoice = name !== "idle";
  mockVoiceControl.checked = mockVoice;
  if (!mockVoice) return;
  b = name === "breathy" ? 0.8 : name === "grain" ? -0.9 : 0;
  t = name === "target" ? 1 : 0;
  scores = scoresFromT(t); syncControls();
}
function isEditing(target: EventTarget | null) {
  return target instanceof HTMLElement && (target.matches("input, textarea, select") || target.isContentEditable);
}
window.addEventListener("keydown", event => {
  if (event.key === "Escape" && !menu.hidden) { setMenu(false, true); event.preventDefault(); return; }
  if (event.key === "Escape") { stop(); preset("idle"); setDebug(false); return; }
  if (isEditing(event.target) || event.metaKey || event.ctrlKey || event.altKey) return;
  if (event.key.toLowerCase() === "d" && !event.repeat) setDebug(debug.hidden === true);
  if (measurement.isOpen) return;
  if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) {
    event.preventDefault();
    guide?.directInput(); mockVoice = mockVoiceControl.checked = true;
    if (event.key === "ArrowLeft") b = clamp(b - 0.05, -1, 1);
    if (event.key === "ArrowRight") b = clamp(b + 0.05, -1, 1);
    if (event.key === "ArrowUp" || event.key === "ArrowDown") {
      t = clamp(t + (event.key === "ArrowUp" ? 0.05 : -0.05)); scores = scoresFromT(t);
    }
    syncControls();
  }
  if (/^[0-4]$/.test(event.key)) guide?.directInput();
  if (event.key === "0") preset("idle");
  if (event.key === "1") preset("breathy");
  if (event.key === "2") preset("clear");
  if (event.key === "3") preset("target");
  if (event.key === "4") preset("grain");
});
surface.addEventListener("click", showControls);
window.addEventListener("blur", stop);
window.addEventListener("pagehide", () => { stop(); cancelAnimationFrame(animation); });
window.addEventListener("pageshow", () => { cancelAnimationFrame(animation); lastFrame = 0; animation = requestAnimationFrame(frame); });
document.addEventListener("visibilitychange", () => {
  if (document.hidden) { stop(); cancelAnimationFrame(animation); }
  else { lastFrame = 0; cancelAnimationFrame(animation); animation = requestAnimationFrame(frame); }
});
element("mock-mode").addEventListener("click", showControls);
element("mic-mode").addEventListener("click", () => openMeasurement("pitch"));
element("mini-hold").addEventListener("click", () => setDebug(true));
debugToggle.addEventListener("click", () => setDebug(debug.hidden === true));
element("close-debug").addEventListener("click", () => setDebug(false));
bControl.addEventListener("input", () => { mockVoice = mockVoiceControl.checked = true; b = Number(bControl.value); syncControls(); });
mockVoiceControl.addEventListener("change", () => { mockVoice = mockVoiceControl.checked; });
tControl.addEventListener("input", () => { mockVoice = mockVoiceControl.checked = true; t = Number(tControl.value); scores = scoresFromT(t); syncControls(); });
scoreControls.forEach((control, index) => control.addEventListener("input", () => {
  mockVoice = mockVoiceControl.checked = true;
  scores[index] = Number(control.value);
  element("t-output").textContent = "custom";
}));
document.querySelectorAll<HTMLButtonElement>("[data-preset]").forEach(button => {
  button.addEventListener("click", () => preset(button.dataset.preset!));
});

const readoutNames = ["Surface", "Bar 1", "Bar 2", "Bar 3", "Bar 4", "Target Lock"];
const readouts = readoutNames.map(name => {
  const dt = document.createElement("dt"), dd = document.createElement("dd");
  dt.textContent = name; dd.textContent = "—";
  element("readouts").append(dt, dd); return dd;
});
function render(state: VisualState, now: number, dt: number) {
  bars.style.setProperty("--clarity-blur", `${state.blur.toFixed(2)}px`);
  bars.style.setProperty("--clarity-opacity", state.opacity.toFixed(3));
  bars.style.setProperty("--glow", state.glow.toFixed(3));
  bars.style.setProperty("--grain", state.grain.toFixed(3));
  bars.dataset.state = state.presence === 0 ? "idle" : "input";
  // Use the existing frame clock; a held silent mic never invents B/T evidence.
  const idle = state.presence === 0 && !motionPreference.matches;
  idleElapsed = idle ? idleElapsed + clamp(dt, 0, 80) : 0;
  const choreography = idleMotion(idleElapsed, !idle);
  bars.dataset.idlePattern = choreography.pattern;
  barElements.forEach((bar, index) => {
    bar.style.setProperty("--bar-extension", `${(state.heights[index] - FEEDBACK_POLICY.visual.dotHeight).toFixed(2)}px`);
    const offset = microOffset(state.jitter, now, index, motionPreference.matches);
    bar.style.setProperty("--jitter-x", `${offset.x.toFixed(3)}px`);
    bar.style.setProperty("--jitter-y", `${offset.y.toFixed(3)}px`);
    const pose = choreography.poses[index];
    bar.style.setProperty("--idle-x", pose.x.toFixed(4));
    bar.style.setProperty("--idle-y", `${pose.y.toFixed(3)}px`);
    bar.style.setProperty("--idle-scale-x", pose.scaleX.toFixed(4));
    bar.style.setProperty("--idle-scale-y", pose.scaleY.toFixed(4));
  });
  const status = guide?.shown ? guide.caption : state.locked && state.valid ? "TARGET LOCK" : mockVoice ? "MOCK · FIND YOUR FORM" : "READY WHEN YOU ARE";
  element("status").textContent = status;
  element("status-dot").dataset.active = String(state.locked);
  const announcement = guide?.shown ? guide.caption : state.locked && state.valid ? "데모 목표 상태 유지 중" : mockVoice ? "Mock 모드" : "입력 대기 중 · 점 네 개";
  if (announcement !== lastAnnouncement) { element("accessible-status").textContent = announcement; lastAnnouncement = announcement; }
}
function frame(now: number) {
  const dt = lastFrame ? now - lastFrame : 16; lastFrame = now;
  measurement?.update(now);
  lastAnalysis = guide?.demoPaused ? null : guide?.demoAnalysis(dt) ?? (mockVoice ? mockAnalysis(b, scores) : null);
  guide?.update(!!guide?.active, dt, false, false);
  const state = engine.update(lastAnalysis, dt);
  if (mini?.isOpen) {
    const sample = menu.hidden && mockVoice ? { voiced: true, confidence: 1, rms: .07,
      f0: Number(element<HTMLInputElement>("mini-f0").value) } : null;
    mini.update(sample, lastAnalysis, dt, Number(element<HTMLInputElement>("mini-speed").value), motionPreference.matches);
  } else render(state, now, dt);
  if (!debug.hidden && now - lastReadout > 100) {
    lastReadout = now;
    const values = [state.b, ...state.scores].map(value => lastAnalysis ? value.toFixed(2) : "—");
    values.push(state.locked ? "locked" : "open");
    readouts.forEach((node, i) => { node.textContent = values[i]; });

  }
  animation = requestAnimationFrame(frame);
}
const mini = new MiniGameWorkspace(stop, closeMini);
const measurement = new MeasurementWorkspace();
guide = new GuidedPracticeUI(stop, () => setDebug(false, false));
guide.setSource('demo');
syncControls();
animation = requestAnimationFrame(frame);
