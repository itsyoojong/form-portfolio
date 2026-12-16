import { FEEDBACK_POLICY } from "./feedback-policy.js";
import { FeedbackEngine, idleMotion, type Analysis } from "./core.js";
import { GAME_CONFIG, MiniGameEngine, PhraseCapture, pathPitch, recommendGame, type CaptureSummary, type GameKind, type GameState } from "./mini-game.js";
import { VoiceControlEngine, type VoiceSample } from "./voice-control.js";

const titles: Record<GameKind, string> = { flow: "Flow Trail", pitch: "Pitch Path", resonance: "Resonance Balance" };
const descriptions: Record<GameKind, string> = {
  flow: "Controls의 F0로 길을 따라가세요. 이탈 3회 또는 도로 밖 발성 3초 누적 시 종료됩니다.",
  pitch: "F0를 높이면 위로, 낮추면 아래로. 곡선을 따라가 보세요.",
  resonance: "네 막대의 균형을 찾고 빛을 유지해 보세요.",
};
const svgNs = "http://www.w3.org/2000/svg";
function el<T extends HTMLElement = HTMLElement>(id: string) { return document.getElementById(id)! as T; }
type Phase = "library" | "before" | "recommend" | "game" | "after" | "compare" | "done" | "failed";
export class MiniGameWorkspace {
  isOpen = false;
  private phase: Phase = "library";
  private control = new VoiceControlEngine();
  private game: MiniGameEngine | null = null;
  private capture: PhraseCapture | null = null;
  private before: CaptureSummary | null = null;
  private after: CaptureSummary | null = null;
  private source: "mic" | "mock" = "mic";
  private selected: GameKind = "flow";
  private roundState: GameState | null = null;
  private loop = false;
  private idleTime = 0;
  private phrase = "같은 짧은 구절";
  private lastStatus = "";
  private captureFeedback = new FeedbackEngine();
  constructor(private stopInput: () => void, private closeView: () => void, private startInput: () => void = () => {}) {
    el("mini-back").addEventListener("click", () => {
      if (this.phase === "library") this.closeView(); else this.library();
    });
    document.querySelectorAll<HTMLButtonElement>("[data-game]").forEach(button => button.addEventListener("click", () => {
      this.resetEvidence(); this.selected = button.dataset.game as GameKind; this.startGame();
    }));
    el("mini-loop").addEventListener("click", () => {
      this.resetEvidence(); this.loop = true;
      this.phrase = el<HTMLInputElement>("mini-phrase").value.trim().slice(0, 100) || "같은 짧은 구절";
      this.startCapture("before");
    });
    el("mini-next").addEventListener("click", () => {
      if (this.phase === "recommend" || this.phase === "failed") this.startGame();
      else if (this.phase === "done" && this.loop) this.startCapture("after");
      else this.library();
    });
    el("mini-retry").addEventListener("click", () => {
      if (this.phase === "before" || this.phase === "after") this.startCapture(this.phase);
      else if (this.phase === "game") this.startGame();
    });
  }
  open(source: "mic" | "mock") { this.isOpen = true; this.source = source; this.library(); }
  close() { this.isOpen = false; this.stopInput(); this.resetEvidence(); }
  inputStopped() { this.control.pause(); }
  modeChanged(source: "mic" | "mock") {
    if (this.source === source) return;
    this.source = source;
    if (this.isOpen) this.library();
  }
  get acceptsVoice() { return this.isOpen && ["before", "game", "after"].includes(this.phase); }
  private resetEvidence() {
    this.control.reset(); this.before = this.after = null; this.capture = null;
    this.game = null; this.roundState = null; this.loop = false; this.idleTime = 0;
  }
  private showPhase(phase: Phase) {
    this.stopInput(); this.phase = phase; this.idleTime = 0;
    el("mini-workspace").dataset.phase = phase;
    el("mini-library").hidden = phase !== "library";
    el("mini-round").hidden = !["before", "game", "after"].includes(phase);
    el("mini-result").hidden = !["recommend", "done", "compare", "failed"].includes(phase);
    el("mini-back").textContent = phase === "library" ? "← Vocal playground" : "← Mini game";
    el("mini-compare").hidden = phase !== "compare";
    el("mini-input-mic").hidden = this.source === "mock";
    el("mini-input-mock").hidden = this.source !== "mock";
    el("mini-back").focus();
    this.updatePhaseLabel();
  }
  private updatePhaseLabel() {
    const label = { library: "MINI GAME", before: "01 · BEFORE", recommend: "02 · FIND",
      game: this.loop ? "03 · HOLD" : "FIND · HOLD · CLEAR", after: "04 · RETRY", compare: "05 · BEFORE / AFTER", done: "TAKE A BREATH", failed: "GAME OVER" }[this.phase];
    el("mini-eyebrow").textContent = label;
  }
  private library() { this.resetEvidence(); this.showPhase("library"); }
  private startGame() {
    this.game = new MiniGameEngine(this.selected); this.roundState = this.game.snapshot();
    if (!this.loop) this.control.reset();
    this.showPhase("game");
    el("mini-round-title").textContent = titles[this.selected];
    el("mini-round-note").textContent = descriptions[this.selected];
    this.renderRound(null, 0, false);
    if (this.source === "mic") this.startInput();
  }
  private startCapture(phase: "before" | "after") {
    this.capture = new PhraseCapture(this.source);
    this.captureFeedback.reset();
    this.showPhase(phase);
    el("mini-round-title").textContent = phase === "before" ? "한 구절을 들려주세요" : "같은 구절을 다시";
    el("mini-round-note").textContent = `${this.phrase} · 같은 멜로디와 기준음으로 편안하게`;
    el("mini-svg").toggleAttribute("hidden", true); el("mini-balance").hidden = false;
    this.renderDots(0, false);
    el("mini-lives").hidden = true;
    if (this.source === "mic") this.startInput();
  }
  private finishCapture() {
    const summary = this.capture!.snapshot();
    if (this.phase === "before") {
      this.before = summary;
      const recommendation = recommendGame(summary); this.selected = recommendation.kind;
      this.showPhase("recommend");
      el("mini-result-title").textContent = titles[this.selected];
      el("mini-result-note").textContent = recommendation.fallback
        ? "뚜렷한 데모 패턴이 없어 소리 이어가기부터 제안합니다."
        : ({ flow: "숨 섞임 과다 방향의 데모 구간을 바탕으로 소리 이어가기를 제안합니다.", pitch: "음정 이동 구간을 바탕으로 곡선 따라가기를 제안합니다. 정상적인 멜로디 변화일 수도 있습니다.", resonance: "T 데모 점수의 변화 구간을 바탕으로 형태 맞추기를 제안합니다." })[this.selected];
      el("mini-next").textContent = "20초 연습 시작";
    } else {
      this.after = summary; this.showPhase("compare");
      el("mini-result-title").textContent = "같은 구절, 두 번의 흔적";
      el("mini-result-note").textContent = `${this.phrase} · 같은 기준음으로 비교합니다. 변화가 발성 개선을 의미하지는 않습니다.`;
      el("mini-next").textContent = "Mini game으로 돌아가기";
      this.renderComparison();
    }
  }
  private renderComparison() {
    for (const [name, summary] of [["before", this.before!], ["after", this.after!]] as const) {
      const svg = document.getElementById(`mini-${name}-trace`)!;
      svg.replaceChildren();
      const path = document.createElementNS(svgNs, "path");
      path.setAttribute("d", summary.trace.map((pitch, i) => `${i ? "L" : "M"}${i / Math.max(1, summary.trace.length - 1) * 240},${40 - pitch * 2.6}`).join(" "));
      path.setAttribute("fill", "none"); path.setAttribute("stroke", name === "before" ? "#c5c8be" : "#9de480");
      path.setAttribute("stroke-width", "2"); if (name === "before") path.setAttribute("stroke-dasharray", "4 3");
      svg.append(path);
      el(`mini-${name}-detail`).textContent = `입력 ${(summary.voicedMs / 1000).toFixed(1)}초 · 멈춤 ${(summary.pausedMs / 1000).toFixed(1)}초`;
    }
    const fmt = (value: number | null) => value === null ? "미측정" : value.toFixed(2);
    el("mini-comparison-detail").textContent = `입력: ${this.source === "mock" ? "Mock" : "마이크"} · 기준음 ${fmt(this.before!.referenceF0)} Hz\n음정 범위: ${fmt(this.before!.pitchRange)} → ${fmt(this.after!.pitchRange)} semitone\nB 데모 평균: ${fmt(this.before!.meanB)} → ${fmt(this.after!.meanB)}\nT 데모 평균: ${fmt(this.before!.meanT)} → ${fmt(this.after!.meanT)}\n슬라이더로 조절한 모의 음정의 변화입니다.`;
  }
  update(sample: VoiceSample | null, analysis: Analysis | null, dt: number, speed: number, reducedMotion: boolean) {
    if (!this.acceptsVoice) return;
    const control = this.control.update(sample, dt);
    const voiceActive = control.valid && control.candidate;
    const status = voiceActive ? "MOCK · MOVE" : control.referenceF0 ? "SILENCE · FREEZE" : "데모 입력 대기 중";
    if (status !== this.lastStatus) {
      el("mini-live-status").textContent = status; this.lastStatus = status;
    }
    el("mini-workspace").dataset.voice = voiceActive ? "active" : "paused";
    if (this.phase === "before" || this.phase === "after") {
      this.capture!.update(control, analysis, dt);
      const active = voiceActive;
      this.idleTime = active ? 0 : this.idleTime + Math.min(dt, 80);
      if (analysis && active) {
        this.renderBalance(this.captureFeedback.update(analysis, dt));
      } else this.renderDots(this.idleTime, reducedMotion);
      el("mini-progress-fill").style.width = `${this.capture!.progress * 100}%`;
      el("mini-progress-label").textContent = "같은 구절 · 발성 8초";
      if (this.capture!.complete) this.finishCapture();
      return;
    }
    if (this.phase !== "game" || !this.game) return;
    this.roundState = this.game.update(control, analysis, dt, speed);
    this.renderRound(this.roundState, dt, reducedMotion);
    if (this.roundState.failed) {
      this.showPhase("failed");
      el("mini-result-title").textContent = "길을 벗어났어요";
      el("mini-result-note").textContent = this.roundState.failureReason === "exits"
        ? "세 번의 기회를 모두 사용했습니다. 편안한 첫 소리로 다시 시작해 보세요."
        : "도로 밖에서 발성이 3초 누적됐습니다. 길 안으로 돌아오는 연습을 다시 해보세요.";
      el("mini-next").textContent = "Flow Trail 다시 도전";
    } else if (this.roundState.complete) {
      this.showPhase("done");
      el("mini-result-title").textContent = this.loop ? "이 감각으로, 다시 한 구절" : "잠시 쉬어가세요";
      el("mini-result-note").textContent = this.loop ? "처음 불렀던 같은 구절로 돌아갑니다." : "20초 시뮬레이션을 마쳤습니다.";
      el("mini-next").textContent = this.loop ? "같은 구절 다시 부르기" : "Mini game으로 돌아가기";
    }
  }
  private renderBalance(state: ReturnType<FeedbackEngine["update"]>) {
    el("mini-balance").style.setProperty("--glow", String(state.glow));
    el("mini-balance").style.setProperty("--clarity-blur", `${state.blur}px`);
    el("mini-balance").style.setProperty("--grain", String(state.grain));
    el("mini-balance").querySelectorAll<HTMLElement>(".bar").forEach((bar, i) => {
      bar.style.setProperty("--bar-extension", `${state.heights[i] - FEEDBACK_POLICY.visual.dotHeight}px`);
      bar.style.setProperty("--idle-x", "0"); bar.style.setProperty("--idle-y", "0px");
      bar.style.setProperty("--idle-scale-x", "1"); bar.style.setProperty("--idle-scale-y", "1");
    });
  }
  private renderDots(at: number, reduced: boolean) {
    const poses = idleMotion(at, reduced).poses;
    el("mini-balance").style.setProperty("--glow", "0");
    el("mini-balance").style.setProperty("--grain", "0");
    el("mini-balance").style.setProperty("--clarity-blur", "0px");
    el("mini-balance").querySelectorAll<HTMLElement>(".bar").forEach((bar, i) => {
      bar.style.setProperty("--bar-extension", "0px");
      bar.style.setProperty("--idle-x", String(poses[i].x)); bar.style.setProperty("--idle-y", `${poses[i].y}px`);
      bar.style.setProperty("--idle-scale-x", String(poses[i].scaleX)); bar.style.setProperty("--idle-scale-y", String(poses[i].scaleY));
    });
  }
  private renderRound(state: GameState | null, dt: number, reduced: boolean) {
    const current = state ?? this.roundState!;
    el("mini-progress-fill").style.width = `${current.elapsedMs / GAME_CONFIG.durationMs * 100}%`;
    el("mini-progress-label").textContent = current.kind === "flow" ? `연결 유지 ${(current.holdMs / 1000).toFixed(1)} / 8초` : "입력 중에만 진행 · 20초";
    el("mini-lives").hidden = current.kind !== "flow";
    const livesText = current.kind === "flow"
      ? `남은 기회 ${Math.max(0, GAME_CONFIG.maxExits - current.exits)} / ${GAME_CONFIG.maxExits}${current.offPath ? " · 도로로 돌아오세요" : ""}` : "";
    if (el("mini-lives").textContent !== livesText) el("mini-lives").textContent = livesText;
    el("mini-hold").dataset.offPath = String(current.kind === "flow" && current.offPath);
    el("mini-hold").style.setProperty("--game-glow", String(current.glow));
    const idle = current.elapsedMs === 0 && !current.valid;
    el("mini-svg").toggleAttribute("hidden", current.kind === "resonance" || idle);
    el("mini-balance").hidden = current.kind !== "resonance" && !idle;
    if (idle) { this.idleTime += Math.min(dt, 80); this.renderDots(this.idleTime, reduced); return; }
    if (current.kind === "resonance") { this.renderBalance(current.balance); return; }
    let path = "";
    for (let i = 0; i <= 80; i++) {
      const world = current.distance + (i / 80 * 10 - 2.75);
      path += `${i ? "L" : "M"}${i * 10},${170 - pathPitch(current.kind, world) * 13} `;
    }
    document.getElementById("mini-path")!.setAttribute("d", path);
    const ticks = document.getElementById("mini-road-ticks")!;
    ticks.setAttribute("d", path);
    ticks.setAttribute("stroke-width", current.kind === "flow" ? "89" : "40");
    ticks.setAttribute("stroke-dashoffset", String(reduced ? 0 : current.distance * 80));
    document.getElementById("mini-path")!.setAttribute("stroke-dashoffset", String(reduced ? 0 : current.distance * 80));
    document.getElementById("mini-corridor")!.setAttribute("d", path);
    document.getElementById("mini-corridor")!.setAttribute("stroke-width", current.kind === "flow" ? "91" : "42");
    const dot = document.getElementById("mini-player")!;
    dot.setAttribute("cy", String(170 - current.pitch * 13));
    dot.setAttribute("fill", current.offPath ? "#efb088" : current.glow > .1 ? "#adf891" : "#e3e5df");
  }
}
