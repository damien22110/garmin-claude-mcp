import assert from "node:assert/strict";
import { test } from "node:test";
import { lengthKm } from "../src/courses.ts";
import { decode, joinLegs, legPoints } from "../src/plan.ts";

test("decodes a six-decimal polyline", () => {
  assert.deepEqual(decode("_izlhA~rlgdF_{geC~ywl@_kwzCn`{nI"), [[38.5, -120.2], [40.7, -120.95], [43.252, -126.453]]);
});

test("legs are dense and carry their elevation", () => {
  const p = legPoints("_izlhA~rlgdF_{geC~ywl@", [100, 200]);
  assert.ok(p.length > 1000);
  assert.deepEqual([p[0][2], Math.round(p[p.length - 1][2])], [100, 200]);
});

test("a short dead end around a waypoint is dropped, a long one is kept", () => {
  const s = 10 / 111195;
  const line = (from, to, lon = 0) => Array.from({ length: Math.abs(to - from) + 1 }, (_, i) => [(from + Math.sign(to - from) * i) * s, lon, 0]);
  const branch = [...line(10, 5), ...Array.from({ length: 30 }, (_, i) => [5 * s, (i + 1) * s, 0])];
  assert.ok(Math.abs(lengthKm(joinLegs([line(0, 10), branch])) * 1000 - 350) < 15);
  const far = [...line(60, 5), ...Array.from({ length: 30 }, (_, i) => [5 * s, (i + 1) * s, 0])];
  assert.ok(lengthKm(joinLegs([line(0, 60), far])) * 1000 > 1000);
});
