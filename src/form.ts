/**
 * What the watch records every second and averages hide: stride, power, and personal climbs.
 * Pure functions. Streams come from intervals.icu: cadence per leg, stance time in ms, step length and
 * vertical oscillation in mm, vertical ratio in %.
 */
import { findClimbs, type Pt } from "./courses.ts";

type Num = number | null | undefined;
export type Streams = {
  time: Num[];
  distance: Num[];
  altitude: Num[];
  speed: Num[];
  hr?: Num[];
  cadence?: Num[];
  watts?: Num[];
  stance?: Num[];
  ratio?: Num[];
  step?: Num[];
};

const r = (n: number | undefined, d = 1) => (n === undefined || !Number.isFinite(n) ? undefined : Math.round(n * 10 ** d) / 10 ** d);
const mean = (v: number[]) => (v.length ? v.reduce((a, b) => a + b, 0) / v.length : undefined);
const num = (x: Num): x is number => typeof x === "number" && Number.isFinite(x);
export const paceOf = (mps?: number) => {
  if (!mps || mps <= 0) return undefined;
  const s = Math.round(1000 / mps);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}/km`;
};

/** Slope in % around each sample, over about 40 m, so GPS and barometer noise stay out. */
export const slopes = (distance: Num[], altitude: Num[]): (number | undefined)[] => {
  const out: (number | undefined)[] = [];
  let a = 0;
  let b = 0;
  const d = (i: number) => distance[i] ?? 0;
  for (let i = 0; i < distance.length; i++) {
    while (a < i && d(i) - d(a) > 20) a++;
    if (b < i) b = i;
    while (b < distance.length - 1 && d(b) - d(i) < 20) b++;
    const run = d(b) - d(a);
    const [x, y] = [altitude[a], altitude[b]];
    out.push(run >= 15 && num(x) && num(y) ? ((y - x) / run) * 100 : undefined);
  }
  return out;
};

const TERRAIN = [
  { name: "flat", min: -2.5, max: 2.5 },
  { name: "uphill", min: 4, max: 12 },
  { name: "downhill", min: -15, max: -4 },
] as const;
const MIN_SAMPLES = 60;

/**
 * Compare the stride of the first and last third of a run on the same kind of terrain.
 * Same ground, same speed, longer contact and shorter steps = the legs are giving way.
 */
export const strideFatigue = (s: Streams) => {
  const slope = slopes(s.distance, s.altitude);
  const moving = s.time.map((_, i) => i).filter((i) => num(s.speed[i]) && (s.speed[i] as number) > 0.6);
  if (moving.length < 900) return { error: "Too short: 15 min of movement needed" };
  const cut1 = moving[Math.floor(moving.length / 3)];
  const cut2 = moving[Math.floor((moving.length * 2) / 3)];
  // Walking: no ground contact recorded, or a low cadence.
  const walks = (i: number) => (num(s.cadence?.[i]) ? (s.cadence![i] as number) < 70 : (s.speed[i] as number) < 1.6);
  const part = (idx: number[]) => {
    const run = idx.filter((i) => !walks(i));
    const avg = (v?: Num[], ok = (x: number) => x > 0) => mean(run.map((i) => v?.[i]).filter((x): x is number => num(x) && ok(x)));
    const speed = avg(s.speed);
    const hr = avg(s.hr, (x) => x > 60);
    const watts = avg(s.watts);
    return { n: run.length, walkPct: idx.length ? (1 - run.length / idx.length) * 100 : 0, speed, hr, watts, cadence: avg(s.cadence), stance: avg(s.stance, (x) => x > 120 && x < 600), ratio: avg(s.ratio, (x) => x > 2 && x < 25), step: avg(s.step, (x) => x > 200) };
  };
  const pct = (a?: number, b?: number) => (a && b ? r((b / a - 1) * 100) : undefined);
  const show = (p: ReturnType<typeof part>) => ({
    pace: paceOf(p.speed),
    hr: r(p.hr, 0),
    watts: r(p.watts, 0),
    cadence: r(p.cadence && p.cadence * 2, 0),
    contactMs: r(p.stance, 0),
    verticalRatio: r(p.ratio),
    stepCm: r(p.step && p.step / 10, 0),
    walkPct: r(p.walkPct, 0),
  });
  const terrain: Record<string, unknown> = {};
  const signs: string[] = [];
  let compared = 0;
  for (const t of TERRAIN) {
    const idx = moving.filter((i) => slope[i] !== undefined && slope[i]! >= t.min && slope[i]! <= t.max);
    const a = part(idx.filter((i) => i <= cut1));
    const b = part(idx.filter((i) => i >= cut2));
    if (a.n < MIN_SAMPLES || b.n < MIN_SAMPLES) {
      if (idx.length >= MIN_SAMPLES * 2) terrain[t.name] = { note: "Not enough running on this slope at both ends to compare", walkPct: [r(a.walkPct, 0), r(b.walkPct, 0)] };
      continue;
    }
    compared++;
    const change = { speed: pct(a.speed, b.speed), hr: pct(a.hr, b.hr), watts: pct(a.watts, b.watts), contact: pct(a.stance, b.stance), verticalRatio: pct(a.ratio, b.ratio), step: pct(a.step, b.step), cadence: pct(a.cadence, b.cadence) };
    // Contact time follows speed: about 0.45 % longer per 1 % slower on the owner's own runs (262 ms at 4:59/km,
    // 286 ms at 6:07/km on a Forerunner 265). Only what remains is read as fatigue.
    const extraContact = change.contact !== undefined && change.speed !== undefined ? change.contact + 0.45 * change.speed : undefined;
    if (extraContact !== undefined && extraContact >= 3) signs.push(`${t.name}: ground contact ${r(extraContact)}% longer than the speed explains`);
    if ((change.verticalRatio ?? 0) >= 4 && Math.abs(change.speed ?? 0) <= 6) signs.push(`${t.name}: bounce per metre up ${change.verticalRatio}%`);
    if ((change.hr ?? 0) >= 4 && (change.speed ?? 0) <= 1) signs.push(`${t.name}: heart rate up ${change.hr}% without going faster`);
    if (b.walkPct - a.walkPct >= 15) signs.push(`${t.name}: walking share up from ${r(a.walkPct, 0)} to ${r(b.walkPct, 0)}%`);
    terrain[t.name] = { firstThird: show(a), lastThird: show(b), changePct: change, contactBeyondSpeedPct: r(extraContact) };
  }
  return {
    verdict: !compared ? "not comparable: the first and last thirds share no terrain" : signs.length === 0 ? "stride holds to the end" : signs.length <= 2 ? "slight fatigue at the end" : "clear fatigue at the end",
    signs: signs.length ? signs : undefined,
    terrain,
  };
};

export type ClimbRun = { act: string; date: string; a: [number, number]; b: [number, number]; m: number; gain: number; sec: number; hr?: number; watts?: number };

/** Every real climb of one run, with its time. */
export const climbsOfRun = (act: string, date: string, pts: Pt[], time: number[], hr?: Num[], watts?: Num[]): ClimbRun[] =>
  findClimbs(pts, { minGain: 25, minGrade: 4, maxM: 3000 })
    .map((c) => {
      const inside = (v?: Num[]) => mean((v ?? []).slice(c.from, c.to + 1).filter((x): x is number => num(x) && x > 0));
      const at = (i: number): [number, number] => [r(pts[i][0], 5)!, r(pts[i][1], 5)!];
      return { act, date, a: at(c.from), b: at(c.to), m: Math.round(c.m), gain: Math.round(c.gain), sec: Math.round(time[c.to] - time[c.from]), hr: r(inside(hr), 0), watts: r(inside(watts), 0) };
    })
    .filter((c) => c.sec > 60);

const metres = (p: [number, number], q: [number, number]) =>
  111195 * Math.hypot(p[0] - q[0], (p[1] - q[1]) * Math.cos((p[0] * Math.PI) / 180));
const vam = (c: ClimbRun) => Math.round((c.gain / c.sec) * 3600);

/** Group the same climb across runs, best and latest ascents side by side. */
export const climbBook = (all: ClimbRun[], minTimes = 2) => {
  const groups: ClimbRun[][] = [];
  for (const c of [...all].sort((x, y) => x.date.localeCompare(y.date))) {
    const g = groups.find((k) => metres(k[0].a, c.a) < 120 && metres(k[0].b, c.b) < 120 && Math.abs(k[0].m - c.m) < 0.25 * Math.max(k[0].m, c.m));
    if (g) g.push(c);
    else groups.push([c]);
  }
  const show = (c: ClimbRun) => ({ date: c.date, time: `${Math.floor(c.sec / 60)}:${String(c.sec % 60).padStart(2, "0")}`, climbMperH: vam(c), hr: c.hr, watts: c.watts });
  return groups
    .filter((g) => g.length >= minTimes)
    .map((g) => {
      const best = g.reduce((x, y) => (vam(y) > vam(x) ? y : x));
      const last = g[g.length - 1];
      const first = g[0];
      // Metres climbed per hour for each heartbeat: rises when fitness improves, whatever the effort chosen.
      const eff = (c: ClimbRun) => (c.hr ? vam(c) / c.hr : undefined);
      const [e0, e1] = [eff(first), eff(last)];
      return {
        start: first.a,
        lengthM: Math.round(mean(g.map((c) => c.m))!),
        gain: Math.round(mean(g.map((c) => c.gain))!),
        grade: r((mean(g.map((c) => c.gain))! / mean(g.map((c) => c.m))!) * 100),
        ascents: g.length,
        days: new Set(g.map((c) => c.date)).size,
        best: show(best),
        first: show(first),
        last: show(last),
        efficiencyChangePct: first.date !== last.date && e0 && e1 ? r((e1 / e0 - 1) * 100) : undefined,
      };
    })
    .sort((x, y) => y.days - x.days || y.ascents - x.ascents);
};

type Json = Record<string, any>;
const median = (v: number[]) => (v.length ? [...v].sort((a, b) => a - b)[Math.floor(v.length / 2)] : undefined);
const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

/**
 * Is the training working? Compares the last `block` days with the block before, from run summaries:
 * easy pace at a fixed heart rate, stride at easy pace, heart rate recovery, volume, D+ and intensity split.
 */
export const progressReport = (acts: Json[], today: string, block = 28, refHr = 140) => {
  const runs = acts.filter((a) => String(a.type).includes("Run") && a.type !== "VirtualRun" && (a.moving_time ?? 0) > 300);
  const isEasy = (a: Json) => {
    const z = a.icu_hr_zone_times as number[] | null;
    const total = (z ?? []).reduce((x, y) => x + (y ?? 0), 0);
    return !a.trainer && a.moving_time >= 1500 && num(a.average_heartrate) && total > 0 && ((z![0] ?? 0) + (z![1] ?? 0)) / total >= 0.85;
  };
  const summary = (from: string, to: string) => {
    const rows = runs.filter((a) => String(a.start_date_local).slice(0, 10) > from && String(a.start_date_local).slice(0, 10) <= to);
    const easy = rows.filter(isEasy);
    // Speed per beat above resting, brought back to one reference heart rate.
    const atRef = median(easy.map((a) => ((a.gap ?? a.average_speed) / (a.average_heartrate - (a.icu_resting_hr ?? 45))) * (refHr - (a.icu_resting_hr ?? 45))).filter((x) => Number.isFinite(x) && x > 0));
    const zones = rows.reduce<number[]>((s, a) => ((a.icu_hr_zone_times ?? []) as number[]).map((x, i) => (s[i] ?? 0) + (x ?? 0)).concat(s.slice((a.icu_hr_zone_times ?? []).length)), []);
    const all = zones.reduce((x, y) => x + y, 0);
    const share = (a: number, b?: number) => (all ? r((zones.slice(a, b).reduce((x, y) => x + y, 0) / all) * 100, 0) : undefined);
    const med = (f: (a: Json) => unknown, src = easy) => median(src.map(f).filter((x): x is number => typeof x === "number" && x > 0));
    return {
      runs: rows.length,
      easyRuns: easy.length,
      atRef,
      contact: med((a) => a.average_stance_time),
      ratio: med((a) => a.average_vertical_ratio),
      hrDrop: med((a) => a.icu_hrr?.hrr, rows),
      kmPerWeek: r((rows.reduce((x, a) => x + (a.distance ?? 0), 0) / 1000 / block) * 7),
      dplusPerWeek: r((rows.reduce((x, a) => x + (a.total_elevation_gain ?? 0), 0) / block) * 7, 0),
      longestKm: r(Math.max(0, ...rows.map((a) => (a.distance ?? 0) / 1000))),
      split: { easy: share(0, 2), steady: share(2, 4), hard: share(4) },
    };
  };
  const now = summary(addDays(today, -block), today);
  const before = summary(addDays(today, -2 * block), addDays(today, -block));
  const show = (s: ReturnType<typeof summary>) => ({
    runs: s.runs,
    kmPerWeek: s.kmPerWeek,
    dplusPerWeek: s.dplusPerWeek,
    longestKm: s.longestKm,
    [`easyPaceAt${refHr}bpm`]: paceOf(s.atRef),
    easyRunsUsed: s.easyRuns,
    groundContactMs: r(s.contact, 0),
    verticalRatio: r(s.ratio, 2),
    heartRateDrop1min: r(s.hrDrop, 0),
    timeInZonesPct: s.split,
  });
  const gain = now.atRef && before.atRef ? r((now.atRef / before.atRef - 1) * 100) : undefined;
  const enough = now.easyRuns >= 4 && before.easyRuns >= 4;
  return {
    period: `last ${block} days vs the ${block} before`,
    now: show(now),
    before: show(before),
    easySpeedChangePct: gain,
    verdict: !enough || gain === undefined ? "not enough easy runs in both periods to judge" : gain >= 3 ? "faster at the same heart rate" : gain <= -3 ? "slower at the same heart rate: check fatigue, heat, sleep and weight before the plan" : "stable at the same heart rate (changes under 3% are within day-to-day noise)",
  };
};
