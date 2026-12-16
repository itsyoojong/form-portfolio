import { GuidedPractice, GUIDE_STEPS, type GuideSource } from './guided-practice.js';
import { clamp, mockAnalysis, scoresFromT, type Analysis } from './core.js';

export const GUIDE_PREFERENCE_KEY = 'form:guided-intro:v1';
const el = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
function hasSeenGuide(): boolean {
  try { return ['complete', 'skipped'].includes(window.localStorage.getItem(GUIDE_PREFERENCE_KEY) ?? ''); }
  catch { return false; }
}
/** Stores only an explicit introduction preference, never voice or analysis evidence. */
function remember(value: 'complete' | 'skipped') {
  try { window.localStorage.setItem(GUIDE_PREFERENCE_KEY, value); } catch { /* A blocked preference does not block practice. */ }
}

export class GuidedPracticeUI {
  private guide = new GuidedPractice(hasSeenGuide());
  private visible = true;
  private demoTime = 0;
  private demoSuspended = false;
  private renderKey = '';
  private listening = false;
  private pending = false;
  private voiced = false;
  constructor(private stopInput: () => void, private closeControls: () => void) {
    el('guide-primary').addEventListener('click', () => {
      const state = this.guide.state;
      if (state.phase === 'welcome') this.begin(state.source);
      else if (state.phase === 'complete') {
        this.stopInput(); this.guide.finish(); remember('complete'); this.render(); el('hold-surface').focus();
      } else if (state.ready) {
        this.guide.next(); this.demoTime = 0; this.demoSuspended = false;
        if (this.guide.state.phase === 'complete') this.stopInput();
        this.render(true);
      } else if (this.demoPaused) {
        this.demoSuspended = false; this.render();
      }
    });
    el('guide-secondary').addEventListener('click', () => {
      if (this.guide.state.phase === 'complete') this.begin(this.guide.state.source);
      else this.dismiss();
    });
    this.render();
  }
  get active() { return this.visible && this.guide.active && !this.demoSuspended; }
  get demoPaused() { return this.visible && this.guide.active && this.guide.state.source === 'demo' && this.demoSuspended; }
  get shown() { return this.visible && this.guide.state.phase !== 'free'; }
  get caption() {
    if (this.guide.state.source === 'demo') return '화면 예시 · 실제 분석 아님';
    return this.pending ? '마이크 권한 대기 중' : this.listening ? '마이크 켜짐 · 누르는 동안 입력' : '내 소리로 익히는 FORM';
  }
  setVisible(visible: boolean) { this.visible = visible; this.render(); }
  setSource(source: GuideSource) { this.guide.setSource(source); this.demoTime = 0; this.demoSuspended = false; this.render(); }
  begin(source: GuideSource) {
    this.stopInput(); this.closeControls(); this.guide.start(source); this.demoTime = 0; this.demoSuspended = false; this.visible = true;
    this.render(true);
  }
  dismiss() {
    this.stopInput(); this.guide.skip(); remember('skipped'); this.render(); el('hold-surface').focus();
  }
  /** Existing direct Shift/touch input remains a shortcut to free exploration. */
  directInput() { if (this.guide.state.phase === 'welcome') this.dismiss(); }
  pause() {
    this.listening = this.pending = this.voiced = false;
    if (this.guide.active && this.guide.state.source === 'demo') this.demoSuspended = true;
    this.guide.pause(); this.render();
  }
  demoAnalysis(dt: number): Analysis | null {
    if (!this.active || this.guide.state.source !== 'demo') return null;
    this.demoTime += Number.isFinite(dt) ? clamp(dt, 0, 80) : 0;
    const phase = this.guide.state.phase;
    if (phase === 'explore') return mockAnalysis(.85 * Math.sin(this.demoTime / 650), scoresFromT(.35 + .25 * Math.sin(this.demoTime / 1200)));
    return mockAnalysis(0, scoresFromT(phase === 'hold' ? 1 : .3));
  }
  update(voiced: boolean, dt: number, listening: boolean, pending: boolean) {
    this.listening = listening; this.pending = pending; this.voiced = voiced;
    if (this.active) this.guide.update(voiced, dt);
    this.render();
  }
  private render(focus = false) {
    const state = this.guide.state, active = this.guide.active;
    const demo = state.source === 'demo';
    el('guide-panel').hidden = state.phase === 'free';
    el('instrument').dataset.guided = String(this.shown);
    if (this.visible) el('interaction-hint').hidden = this.shown;
    if (state.phase === 'free') {
      el('hold-surface').setAttribute('aria-label', demo ? 'Mock 피드백 표시. Controls에서 값을 조절하세요.' : '누르는 동안 마이크 입력. 키보드는 Shift를 누르세요.');
      this.renderKey = ''; return;
    }
    const key = [state.phase, state.source, state.ready, this.demoSuspended, this.listening, this.pending, this.voiced].join(':');
    if (key !== this.renderKey) {
      this.renderKey = key;
      const welcome = state.phase === 'welcome', complete = state.phase === 'complete';
      el('guide-step').textContent = welcome ? '처음 만나는 FORM' : complete ? '세 단계 마침' : `${state.stepIndex + 1} / 3 · ${demo ? '화면으로 익히기' : '내 소리로 익히기'}`;
      const step = GUIDE_STEPS[state.stepIndex];
      el('guide-title').textContent = welcome ? demo ? '소리와 형태를 연결해봐요' : '내 소리의 모양을 알아봐요' : complete ? '이제 내 속도로 탐색해요'
        : demo ? ({ listen: '소리가 형태로 바뀌어요', explore: '표면과 모양을 살펴봐요', hold: '정렬과 빛을 살펴봐요' }[state.phase as 'listen' | 'explore' | 'hold']) : step?.title ?? '';
      el('guide-instruction').textContent = welcome
        ? demo ? '마이크 없이 화면 예시로 변화와 움직임을 익혀보세요.' : '소리를 내고, 조금 바꾸고, 잠깐 이어보는 짧은 가이드예요.'
        : complete ? demo ? '화면 예시를 살펴봤어요. 자유 탐색에서 직접 형태를 바꿔보세요.' : '방금 느낀 반응을 떠올리며 편한 소리로 자유롭게 바꿔보세요.'
          : demo ? ({ listen: '소리가 들어오면 점이 늘어나는 예시를 살펴보세요.', explore: '흐림과 잔 질감, 길이가 달라지는 모습을 살펴보세요.', hold: '네 형태가 정렬되고 초록빛이 머무는 예시를 살펴보세요.' }[state.phase as 'listen' | 'explore' | 'hold']) : step?.instruction ?? '';
      el('guide-source').hidden = !demo;
      el('guide-source').textContent = '화면 예시 · 마이크 사용 없음 · 실제 발성 판정 아님';
      el('guide-progress').hidden = !active;
      el('guide-feedback').hidden = !active;
      el('guide-feedback').textContent = state.ready
        ? demo ? '예시를 살펴봤다면 다음으로 가세요.' : state.phase === 'hold' ? '2초 동안 소리를 이어봤어요. 다음으로 가세요.' : '소리를 멈추고 다음으로 가도 좋아요.'
        : demo ? this.demoSuspended ? '잠시 멈췄어요. 계속 보기를 누르면 이어집니다.' : '예시를 보는 동안 진행해요.' : this.pending ? '권한을 허용한 뒤 Shift나 가운데 영역을 다시 눌러주세요.'
          : this.voiced ? state.phase === 'explore' ? '천천히 바꾸며 화면의 반응을 살펴보세요.' : '소리를 듣고 있어요. 편하게 이어주세요.'
            : this.listening ? '소리가 들리면 진행해요. 편하게 아— 해보세요.' : 'Shift를 누르거나, 모바일에서는 가운데를 길게 누르세요.';
      const primary = el<HTMLButtonElement>('guide-primary');
      primary.textContent = welcome ? demo ? '화면 가이드 시작' : '가이드 시작' : complete ? '자유롭게 탐색' : this.demoPaused && !state.ready ? '예시 계속 보기' : state.phase === 'hold' ? '가이드 마치기' : '다음';
      primary.disabled = active && !state.ready && !this.demoPaused;
      el('guide-secondary').textContent = complete ? '한 번 더 익히기' : welcome ? '바로 탐색' : '가이드 나가기';
    }
    el('hold-surface').setAttribute('aria-label', demo
      ? this.shown ? '가이드 화면 예시. 마이크를 사용하지 않습니다.' : 'Mock 피드백 표시. Controls에서 값을 조절하세요.'
      : '누르는 동안 마이크 입력. 키보드는 Shift를 누르세요.');
    const progress = Math.round(state.progress * 100);
    el('guide-progress').setAttribute('aria-valuenow', String(progress));
    el('guide-progress').setAttribute('aria-valuetext', `${demo ? '예시' : '소리 감지'} ${progress}%`);
    el('guide-progress-fill').style.width = `${progress}%`;
    if (focus && this.shown) el('guide-title').focus();
  }
}
