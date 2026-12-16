import { MicrophoneInput } from './microphone.js';
import { detectVoice } from './voice-control.js';
import { clamp } from './core.js';
import { AcousticExtractor } from './acoustics.js';
import { MEASUREMENT_VERSION, PITCH_HOLD_MS, PitchRangeTracker, RANGE_CONFIG, SPECTRUM_CAPTURE, SpectrumRecording, SpectrumReferenceLine, TASKS, VOICE_RANGES, compareRange, isSpectrumVoice, midi, note, relativeBands, spectrumCaptureState, summarize } from './measurement.js';

const el = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
type Take = { label: string; recording: SpectrumRecording; url: string; start: number; end: number };
const pitchAngle = (f0: number) => -135 + clamp((midi(f0) - midi(50)) / (midi(1500) - midi(50))) * 270;
/** Re-rendering the same result must not restart its reveal animation. */
export function renderPitchResult(root: HTMLElement, low: number | null, high: number | null) {
  root.hidden = low === null || high === null;
  if (low === null || high === null) { root.replaceChildren(); delete root.dataset.range; return; }
  const key = `${low}:${high}`;
  if (root.dataset.range === key) return;
  root.dataset.range = key; root.replaceChildren();
  const comparison = compareRange(low, high);
  const matches: readonly number[] = comparison.matches;
  root.classList.toggle('is-unclassified', !matches.length);
  const names = matches.map(i => VOICE_RANGES[i].name);
  const label = names.join(' / ');
  const caption = matches.length ? `${matches.map(i => VOICE_RANGES[i].korean).join(' · ')} ${matches.length > 1 ? '경계 영역' : '참고 음역에 가까워요'}`
    : comparison.reason === 'narrow' ? '비교할 음역이 좁아요 · 저음과 고음을 더 탐색해 주세요' : '참고 유형 하나로 설명하기 어려운 범위예요';
  const range = document.createElement('p'); range.className = 'pitch-result-range'; range.textContent = `${note(low)} ~ ${note(high)}`;
  const accessible = document.createElement('p'); accessible.className = 'pitch-sr-only'; accessible.setAttribute('role', 'status');
  accessible.textContent = `측정 음역 ${note(low)}부터 ${note(high)}까지. ${caption}. 성종 확정이 아닌 음역 비교입니다.`;
  const window = document.createElement('div'); window.className = 'pitch-type-window'; window.setAttribute('aria-hidden', 'true');
  if (matches.length) {
    const first = matches[0], last = matches.at(-1)!;
    const entries: string[] = [...VOICE_RANGES, ...VOICE_RANGES, ...VOICE_RANGES].map(r => r.name);
    entries.push(VOICE_RANGES[(first + VOICE_RANGES.length - 1) % VOICE_RANGES.length].name, label, VOICE_RANGES[(last + 1) % VOICE_RANGES.length].name);
    const reel = document.createElement('div'); reel.className = 'pitch-type-reel';
    reel.style.setProperty('--slot-index', String(entries.length - 2));
    entries.forEach((name, i) => { const span = document.createElement('span'); span.textContent = name;
      if (i === entries.length - 2) span.className = `is-selected${matches.length > 1 ? ' is-shared' : ''}`;
      reel.append(span);
    }); window.append(reel);
  } else { const span = document.createElement('span'); span.className = 'pitch-type-static'; span.textContent = '더 탐색해 주세요'; window.append(span); }
  const description = document.createElement('p'); description.className = 'pitch-result-caption'; description.textContent = `${caption} · 성종 확정 아님`;
  const graphWindow = document.createElement('div'); graphWindow.className = 'pitch-graph-window'; graphWindow.setAttribute('role', 'img');
  graphWindow.setAttribute('aria-label', `음높이 비교 그래프. 빨간 선은 이번 측정 ${note(low)}에서 ${note(high)}. ${VOICE_RANGES.map((r, i) => `${matches.includes(i) ? '선택된 ' : ''}${r.name}: ${note(440 * 2 ** ((r.low - 69) / 12))}에서 ${note(440 * 2 ** ((r.high - 69) / 12))}`).join(', ')}. 유형은 흰 선과 화살표로 표시됩니다.`);
  const graphReel = document.createElement('div'); graphReel.className = 'pitch-graph-reel'; graphReel.setAttribute('aria-hidden', 'true');
  // Shared semitone axis, expanded only when the measured endpoints need more space.
  const lo = midi(low), hi = midi(high), min = Math.min(36, Math.floor(lo / 12) * 12), max = Math.max(84, Math.ceil(hi / 12) * 12);
  const x = (n: number) => 100 + (n - min) / (max - min) * 510;
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); svg.setAttribute('viewBox', '0 0 640 230');
  // All interpolation below is internal reference text or finite measured numbers.
  svg.innerHTML = `<rect class="measure-band" x="${x(lo)}" y="20" width="${Math.max(1, x(hi) - x(lo))}" height="176" />
    <text x="8" y="22">이번 측정</text><line class="measured-line" x1="${x(lo)}" x2="${x(hi)}" y1="18" y2="18" />
    <path class="measured-bound" d="M${x(lo)},12v12 M${x(hi)},12v12" />`;
  for (let n = min; n <= max; n += 12) svg.innerHTML += `<line class="axis-line" x1="${x(n)}" x2="${x(n)}" y1="34" y2="196" /><text x="${x(n)}" y="218" text-anchor="middle">C${n / 12 - 1}</text>`;
  VOICE_RANGES.forEach((r, i) => {
    const y = 50 + i * 27, selected = matches.includes(i);
    svg.innerHTML += `<text class="${selected ? 'selected-label' : ''}" x="8" y="${y + 4}">${selected ? '› ' : ''}${r.name}</text><line class="range-line ${selected ? 'selected-line' : ''}" x1="${x(r.low)}" x2="${x(r.high)}" y1="${y}" y2="${y}" />`;
  });
  for (let i = 0; i < 4; i++) graphReel.append(svg.cloneNode(true));
  graphWindow.append(graphReel); root.append(range, accessible, window, graphWindow, description);
}
/** Standalone, local-only guided tools. Never fits or replaces any B/T calibration. */
export class MeasurementWorkspace {
  isOpen = false;
  private kind: 'pitch' | 'spectrum' = 'pitch';
  private input = new MicrophoneInput();
  private generation = 0;
  private pending = false;
  private active = false;
  private finishing = false;
  private lastSample = 0;
  private timeout: ReturnType<typeof setTimeout> | undefined;
  private tracker = new PitchRangeTracker('low');
  private low: number | null = null;
  private high: number | null = null;
  private pitchStarted = false;
  private recording: SpectrumRecording | null = null;
  private draft: Take | null = null;
  private takes: Take[] = [];
  private referenceLine: SpectrumReferenceLine | null = null;
  private liveExtractor = new AcousticExtractor();
  private livePosition: number | null = null;
  private liveAt = 0;
  private playEnd: number | null = null;
  private playGeneration = 0;
  private playbackTimer: ReturnType<typeof setInterval> | undefined;
  constructor() {
    el('measure-start').addEventListener('click', () => {
      if (!this.isOpen || this.pending || this.finishing) return;
      if (this.kind === 'pitch') {
        if (this.high !== null) return;
        this.pause();
        this.pitchStarted = true;
        this.tracker = new PitchRangeTracker(this.low === null ? 'low' : 'high');
      }
      void this.start();
    });
    el('measure-confirm').addEventListener('click', () => this.confirmPitch());
    el('measure-stop').addEventListener('click', () => {
      if (this.kind === 'spectrum' && this.takes.length < TASKS.length && this.active) void this.finish(); else this.pause();
    });
    el('measure-reset').addEventListener('click', () => this.reset());
    el('measure-retake').addEventListener('click', () => { this.dropDraft(); this.render(); });
    el('measure-play').addEventListener('click', () => { if (this.draft) void this.play(this.draft); });
    el('measure-accept').addEventListener('click', () => this.accept());
    el<HTMLAudioElement>('measure-audio').addEventListener('timeupdate', () => this.checkPlayback());
  }
  open(kind: 'pitch' | 'spectrum') {
    this.close(); this.kind = kind; this.isOpen = true;
    el('pitch-workspace').hidden = false;
    document.querySelector<HTMLElement>('.mode-switch')!.hidden = true;
    el('debug-toggle').hidden = true;
    this.render(); el('pitch-title').focus();
  }
  close() {
    this.pause(); this.dropDraft(); this.takes.forEach(t => URL.revokeObjectURL(t.url)); this.takes = [];
    this.low = this.high = null; this.pitchStarted = false; this.tracker = new PitchRangeTracker('low'); this.isOpen = false;
    this.referenceLine = null;
    el('measure-results').replaceChildren();
    renderPitchResult(el('pitch-result'), null, null);
    el('pitch-workspace').classList.remove('has-pitch-result');
    el('pitch-workspace').hidden = true;
    document.querySelector<HTMLElement>('.mode-switch')!.hidden = false;
    el('debug-toggle').hidden = false;
  }
  reset() {
    this.pause(); this.dropDraft(); this.takes.forEach(t => URL.revokeObjectURL(t.url)); this.takes = [];
    this.referenceLine = null;
    this.low = this.high = null; this.pitchStarted = false; this.tracker = new PitchRangeTracker('low'); this.render();
  }
  private stopPlayback() {
    this.playGeneration++; this.playEnd = null; clearInterval(this.playbackTimer);
    el<HTMLAudioElement>('measure-audio').pause();
  }
  pause() {
    this.generation++; this.input.stop(); clearTimeout(this.timeout);
    const interrupted = this.active || this.pending || this.finishing;
    this.active = this.pending = this.finishing = false; this.recording = null;
    this.liveExtractor.reset(); this.livePosition = null; this.liveAt = 0;
    this.stopPlayback();
    if (this.isOpen) {
      this.render();
      if (interrupted) this.status('입력을 중단했어요. 다시 시작할 수 있습니다.');
    }
  }
  private status(text: string) { el('measure-status').textContent = text; }
  private dropDraft() {
    this.stopPlayback(); const audio = el<HTMLAudioElement>('measure-audio');
    audio.removeAttribute('src'); audio.load();
    if (this.draft) URL.revokeObjectURL(this.draft.url); this.draft = null;
  }
  private async start() {
    if (!this.isOpen || this.active || this.pending || this.finishing || this.draft ||
        (this.kind === 'pitch' ? this.high !== null : this.takes.length === TASKS.length && !this.referenceLine?.usable)) return;
    this.stopPlayback(); this.pending = true; const token = ++this.generation;
    this.render(); this.status('마이크 준비 중 · 브라우저에서 권한을 허용해 주세요.');
    try {
      const ready = await this.input.start();
      if (token !== this.generation) return;
      if (!ready || !this.isOpen || document.hidden) { this.pause(); return; }
      if (this.kind === 'spectrum' && this.takes.length < TASKS.length) {
        this.recording = null;
        const pcmReady = await this.input.startPcm((chunk, rate) => {
          if (token !== this.generation) return;
          try {
            this.recording ??= new SpectrumRecording(rate); this.recording.append(chunk);
            if (this.active && (spectrumCaptureState(this.recording.frames).complete || this.recording.duration >= SPECTRUM_CAPTURE.maxSeconds)) void this.finish();
          } catch { this.pause(); this.status('녹음을 처리하지 못했어요. 다시 시도해 주세요.'); }
        }, () => void this.finish(), () => { this.pause(); this.status('녹음이 중단됐어요. 다시 시도해 주세요.'); });
        if (token !== this.generation || !pcmReady) return;
      } else if (this.kind === 'pitch') this.tracker = new PitchRangeTracker(this.low === null ? 'low' : 'high');
      this.pending = false; this.active = true; this.lastSample = 0;
      if (this.kind === 'pitch' || this.takes.length < TASKS.length) this.timeout = setTimeout(() => {
        if (this.kind === 'spectrum') void this.finish();
        else { this.pause(); this.status('측정을 잠시 멈췄어요. 확인한 음을 선택하거나 다시 시작해 주세요.'); }
      }, this.kind === 'pitch' ? 30000 : SPECTRUM_CAPTURE.maxSeconds * 1000);
      this.render();
    } catch (error) {
      if (token !== this.generation) return;
      this.pause();
      this.status(error instanceof Error && error.name === 'NotAllowedError'
        ? '마이크 권한이 필요합니다. 브라우저에서 허용한 뒤 다시 시작해 주세요.'
        : '마이크를 시작하지 못했어요. 장치 연결과 브라우저의 녹음 지원을 확인해 주세요.');
    }
  }
  update(now: number) {
    if (!this.isOpen || !this.active || now - this.lastSample < 60) return;
    this.lastSample = now;
    const audio = this.input.read(now);
    if (!audio) { this.pause(); this.status('마이크 연결이 끊어졌어요. 다시 시작해 주세요.'); return; }
    if (this.kind === 'pitch') {
      const sample = detectVoice(audio, RANGE_CONFIG);
      const clipped = audio.samples.some(v => Math.abs(v) >= .999);
      const f0 = this.tracker.update(sample, now, clipped);
      el('measure-note').textContent = note(f0);
      el('measure-needle').hidden = f0 === null;
      if (f0) el('measure-needle').style.transform = `rotate(${pitchAngle(f0)}deg)`;
      el('measure-progress').style.strokeDasharray = `${this.tracker.progress * 100} 100`;
      el<HTMLButtonElement>('measure-confirm').disabled = !this.canConfirm();
      this.status(clipped ? '입력이 너무 커요. 마이크 입력 크기를 낮춰 주세요.'
        : f0 === null ? `소리 대기 중 · 같은 음을 ${PITCH_HOLD_MS / 1000}초 이어주세요.`
        : this.tracker.best === null ? `같은 음 유지 · ${(this.tracker.progress * PITCH_HOLD_MS / 1000).toFixed(1)} / ${PITCH_HOLD_MS / 1000}초`
        : `확인한 ${this.low === null ? '낮은' : '높은'} 음 ${note(this.tracker.best)} · 원하면 더 탐색해도 좋아요.`);
    } else if (this.takes.length === TASKS.length) {
      const acoustic = this.liveExtractor.analyze(audio.samples, audio.sampleRate, now);
      const frame = { acoustic, bands: relativeBands(audio.samples, audio.sampleRate), startSample: 0, endSample: audio.samples.length, startSec: 0, endSec: audio.samples.length / audio.sampleRate };
      const position = isSpectrumVoice(frame) ? this.referenceLine?.locate({ bands: frame.bands, cpps: acoustic.cpps, hnr: acoustic.hnr }) ?? null : null;
      const marker = el('spectrum-marker'); marker.hidden = position === null;
      if (position === null) {
        this.livePosition = null; this.liveAt = 0;
        el('spectrum-position').textContent = !frame.bands || acoustic.rms < .006 ? '소리를 기다리고 있어요' : '기준과 비교하기 어려운 소리예요';
        el('spectrum-axis').setAttribute('aria-label', `내 소리 위치 · ${el('spectrum-position').textContent}`);
        this.status('녹음한 기준과 비슷한 음정과 크기로 소리를 내보세요.');
      } else {
        const alpha = this.liveAt ? 1 - Math.exp(-(now - this.liveAt) / 180) : 1;
        this.livePosition = this.livePosition === null ? position : this.livePosition + alpha * (position - this.livePosition);
        this.liveAt = now; marker.style.left = `${this.livePosition * 100}%`;
        const label = this.livePosition < .35 ? '아에 가까운 소리' : this.livePosition > .65 ? '하에 가까운 소리' : '아와 하 사이';
        el('spectrum-position').textContent = label;
        el('spectrum-axis').setAttribute('aria-label', `내 소리 위치 · ${label}`);
        this.status('아에서 하로, 하에서 아로 천천히 이어보세요.');
      }
    } else {
      const frame = this.recording?.frames.at(-1);
      const capture = spectrumCaptureState(this.recording?.frames ?? []);
      const audible = !!frame && isSpectrumVoice(frame);
      el('measure-note').textContent = audible ? TASKS[this.takes.length].label : '·';
      el('measure-orb').style.transform = `scale(${1 + (audible ? Math.min(.08, (frame?.acoustic.rms ?? 0) * .8) : 0)})`;
      el('measure-progress').style.strokeDasharray = `${Math.min(100, capture.validSeconds / SPECTRUM_CAPTURE.targetSeconds * 100)} 100`;
      this.status(audible ? `소리를 담고 있어요 · ${capture.validSeconds.toFixed(1)} / ${SPECTRUM_CAPTURE.targetSeconds}초` : '유효한 소리를 기다리고 있어요 · 아— 또는 하—를 이어주세요.');
      if (capture.complete) void this.finish();
    }
  }
  private canConfirm() { return this.tracker.best !== null && (this.low === null || this.tracker.best >= this.low); }
  private confirmPitch() {
    if (this.kind !== 'pitch' || this.pending || this.high !== null || !this.canConfirm()) return;
    const value = this.tracker.best!; this.pause();
    if (this.low === null) { this.low = value; this.tracker = new PitchRangeTracker('high'); }
    else this.high = value;
    this.render(); el('pitch-title').focus();
    if (this.high === null) void this.start();
  }
  private async finish() {
    if (!this.active || this.kind !== 'spectrum' || this.finishing) return;
    const token = this.generation; this.finishing = true; this.active = false; clearTimeout(this.timeout);
    this.render(); this.status('녹음을 마무리하고 있어요.');
    try {
      const ok = await this.input.finishPcm();
      if (token !== this.generation) return;
      this.finishing = false; const recording = this.recording; this.recording = null;
      const selection = recording && spectrumCaptureState(recording.frames).selection;
      if (!ok || !recording || !selection) {
        this.render(); this.status('비교할 소리가 충분하지 않아요. 다시 녹음해 주세요.'); return;
      }
      this.draft = { label: TASKS[this.takes.length].label, recording, url: URL.createObjectURL(recording.wav()), start: Math.max(0, selection.startSec - .12), end: Math.min(recording.duration, selection.endSec + .04) };
      this.render(); this.selectionInfo();
    } catch { if (token === this.generation) { this.pause(); this.status('녹음을 마무리하지 못했어요. 다시 시도해 주세요.'); } }
  }
  private selectionInfo() {
    if (!this.draft) return;
    const summary = summarize(this.draft.recording.frames, this.draft.start, this.draft.end);
    el<HTMLButtonElement>('measure-accept').disabled = summary.count < 5;
    el('measure-auto-selection').textContent = `소리가 이어진 ${(this.draft.end - this.draft.start).toFixed(1)}초를 자동으로 골랐어요.`;
    this.status('자동 선택한 소리를 들어보고 기준으로 사용해 주세요.');
  }
  private async play(take: Take) {
    if (this.active || this.pending || this.finishing) return;
    this.stopPlayback(); const token = this.playGeneration;
    const audio = el<HTMLAudioElement>('measure-audio');
    if (audio.getAttribute('src') !== take.url) audio.src = take.url;
    audio.currentTime = take.start; this.playEnd = take.end;
    try {
      await audio.play();
      if (token !== this.playGeneration) { if (this.playEnd === null) audio.pause(); return; }
      this.playbackTimer = setInterval(() => this.checkPlayback(), 40);
    } catch { if (token === this.playGeneration) { this.stopPlayback(); this.status('재생하지 못했어요. 다시 눌러 주세요.'); } }
  }
  private checkPlayback() { if (this.playEnd !== null && el<HTMLAudioElement>('measure-audio').currentTime >= this.playEnd) this.stopPlayback(); }
  private accept() {
    if (!this.draft || summarize(this.draft.recording.frames, this.draft.start, this.draft.end).count < 5) return;
    this.stopPlayback(); this.takes.push(this.draft); this.draft = null;
    if (this.takes.length === TASKS.length) this.referenceLine = new SpectrumReferenceLine(
      summarize(this.takes[0].recording.frames, this.takes[0].start, this.takes[0].end),
      summarize(this.takes[1].recording.frames, this.takes[1].start, this.takes[1].end));
    const audio = el<HTMLAudioElement>('measure-audio'); audio.removeAttribute('src'); audio.load();
    this.render(); el(this.takes.length === TASKS.length ? 'pitch-title' : 'measure-start').focus();
  }
  private results() {
    const root = el('measure-results'); root.replaceChildren(); root.hidden = !this.takes.length;
    this.takes.forEach(take => {
      const button = document.createElement('button'); button.className = 'measure-take';
      button.disabled = this.active || this.pending || this.finishing;
      button.textContent = `${take.label}  ▶`; button.setAttribute('aria-label', `${take.label} 선택 구간 듣기`);
      button.addEventListener('click', () => void this.play(take)); root.append(button);
    });
    if (this.takes.length < 2) return;
    const details = document.createElement('details'), title = document.createElement('summary');
    title.textContent = '선택 구간의 음향 비교'; details.append(title);
    const wrap = document.createElement('div'); wrap.className = 'measure-table-wrap';
    const table = document.createElement('table');
    const rows: (string | null | number)[][] = [['구간', 'CPPS', 'HNR', 'H1−H2', 'Tilt', 'dBFS', 'F0']];
    this.takes.forEach(t => { const s = summarize(t.recording.frames, t.start, t.end);
      rows.push([`${t.label} (${t.start.toFixed(2)}–${t.end.toFixed(2)}초)`, s.cpps, s.hnr, s.h1h2, s.spectralTilt,
        s.rms && s.rms > 0 ? 20 * Math.log10(s.rms) : null, s.f0]); });
    rows.forEach((row, index) => { const tr = document.createElement('tr'); row.forEach(v => {
      const td = document.createElement(index === 0 ? 'th' : 'td'); td.textContent = typeof v === 'number' ? v.toFixed(1) : v ?? '측정 불가'; tr.append(td);
    }); table.append(tr); });
    wrap.append(table); details.append(wrap);
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 360 140'); svg.setAttribute('role', 'img'); svg.setAttribute('aria-label', '아 실선, 하 점선의 16개 대역 상대 에너지 비교. 가로는 낮은 주파수에서 높은 주파수, 세로는 상대 에너지 -60에서 0 dB.');
    this.takes.slice(0, 2).forEach((t, i) => {
      const s = summarize(t.recording.frames, t.start, t.end); if (!s.bands) return;
      const path = document.createElementNS(svg.namespaceURI, 'path');
      path.setAttribute('d', s.bands.map((v, j) => `${j ? 'L' : 'M'}${j * 22 + 15},${10 + clamp(-v / 60) * 115}`).join(' '));
      path.setAttribute('fill', 'none'); path.setAttribute('stroke', i ? '#9fdb88' : '#dedfdc'); path.setAttribute('stroke-width', '2');
      if (i) path.setAttribute('stroke-dasharray', '5 5'); svg.append(path);
    });
    const caption = document.createElement('p'); caption.textContent = '아 실선 / 하 점선 · 60–8,000 Hz의 16개 대역 상대 에너지 (−60~0 dB 표시) · 절대 음량과 별도 비교';
    details.append(svg, caption); root.append(details);
  }
  private render() {
    const pitch = this.kind === 'pitch', done = pitch ? this.high !== null : this.takes.length === TASKS.length;
    const live = !pitch && done;
    const busy = this.pending || this.finishing;
    el('pitch-title').textContent = pitch ? '음역대 측정' : '목소리 스펙트럼';
    el('measure-eyebrow').textContent = pitch ? 'PITCH RANGE' : '아 ↔ 하';
    el('measure-step').textContent = done ? (pitch ? '이번 탐색 결과' : '아 ↔ 하 · 내 소리 위치') : pitch ? (this.low === null ? '01 · 낮은 음' : '02 · 높은 음') : `${this.takes.length + 1} / ${TASKS.length} · ${TASKS[this.takes.length].label} 기준 담기`;
    el('measure-instruction').textContent = done ? (pitch ? '이번에 확인한 범위입니다. 전체 가창 가능 음역을 확정하는 결과는 아닙니다.' : this.referenceLine?.usable ? '아에서 하로, 하에서 아로 소리를 이어보세요. 지금 내 소리가 두 기준 사이에서 움직입니다.' : '두 기준 소리의 차이가 부족하거나 비교할 정보가 부족해요. 아와 숨이 섞인 하를 다시 녹음해 주세요.')
      : pitch ? (this.low === null ? '편한 음정에서부터 내가 낼 수 있는 가장 낮은 음정을 잠시 유지해주세요.' : '내가 낼 수 있는 가장 높은 음정을 유지해주세요.') : TASKS[this.takes.length].instruction;
    el('measure-visual').hidden = live;
    el('spectrum-live').hidden = !live;
    el('spectrum-marker').hidden = true;
    el('spectrum-axis').setAttribute('aria-label', '아와 하 사이 내 소리 위치 · 입력 대기');
    el('spectrum-position').textContent = this.referenceLine?.usable ? '소리를 기다리고 있어요' : '기준을 다시 담아주세요';
    el('measure-note').textContent = done && pitch ? note(this.high) : pitch ? '·' : done ? '아 ↔ 하' : TASKS[this.takes.length].label;
    el('measure-note').classList.toggle('is-range', done && !pitch);
    el('measure-needle').hidden = !pitch || !done;
    if (pitch && done) el('measure-needle').style.transform = `rotate(${pitchAngle(this.high!)}deg)`;
    el('measure-orb').style.transform = '';
    renderPitchResult(el('pitch-result'), pitch ? this.low : null, pitch ? this.high : null);
    el('pitch-workspace').classList.toggle('has-pitch-result', pitch && done);
    el('measure-progress').style.strokeDasharray = '0 100';
    el('measure-start').hidden = (pitch && done) || (live && !this.referenceLine?.usable) || (!pitch && this.active) || !!this.draft || this.finishing;
    el<HTMLButtonElement>('measure-start').disabled = busy;
    el('measure-start').textContent = pitch ? (this.pitchStarted ? '다시하기' : '낮은음 부터 측정 시작') : this.pending ? '마이크 준비 중…' : live ? '내 소리 위치 보기' : `${TASKS[this.takes.length].label} 기준 녹음`;
    el('measure-start').className = pitch && this.pitchStarted ? 'measure-secondary' : 'mini-primary';
    el('measure-confirm').hidden = !pitch || done || !this.pitchStarted;
    el<HTMLButtonElement>('measure-confirm').disabled = !this.canConfirm() || busy;
    el('measure-confirm').textContent = '다음';
    el('measure-stop').hidden = pitch || (!this.active && !this.pending);
    el('measure-stop').textContent = live ? '멈추기' : !pitch && this.active ? '녹음 마치기' : '중단';
    el('measure-review').hidden = !this.draft;
    el('measure-reset').hidden = pitch && !done;
    el('measure-reset').textContent = pitch ? '다시하기' : '기준 다시 담기';
    el('measure-detail').hidden = pitch;
    el('measure-privacy').hidden = pitch;
    el('measure-detail-text').textContent = pitch
      ? ''
      : `${MEASUREMENT_VERSION} · 아·하 기준은 유효 신호 약 2.4초가 모이면 자동 종료하며 전체 대기는 최대 7초입니다. 무음·과입력·짧은 잡음을 거르는 간이 필터로, 말소리만 완벽히 구분하지는 못합니다. 16개 대역의 상대 에너지와 CPPS/HNR을 고정 비율로 비교합니다. F0·음량은 위치 계산에 직접 넣지 않지만 음정·거리 변화의 영향은 남습니다. 점은 이번 두 소리 사이의 상대적 유사도이며 B 정답·성종·좋고 나쁜 발성 판정이 아닙니다. 원본과 자동 선택 구간은 메모리에만 보관하며 별도 모델을 학습하지 않습니다.`;
    this.status(done ? (pitch ? `${this.low!.toFixed(1)} – ${this.high!.toFixed(1)} Hz · 확인한 음 기준` : this.active ? '마이크 켜짐 · 소리를 내보세요.' : '방금 녹음한 내 아·하와 비교합니다.')
      : this.active ? '마이크 켜짐 · 소리를 기다리고 있어요.' : '시작을 누르면 마이크가 켜집니다.');
    this.results();
  }
}
