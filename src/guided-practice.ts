export type GuideSource = 'mic' | 'demo';
export type GuidePhase = 'welcome' | 'listen' | 'explore' | 'hold' | 'complete' | 'free';

/** Timing guides the interaction; it does not judge vocal quality or detected change. */
export const GUIDE_STEPS = Object.freeze([
  Object.freeze({ phase: 'listen' as const, title: '첫 소리를 들려주세요', instruction: '편한 음으로 아— 하고 소리를 내보세요.', durationMs: 1200 }),
  Object.freeze({ phase: 'explore' as const, title: '소리를 조금 바꿔보세요', instruction: '아—에서 하—로, 천천히 소리를 이어보세요.', durationMs: 3000 }),
  Object.freeze({ phase: 'hold' as const, title: '잠시 이어가볼까요', instruction: '편한 소리를 그대로 잠시 이어주세요.', durationMs: 2000 }),
]);

export interface GuideState {
  phase: GuidePhase;
  source: GuideSource;
  stepIndex: number;
  progress: number;
  ready: boolean;
}

/** Pure, memory-only guide. The caller owns input, rendering and any completion preference. */
export class GuidedPractice {
  private phase: GuidePhase;
  private source: GuideSource = 'mic';
  private elapsedMs = 0;

  constructor(completed = false) { this.phase = completed ? 'free' : 'welcome'; }

  get state(): GuideState {
    const stepIndex = GUIDE_STEPS.findIndex(step => step.phase === this.phase);
    const duration = stepIndex < 0 ? null : GUIDE_STEPS[stepIndex].durationMs;
    return {
      phase: this.phase, source: this.source, stepIndex,
      progress: duration === null ? 0 : Math.min(1, this.elapsedMs / duration),
      ready: duration !== null && this.elapsedMs >= duration,
    };
  }

  get active() { return GUIDE_STEPS.some(step => step.phase === this.phase); }

  start(source: GuideSource): GuideState {
    this.source = source; this.phase = 'listen'; this.elapsedMs = 0;
    return this.state;
  }

  setSource(source: GuideSource): GuideState {
    if (source !== this.source) { this.source = source; this.elapsedMs = 0; }
    return this.state;
  }

  update(voiced: boolean, dt: number): GuideState {
    const state = this.state;
    if (!this.active || state.ready || !Number.isFinite(dt) || dt <= 0) return state;
    const elapsed = Math.min(dt, 80);
    if (voiced) this.elapsedMs = Math.min(GUIDE_STEPS[state.stepIndex].durationMs, this.elapsedMs + elapsed);
    else if (this.phase !== 'explore') this.elapsedMs = 0;
    return this.state;
  }

  next(): GuideState {
    const state = this.state;
    if (!state.ready) return state;
    this.phase = GUIDE_STEPS[state.stepIndex + 1]?.phase ?? 'complete';
    this.elapsedMs = 0;
    return this.state;
  }

  pause(): GuideState {
    // A reached step remains available after releasing the mic or leaving the window.
    if (this.phase !== 'explore' && !this.state.ready) this.elapsedMs = 0;
    return this.state;
  }

  skip(): GuideState { this.phase = 'free'; this.elapsedMs = 0; return this.state; }

  finish(): GuideState {
    if (this.phase === 'complete') { this.phase = 'free'; this.elapsedMs = 0; }
    return this.state;
  }
}
