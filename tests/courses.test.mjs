import assert from "node:assert/strict";
import { test } from "node:test";
import { buildCourse, elevationGain, findClimbs, lengthKm, parseCourse, repeatClimb, thin, toGpx } from "../src/courses.ts";
import { courseKey, courseOf, syncCourses } from "../src/ridewithgps.ts";
import { fillWellness } from "../src/garmin.ts";

/** Invented loop in the middle of the ocean: 1 km flat, 600 m at 10 %, 1 km down, back to the start. */
export const loop = (() => {
  const p = [];
  const step = 10 / 111195;
  let ele = 50;
  let lat = 0;
  for (let i = 0; i < 100; i++) p.push([(lat += step), 0, ele]);
  for (let i = 0; i < 60; i++) p.push([(lat += step), 0, (ele += 1)]);
  for (let i = 0; i < 100; i++) p.push([(lat -= step), 0.0005, (ele -= 0.6)]);
  for (let i = 0; i < 60; i++) p.push([(lat -= step), 0.0005, ele]);
  return p;
})();

test("GPX round trip keeps the line and has no timestamps", () => {
  const gpx = toGpx("A & B <1>", loop);
  assert.ok(gpx.includes("A &amp; B &lt;1&gt;") && !gpx.includes("<time>"));
  const back = parseCourse(gpx);
  assert.equal(back.length, loop.length);
  assert.ok(Math.abs(lengthKm(back) - lengthKm(loop)) < 0.01);
});

test("plain lines are read too, and rubbish is refused", () => {
  assert.equal(parseCourse("48.1,2.1,50\n48.2,2.2,60\n").length, 2);
  assert.throws(() => parseCourse("hello world, this is not a track"));
  assert.throws(() => parseCourse("999,2,3\n998,2,3"));
});

test("finds the climb and its grade", () => {
  const [c] = findClimbs(loop);
  assert.ok(c.gain > 50 && c.gain <= 60, `gain ${c.gain}`);
  assert.ok(c.grade > 9 && c.grade < 11, `grade ${c.grade}`);
});

test("repeats reach the D+ target and stay a continuous loop", () => {
  const b = buildCourse(loop, { targetDplus: 600 });
  assert.ok(Math.abs(b.dplus - 600) < 40, `dplus ${b.dplus}`);
  assert.ok(b.loop);
  const jump = Math.max(...b.points.slice(1).map((q, i) => lengthKm([b.points[i], q]) * 1000));
  assert.ok(jump < 70, `jump ${jump}`);
});

test("maxKm wins over the D+ target", () => {
  const b = buildCourse(loop, { targetDplus: 2000, maxKm: 8 });
  assert.ok(b.km <= 8.05 && b.dplus < 2000);
});

test("zero repeats leaves the loop alone, flat ground is refused", () => {
  assert.equal(buildCourse(loop, {}).reps, 0);
  assert.throws(() => buildCourse(loop.map(([a, b]) => [a, b, 10]), { targetDplus: 500 }));
  assert.ok(elevationGain(repeatClimb(loop, findClimbs(loop)[0], 3)) > 200);
  assert.ok(thin(loop, 25).length < loop.length / 2);
});

test("course name in a session title", () => {
  assert.equal(courseOf("SL 4h · 1130 D+ · max 33 km · 🗺️ 0901 Bures +10"), "0901 Bures +10");
  assert.equal(courseOf("🗺️ Nanterre 5 · easy"), "Nanterre 5");
  assert.equal(courseOf("Seuil 3x10"), undefined);
  assert.equal(courseKey("0901_Bures_p10.gpx"), courseKey("0901 Bures +10"));
  assert.equal(courseKey("Mont-Valérien"), courseKey("Mont-Valerien"));
  assert.notEqual(courseKey("0901 Bures +10"), courseKey("0901 Bures +1"));
});

test("sync pins what is needed, soonest on top, and leaves the owner's own pins", async () => {
  const calls = [];
  const lib = ["Alpha", "Beta", "Old", "Mine"].map((name, i) => ({ id: i + 1, name }));
  const rw = {
    routes: async () => lib,
    pinned: async () => [lib[2], lib[3]],
    pin: async (ids) => calls.push(["pin", ...ids]),
    unpin: async (id) => calls.push(["unpin", id]),
  };
  let state = { uploaded: { 1: "Alpha", 2: "Beta", 3: "Old" } };
  const store = { get: async () => state, put: async (s) => void (state = s) };
  const events = [
    { date: "2030-01-03", name: "Long · 🗺️ Beta" },
    { date: "2030-01-01", name: "Easy · 🗺️ Alpha" },
    { date: "2030-01-05", name: "Hills · 🗺️ Gamma" },
    { date: "2030-01-06", name: "Track" },
  ];
  const dry = await syncCourses(rw, events, store, { dryRun: true });
  assert.equal(calls.length, 0);
  assert.equal(dry.missing[0].course, "Gamma");
  const r = await syncCourses(rw, events, store);
  assert.deepEqual(calls, [["pin", 2, 1], ["unpin", 3]]);
  assert.deepEqual(r.unpinned, ["Old"]);
  assert.equal(state.last.pinned, 2);
});

test("Garmin fills holes but never overwrites", () => {
  const rows = fillWellness(
    [{ id: "2030-01-01", hrv: 60, ctl: 50 }, { id: "2030-01-02", hrv: null, ctl: 51 }],
    [{ date: "2030-01-01", hrv: 99, sleepSecs: 100 }, { date: "2030-01-02", hrv: 55 }, { date: "2030-01-03", hrv: 58 }],
  );
  assert.equal(rows[0].hrv, 60);
  assert.equal(rows[0].sleepSecs, 100);
  assert.deepEqual([rows[1].hrv, rows[1].ctl, rows[1].filledFrom], [55, 51, "garmin"]);
  assert.equal(rows.length, 3);
});
