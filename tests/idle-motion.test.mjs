import test from "node:test";
import assert from "node:assert/strict";
import { idleMotion } from "../dist/core.js";

const neutral = { x: 0, y: 0, scaleX: 1, scaleY: 1 };
test("idle patterns have calm intervals and land back on four neutral dots", () => {
  for (const at of [0, 1300, 3600, 6000, 8700, 11000, 15100, 18500, 19200]) {
    const frame = idleMotion(at);
    assert.equal(frame.pattern, "rest");
    assert.ok(frame.poses.every(pose => JSON.stringify(pose) === JSON.stringify(neutral)));
  }
  assert.equal(idleMotion(2100).pattern, "stretch");
  assert.equal(idleMotion(7000).pattern, "hop");
  assert.equal(idleMotion(12800).pattern, "nudge");
});
test("stretch and low hop travel in sequence, reversing direction next cycle", () => {
  const stretch = idleMotion(1700);
  assert.notDeepEqual(stretch.poses[0], neutral);
  assert.deepEqual(stretch.poses[3], neutral);
  const hop = idleMotion(6999);
  assert.ok(hop.poses[0].y < -7);
  assert.deepEqual(hop.poses[3], neutral);
  assert.deepEqual(idleMotion(6999 + 19200).poses, [...hop.poses].reverse());
});
test("body nudge approaches the neighbor, then transfers a small response", () => {
  const hit = idleMotion(12400 + 850 * .47).poses;
  assert.ok(hit[0].x > 1 && hit[1].x > 0);
  assert.deepEqual(hit[2], neutral); assert.deepEqual(hit[3], neutral);
  const mirrored = idleMotion(19200 + 12400 + 850 * .47).poses;
  assert.ok(mirrored[3].x < -1 && mirrored[2].x < 0);
});
test("two full cycles remain bounded and reduced motion is entirely still", () => {
  for (let at = 0; at <= 38400; at += 16) {
    for (const pose of idleMotion(at).poses) {
      assert.ok(Math.abs(pose.x) <= 1.08);
      assert.ok(pose.y >= -8 && pose.y <= 2);
      assert.ok(pose.scaleX >= .92 && pose.scaleX <= 1.11);
      assert.ok(pose.scaleY >= .89 && pose.scaleY <= 1.18);
    }
    assert.deepEqual(idleMotion(at, true), { pattern: "rest", poses: [neutral, neutral, neutral, neutral] });
  }
});
