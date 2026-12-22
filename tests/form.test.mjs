import assert from "node:assert/strict";
import { test } from "node:test";
import { climbBook, climbsOfRun, progressReport, slopes, strideFatigue } from "../src/form.ts";

/** One hour on flat ground at 3 m/s; the last third can be altered. */
const run = (late = {}) => {
  const n = 3600;
  const s = { time: [], distance: [], altitude: [], speed: [], hr: [], cadence: [], watts: [], stance: [], ratio: [], step: [] };
  let d = 0;
  for (let i = 0; i < n; i++) {
    const v = { speed: 3, hr: 140, cadence: 82, watts: 300, stance: 270, ratio: 8, step: 1080, ...(i >= 2400 ? late : {}) };
    d += v.speed;
    s.time.push(i);
    s.distance.push(d);
    s.altitude.push(100);
    for (const k of Object.keys(v)) s[k].push(v[k]);
  }
  return s;
};

test("a steady run shows no fatigue", () => {
  const f = strideFatigue(run());
  assert.equal(f.verdict, "stride holds to the end");
  assert.equal(f.terrain.flat.firstThird.cadence, 164);
});

test("longer contact at the same speed is fatigue, slower running alone is not", () => {
  assert.match(strideFatigue(run({ stance: 290, ratio: 8.6, hr: 150 })).verdict, /clear fatigue/);
  assert.equal(strideFatigue(run({ speed: 2.7, stance: 282, hr: 138 })).verdict, "stride holds to the end");
});

test("missing sensors, walking and short runs do not crash", () => {
  const s = run();
  for (const k of ["hr", "cadence", "watts", "stance", "ratio", "step"]) s[k] = [];
  assert.ok(strideFatigue(s).verdict);
  assert.match(strideFatigue(run({ cadence: 55, speed: 1.4 })).verdict, /not comparable/);
  assert.ok(strideFatigue({ time: [1], distance: [1], altitude: [1], speed: [3] }).error);
  assert.equal(slopes([], []).length, 0);
});

const climb = (date, secPerPoint, hr) => {
  const pts = [];
  for (let i = 0; i <= 200; i++) pts.push([(i * 10) / 111195, 0, 50 + Math.max(0, Math.min(80, i - 60))]);
  for (let i = 199; i >= 0; i--) pts.push([(i * 10) / 111195, 0.0003, 50 + Math.max(0, Math.min(80, i - 60))]);
  return climbsOfRun(date, date, pts, pts.map((_, i) => i * secPerPoint), pts.map(() => hr));
};

test("the same climb on two days is grouped, with best and efficiency", () => {
  const all = [...climb("2030-01-01", 6, 150), ...climb("2030-02-01", 5, 150)];
  const [c, ...rest] = climbBook(all);
  assert.equal(rest.length, 0);
  assert.deepEqual([c.ascents, c.days, c.best.date], [2, 2, "2030-02-01"]);
  assert.ok(c.efficiencyChangePct > 18 && c.efficiencyChangePct < 22, String(c.efficiencyChangePct));
  assert.equal(climbBook(climb("2030-01-01", 6, 150)).length, 0);
});

test("progress compares easy pace at the same heart rate", () => {
  const acts = (from, hr) =>
    Array.from({ length: 5 }, (_, i) => ({ type: "Run", start_date_local: new Date(Date.parse(from) + i * 2 * 86400000).toISOString(), moving_time: 3000, distance: 9000, average_speed: 3, gap: 3, average_heartrate: hr, icu_resting_hr: 45, icu_hr_zone_times: [2900, 100, 0, 0, 0] }));
  const p = progressReport([...acts("2030-01-05", 145), ...acts("2030-02-02", 135)], "2030-02-20");
  assert.equal(p.verdict, "faster at the same heart rate");
  assert.equal(p.now.easyRunsUsed, 5);
  assert.match(progressReport([], "2030-02-20").verdict, /not enough/);
});
