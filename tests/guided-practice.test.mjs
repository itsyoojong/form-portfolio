import test from 'node:test';
import assert from 'node:assert/strict';
import { GUIDE_STEPS, GuidedPractice } from '../dist/guided-practice.js';

function feed(guide, milliseconds, voiced = true) {
  for (let remaining = milliseconds; remaining > 0; remaining -= 20) guide.update(voiced, Math.min(20, remaining));
  return guide.state;
}
function explore(guide) { guide.start('mic'); feed(guide, 1200); guide.next(); }
function hold(guide) { explore(guide); feed(guide, 3000); guide.next(); }

test('welcome and completed constructors stay inactive until an explicit start', () => {
  const guide = new GuidedPractice();
  assert.deepEqual(guide.state, { phase: 'welcome', source: 'mic', stepIndex: -1, progress: 0, ready: false });
  assert.equal(guide.active, false);
  assert.deepEqual(guide.update(true, 80), guide.state);
  assert.equal(new GuidedPractice(true).state.phase, 'free');
  assert.deepEqual(GUIDE_STEPS.map(step => [step.phase, step.durationMs]), [['listen', 1200], ['explore', 3000], ['hold', 2000]]);
  assert.deepEqual(guide.start('demo'), { phase: 'listen', source: 'demo', stepIndex: 0, progress: 0, ready: false });
  assert.equal(guide.active, true);
});

test('silence never supplies evidence in any step', () => {
  const guide = new GuidedPractice();
  guide.start('mic');
  for (const duration of [1200, 3000, 2000]) {
    assert.equal(feed(guide, 10000, false).progress, 0);
    assert.equal(guide.state.ready, false);
    feed(guide, duration); guide.next();
  }
  assert.equal(guide.state.phase, 'complete');
});

test('elapsed time is bounded per frame and nonfinite or nonpositive time cannot change evidence', () => {
  const guide = new GuidedPractice(); guide.start('mic');
  assert.equal(guide.update(true, 5000).progress, 80 / 1200);
  const before = guide.state;
  for (const dt of [NaN, Infinity, -Infinity, -1, 0]) {
    assert.deepEqual(guide.update(true, dt), before);
    assert.deepEqual(guide.update(false, dt), before);
  }
  assert.equal(guide.update(true, 40).progress, 120 / 1200);
});

test('listen requires continuous voice and an unfinished pause starts it over', () => {
  const guide = new GuidedPractice(); guide.start('mic');
  assert.equal(feed(guide, 1000).ready, false);
  assert.equal(guide.update(false, 20).progress, 0);
  feed(guide, 1199); assert.equal(guide.state.ready, false);
  assert.equal(guide.pause().progress, 0);
  assert.equal(feed(guide, 1200).ready, true);
});

test('explore accumulates voiced time across silence and explicit pauses', () => {
  const guide = new GuidedPractice(); explore(guide);
  assert.equal(feed(guide, 1000).progress, 1 / 3);
  assert.equal(feed(guide, 5000, false).progress, 1 / 3);
  assert.equal(guide.pause().progress, 1 / 3);
  feed(guide, 1999); assert.equal(guide.state.ready, false);
  assert.equal(guide.update(true, 1).ready, true);
  assert.equal(guide.state.phase, 'explore');
});

test('hold restarts after interrupted voice and uses its own two-second threshold', () => {
  const guide = new GuidedPractice(); hold(guide);
  feed(guide, 1900); assert.equal(guide.state.ready, false);
  assert.equal(guide.update(false, 20).progress, 0);
  feed(guide, 1999); assert.equal(guide.state.ready, false);
  assert.equal(guide.update(true, 1).ready, true);
  assert.equal(guide.state.phase, 'hold');
});

test('each ready step stays ready across silence and explicit pause until Next', () => {
  const guide = new GuidedPractice(); guide.start('mic');
  for (const [index, duration] of [1200, 3000, 2000].entries()) {
    feed(guide, duration);
    const ready = guide.state;
    assert.equal(ready.stepIndex, index); assert.equal(ready.ready, true);
    assert.deepEqual(feed(guide, 2000, false), ready);
    assert.deepEqual(guide.pause(), ready);
    assert.deepEqual(guide.update(true, 80), ready);
    guide.next();
  }
  assert.equal(guide.state.phase, 'complete');
});

test('Next is gated, advances only manually, and Finish only leaves complete', () => {
  const guide = new GuidedPractice();
  assert.equal(guide.next().phase, 'welcome'); assert.equal(guide.finish().phase, 'welcome');
  guide.start('mic');
  for (const [index, duration] of [1200, 3000, 2000].entries()) {
    const phase = GUIDE_STEPS[index].phase;
    feed(guide, duration - 1);
    assert.equal(guide.next().phase, phase); assert.equal(guide.finish().phase, phase);
    guide.update(true, 1);
    assert.equal(guide.state.phase, phase);
    const advanced = guide.next();
    assert.equal(advanced.phase, GUIDE_STEPS[index + 1]?.phase ?? 'complete');
    assert.equal(advanced.progress, 0); assert.equal(advanced.ready, false);
  }
  assert.equal(guide.active, false); assert.equal(guide.next().phase, 'complete');
  assert.equal(guide.finish().phase, 'free'); assert.equal(guide.active, false);
});

test('changing sources clears both incomplete and ready evidence without moving the step', () => {
  const guide = new GuidedPractice(); explore(guide);
  feed(guide, 1000);
  const current = guide.state; assert.deepEqual(guide.setSource('mic'), current);
  assert.deepEqual(guide.setSource('demo'), { phase: 'explore', source: 'demo', stepIndex: 1, progress: 0, ready: false });
  feed(guide, 3000); assert.equal(guide.state.ready, true);
  assert.equal(guide.setSource('mic').ready, false);
  assert.equal(guide.state.progress, 0); assert.equal(guide.next().phase, 'explore');
});

test('skip and restart work from any point and snapshots cannot mutate the guide', () => {
  const guide = new GuidedPractice();
  assert.equal(guide.skip().phase, 'free'); assert.equal(guide.active, false);
  guide.start('demo'); feed(guide, 1200); guide.next(); feed(guide, 1000);
  const snapshot = guide.state; snapshot.phase = 'complete'; snapshot.progress = 1; snapshot.ready = true;
  assert.equal(guide.state.phase, 'explore'); assert.equal(guide.state.progress, 1 / 3);
  assert.equal(guide.skip().stepIndex, -1); assert.equal(guide.state.progress, 0);
  assert.equal(guide.start('mic').phase, 'listen'); assert.equal(guide.state.progress, 0);
  feed(guide, 1200); assert.equal(guide.start('demo').ready, false);
});
