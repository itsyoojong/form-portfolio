import { FEEDBACK_POLICY } from "./feedback-policy.js";
import { clamp, FeedbackEngine, geometryAvailable, type Analysis, type VisualState } from "./core.js";
import type { VoiceControl } from "./voice-control.js";

export type GameKind = "flow" | "pitch" | "resonance";
export const GAME_CONFIG = Object.freeze({
  maxExits: 3, exitDwellMs: 400, reentryMs: 400, maxOffPathMs: 3000,
  durationMs: 20000, captureMs: 8000, flowHoldMs: 8000, pathHoldMs: 1200,
  resonanceIdleMs: 1800, flowWidth: 3.5, pitchWidth: 1.6, markerDwellMs: 700,
  resonanceTargetMin: FEEDBACK_POLICY.target.entryScoreMin, bTargetMax: FEEDBACK_POLICY.target.entryBMax, bPositiveThreshold: .45, tLowThreshold: .65,
  pitchWindowMs: 1000, pitchRangeThreshold: 2.5, traceStepMs: 100,
});
export function pathPitch(kind: GameKind, distance: number) {
  return kind === "flow" ? .45 * Math.sin(distance * .55) : 3 * Math.sin(distance * .85);
}
export interface GameState {
  kind: GameKind; elapsedMs: number; distance: number; pitch: number;
  holdMs: number; bestHoldMs: number; glow: number; complete: boolean;
  valid: boolean; silenceMs: number; exits: number; offPath: boolean; offPathMs: number;
  failed: boolean; failureReason: "exits" | "off-path" | null; balance: VisualState;
}
export class MiniGameEngine {
  private feedback: FeedbackEngine;
  private state: GameState;
  private exitCounted = false;
  private reentryMs = 0;
  constructor(kind: GameKind, private config = GAME_CONFIG) {
    const target = FEEDBACK_POLICY.target;
    // Custom game goals drive both hold time and light, preserving the default hysteresis margins.
    this.feedback = new FeedbackEngine({ ...FEEDBACK_POLICY, target: {
      ...target, entryBMax: config.bTargetMax, entryScoreMin: config.resonanceTargetMin,
      sustainBMax: config.bTargetMax + (target.sustainBMax - target.entryBMax),
      sustainScoreMin: config.resonanceTargetMin - (target.entryScoreMin - target.sustainScoreMin),
    } });
    this.state = { kind, elapsedMs: 0, distance: 0, pitch: 0, holdMs: 0, bestHoldMs: 0,
      glow: 0, complete: false, valid: false, silenceMs: 0, exits: 0, offPath: false, offPathMs: 0,
      failed: false, failureReason: null, balance: this.feedback.update(null, 0) };
  }
  snapshot(): GameState { return structuredClone(this.state); }
  update(control: VoiceControl, analysis: Analysis | null, dt: number, speed = 1): GameState {
    const state = this.state;
    if (state.complete || state.failed) return this.snapshot();
    state.valid = control.valid && control.candidate;
    if (!state.valid) {
      state.silenceMs += clamp(dt, 0, 80);
      state.holdMs = 0;
      if (state.kind === "resonance" && state.silenceMs >= this.config.resonanceIdleMs) {
        state.balance = this.feedback.update(null, dt); state.glow = state.balance.glow;
      }
      // Position, pitch, path light, world clock all freeze. No gravity/death.
      return this.snapshot();
    }
    state.silenceMs = 0;
    const activeDt = Math.min(clamp(control.activeMs, 0, 80), this.config.durationMs - state.elapsedMs);
    state.elapsedMs += activeDt;
    state.distance += activeDt / 1000 * clamp(speed, .5, 1.5);
    state.pitch = control.offset;
    const withinPath = Math.abs(control.offset - pathPitch(state.kind, state.distance)) <=
      (state.kind === "flow" ? this.config.flowWidth : this.config.pitchWidth);
    if (state.kind === "flow") {
      state.offPath = !withinPath;
      if (!withinPath) {
        this.reentryMs = 0;
        state.offPathMs += activeDt;
        if (!this.exitCounted && state.offPathMs >= this.config.exitDwellMs) {
          state.exits++; this.exitCounted = true;
        }
        if (state.exits >= this.config.maxExits || state.offPathMs >= this.config.maxOffPathMs) {
          state.failed = true;
          state.failureReason = state.exits >= this.config.maxExits ? "exits" : "off-path";
          state.valid = false; state.holdMs = 0; state.glow = 0;
          return this.snapshot();
        }
      } else {
        this.reentryMs += activeDt;
        // Stable reentry prevents boundary jitter from consuming multiple lives.
        if (this.reentryMs >= this.config.reentryMs) {
          state.offPathMs = 0; this.exitCounted = false;
        }
      }
    }
    const onTarget = state.kind === "resonance" ? geometryAvailable(analysis) && analysis!.b !== null && analysis!.scores.every(s => s >= this.config.resonanceTargetMin) && Math.abs(analysis!.b!) <= this.config.bTargetMax : withinPath;
    state.holdMs = onTarget ? state.holdMs + activeDt : 0;
    state.bestHoldMs = Math.max(state.bestHoldMs, state.holdMs);
    if (state.kind === "resonance") {
      state.balance = this.feedback.update(analysis, activeDt);
      state.glow = state.balance.glow;
    } else {
      const goal = state.kind === "flow" ? this.config.flowHoldMs : this.config.pathHoldMs;
      const target = state.holdMs >= goal ? 1 : 0;
      state.glow += (target - state.glow) * (1 - Math.exp(-activeDt / 250));
    }
    state.complete = state.elapsedMs >= this.config.durationMs;
    return this.snapshot();
  }
}

export interface ObservationMarker { kind: GameKind; startMs: number; endMs: number; }
export interface CaptureSummary {
  durationMs: number; voicedMs: number; pausedMs: number; pitchRange: number | null;
  meanB: number | null; meanT: number | null; markers: ObservationMarker[];
  trace: number[]; source: "mic" | "mock"; referenceF0: number | null;
}
/** Evidence summaries only, kept in memory. Proxy patterns are not training labels. */
export class PhraseCapture {
  private time = 0;
  private voicedMs = 0;
  private pausedMs = 0;
  private weightedB = 0;
  private weightedT = 0;
  private analysisMs = 0;
  private tAnalysisMs = 0;
  private pitches: number[] = [];
  private recent: { at: number; pitch: number }[] = [];
  private intervals = new Map<GameKind, { start: number; duration: number }>();
  private markers: ObservationMarker[] = [];
  private referenceF0: number | null = null;
  constructor(private source: "mic" | "mock") {}
  get complete() { return this.voicedMs >= GAME_CONFIG.captureMs; }
  get progress() { return clamp(this.voicedMs / GAME_CONFIG.captureMs); }
  private close(kind: GameKind) {
    const interval = this.intervals.get(kind);
    if (interval && interval.duration >= GAME_CONFIG.markerDwellMs) this.markers.push({ kind, startMs: interval.start, endMs: interval.start + interval.duration });
    this.intervals.delete(kind);
  }
  update(control: VoiceControl, analysis: Analysis | null, elapsedMs: number) {
    if (this.complete) return;
    const dt = clamp(elapsedMs, 0, 80); this.time += dt;
    if (!control.valid || !control.candidate) {
      if (this.voicedMs > 0) this.pausedMs += dt;
      this.recent = [];
      for (const kind of ["flow", "pitch", "resonance"] as const) this.close(kind);
      return;
    }
    const activeDt = Math.min(control.activeMs, GAME_CONFIG.captureMs - this.voicedMs);
    this.voicedMs += activeDt; this.referenceF0 = control.referenceF0;
    this.recent.push({ at: this.time, pitch: control.offset });
    this.recent = this.recent.filter(p => p.at > this.time - GAME_CONFIG.pitchWindowMs);
    // Bounded 10 Hz visualization, not source audio or a reconstructed recording.
    if (this.pitches.length < Math.floor(this.voicedMs / GAME_CONFIG.traceStepMs)) this.pitches.push(control.offset);
    if (analysis?.valid && analysis.b !== null) {
      this.analysisMs += activeDt;
      this.weightedB += analysis.b * activeDt;
    }
    if (geometryAvailable(analysis)) { this.tAnalysisMs += activeDt; this.weightedT += analysis!.scores.reduce((a, b) => a + b, 0) / 4 * activeDt; }
    const range = Math.max(...this.recent.map(p => p.pitch)) - Math.min(...this.recent.map(p => p.pitch));
    const conditions: Record<GameKind, boolean> = {
      flow: !!analysis?.valid && analysis.b !== null && analysis.b > GAME_CONFIG.bPositiveThreshold,
      // A melodic movement may trigger this too: do not call it a pitch error.
      pitch: this.recent.length >= 5 && range > GAME_CONFIG.pitchRangeThreshold,
      resonance: geometryAvailable(analysis) && analysis!.scores.some(s => s < GAME_CONFIG.tLowThreshold),
    };
    for (const kind of ["flow", "pitch", "resonance"] as const) {
      if (!conditions[kind]) { this.close(kind); continue; }
      const current = this.intervals.get(kind) ?? { start: this.time - activeDt, duration: 0 };
      current.duration += activeDt; this.intervals.set(kind, current);
    }
  }
  snapshot(): CaptureSummary {
    const open = [...this.intervals].filter(([, v]) => v.duration >= GAME_CONFIG.markerDwellMs)
      .map(([kind, v]) => ({ kind, startMs: v.start, endMs: v.start + v.duration }));
    return {
      durationMs: this.time, voicedMs: this.voicedMs, pausedMs: this.pausedMs,
      pitchRange: this.pitches.length ? Math.max(...this.pitches) - Math.min(...this.pitches) : null,
      meanB: this.analysisMs ? this.weightedB / this.analysisMs : null,
      meanT: this.tAnalysisMs ? this.weightedT / this.tAnalysisMs : null,
      markers: structuredClone([...this.markers, ...open]), trace: [...this.pitches],
      source: this.source, referenceF0: this.referenceF0,
    };
  }
}
export function recommendGame(summary: CaptureSummary): { kind: GameKind; fallback: boolean } {
  const durations = { flow: 0, pitch: 0, resonance: 0 };
  summary.markers.forEach(marker => { durations[marker.kind] += marker.endMs - marker.startMs; });
  const kind = (Object.keys(durations) as GameKind[]).sort((a, b) => durations[b] - durations[a])[0];
  return { kind, fallback: durations[kind] === 0 };
}
