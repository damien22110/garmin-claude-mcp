/**
 * Running tolerance: an open approximation of Garmin's "Running Tolerance" (Forerunner 970).
 *
 * Impact load is expressed in "impact km": 1 impact km = 1 km of easy running on flat ground.
 * Each second of a run is weighted by speed (vs the athlete's easy speed), slope (descents weigh most),
 * walking (half weight), and per-run running dynamics (vertical oscillation, ground contact time)
 * and body weight relative to the athlete's own typical values.
 *
 * Acute load decays over ~7 days; tolerance is set each Monday from the ~6-week chronic load.
 * Garmin's real model is not public: coefficients come from what Garmin publishes
 * (walking = 0.5x, fast downhill up to ~3x easy flat) and from acute:chronic workload research.
 */

export const COEF = {
  easyOfThreshold: 0.8, // easy speed = 80% of threshold speed
  speedExp: 1.3,
  speedMin: 0.7,
  speedMax: 2,
  downhillPerGrade: 6, // -10% grade => 1.6x
  downhillCap: 2.5,
  uphillPerGrade: 1.5, // +10% grade => 1.15x
  uphillCap: 1.6,
  walkSpm: 140, // steps/min below this = walking
  walkFactor: 0.5,
  totalCap: 3.5,
  gradeWindowM: 20,
  dynMin: 0.9,
  dynMax: 1.1,
  tauAcuteDays: 7,
  tauChronicDays: 42,
  toleranceOfChronic: 1.3, // acute:chronic ratio above ~1.3 is the classic injury-risk zone
  toleranceFloorKm: 10,
};

export type Num = number | null | undefined;
export type Streams = {
  time: Num[];
  distance?: Num[];
  velocity_smooth?: Num[];
  altitude?: Num[];
  cadence?: Num[]; // intervals.icu: per leg (strides/min) for runs
};

export type RunRefs = {
  vEasy: number; // m/s
  voRef?: number; // athlete's median vertical oscillation (mm)
  gctRef?: number; // athlete's median ground contact time (ms)
  weightRef?: number; // athlete's median weight (kg)
};

export type RunSummary = {
  distance: number; // m
  movingTime: number; // s
  gain?: number;
  loss?: number;
  vo?: number;
  gct?: number;
  weight?: number;
};

export type Impact = {
  impactKm: number;
  km: number;
  factor: number;
  walkPct?: number;
  steepDownhillKm?: number;
  method: "streams" | "summary";
};

const clamp = (x: number, a: number, b: number) => Math.min(b, Math.max(a, x));
const isNum = (x: Num): x is number => typeof x === "number" && Number.isFinite(x);

export const speedFactor = (v: number, vEasy: number) =>
  clamp(Math.pow(Math.max(v, 0.1) / vEasy, COEF.speedExp), COEF.speedMin, COEF.speedMax);

export const slopeFactor = (g: number) =>
  g < 0
    ? Math.min(1 + COEF.downhillPerGrade * -g, COEF.downhillCap)
    : Math.min(1 + COEF.uphillPerGrade * g, COEF.uphillCap);

/** Per-run modifier from running dynamics and body weight, relative to the athlete's own typical values. */
export function personalFactor(r: RunSummary, refs: RunRefs) {
  let dyn = 1;
  if (r.vo && refs.voRef) dyn *= Math.sqrt(r.vo / refs.voRef); // bouncier = more vertical impact
  if (r.gct && refs.gctRef) dyn *= Math.pow(refs.gctRef / r.gct, 0.3); // shorter contact = higher peak force
  dyn = clamp(dyn, COEF.dynMin, COEF.dynMax);
  const w = r.weight && refs.weightRef ? clamp(r.weight / refs.weightRef, 0.9, 1.1) : 1;
  return dyn * w;
}

/** Second-by-second impact from streams. Returns null if the streams are unusable. */
export function impactFromStreams(s: Streams, r: RunSummary, refs: RunRefs): Impact | null {
  const t = s.time ?? [];
  const n = t.length;
  if (n < 30) return null;
  const vel = s.velocity_smooth ?? [];
  const alt = s.altitude ?? [];
  const cad = s.cadence ?? [];

  // Cumulative distance: use the stream, else integrate speed.
  const dist: number[] = new Array(n);
  let acc = 0;
  for (let i = 0; i < n; i++) {
    const d = s.distance?.[i];
    if (isNum(d)) acc = d;
    else if (i > 0) {
      const dt = (t[i] ?? 0) - (t[i - 1] ?? 0);
      const v = vel[i];
      if (isNum(v) && dt > 0 && dt < 30) acc += v * dt;
    }
    dist[i] = acc;
  }
  if (dist[n - 1] < 200) return null;

  let impact = 0;
  let km = 0;
  let walkKm = 0;
  let steepDownKm = 0;
  let j = 0;
  for (let i = 1; i < n; i++) {
    const dt = (t[i] ?? 0) - (t[i - 1] ?? 0);
    if (!(dt > 0) || dt > 30) continue; // pauses / gaps
    const ds = dist[i] - dist[i - 1];
    if (!(ds > 0) || ds / dt > 7) continue; // stopped or GPS spike
    const v = isNum(vel[i]) && vel[i]! > 0 ? vel[i]! : ds / dt;

    // Grade over the last ~20 m.
    while (j < i - 1 && dist[i] - dist[j + 1] >= COEF.gradeWindowM) j++;
    let g = 0;
    const span = dist[i] - dist[j];
    if (span >= COEF.gradeWindowM / 2 && isNum(alt[i]) && isNum(alt[j])) g = clamp((alt[i]! - alt[j]!) / span, -0.4, 0.4);

    const spm = isNum(cad[i]) ? cad[i]! * 2 : undefined;
    const walking = spm !== undefined && spm > 0 && spm < COEF.walkSpm;
    const f = walking ? COEF.walkFactor * slopeFactor(g) : speedFactor(v, refs.vEasy) * slopeFactor(g);

    const dkm = ds / 1000;
    km += dkm;
    impact += dkm * Math.min(f, COEF.totalCap);
    if (walking) walkKm += dkm;
    if (g <= -0.08) steepDownKm += dkm;
  }
  if (km < 0.2) return null;
  const p = personalFactor(r, refs);
  return {
    impactKm: impact * p,
    km,
    factor: (impact * p) / km,
    walkPct: Math.round((walkKm / km) * 100),
    steepDownhillKm: Math.round(steepDownKm * 10) / 10,
    method: "streams",
  };
}

/**
 * Fallback from activity totals. With the linear slope model, the summed extra load over a run is
 * exactly downhillPerGrade * D- + uphillPerGrade * D+ (in metres), so totals give the same slope effect
 * minus the caps; walking cannot be detected.
 */
export function impactFromSummary(r: RunSummary, refs: RunRefs): Impact | null {
  if (!(r.distance > 0) || !(r.movingTime > 0)) return null;
  const v = r.distance / r.movingTime;
  const slope = 1 + (COEF.downhillPerGrade * (r.loss ?? 0) + COEF.uphillPerGrade * (r.gain ?? 0)) / r.distance;
  const f = Math.min(speedFactor(v, refs.vEasy) * slope, COEF.totalCap) * personalFactor(r, refs);
  const km = r.distance / 1000;
  return { impactKm: km * f, km, factor: f, method: "summary" };
}

export const median = (xs: number[]) => {
  const s = xs.filter((x) => Number.isFinite(x) && x > 0).sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)] : undefined;
};

export type DayRow = { date: string; impactKm: number; km: number; acute: number; chronic: number; tolerance: number };

const DAY = 86400000;
const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);

/**
 * Daily acute load, chronic load and tolerance, all in weekly impact km.
 * - acute: exponentially weighted sum (tau 7 d), scaled so steady running reads as the weekly total.
 * - chronic: exponentially weighted weekly average (tau 42 d).
 * - tolerance: chronic x 1.3, refreshed each Monday (like Garmin, "adjusted at the start of each training week").
 * The first `seedDays` are used to seed the loads and should not be reported.
 */
export function loadSeries(daily: Map<string, { impactKm: number; km: number }>, from: string, to: string, seedDays = 28) {
  const kA = Math.exp(-1 / COEF.tauAcuteDays);
  const kC = Math.exp(-1 / COEF.tauChronicDays);
  let seed = 0;
  for (let i = 0; i < seedDays; i++) seed += daily.get(addDays(from, i))?.impactKm ?? 0;
  const seedDaily = seed / seedDays;
  let A = seedDaily / (1 - kA); // steady state
  let C = seedDaily;
  let tolerance = Math.max(7 * C * COEF.toleranceOfChronic, COEF.toleranceFloorKm);
  const rows: DayRow[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) {
    const day = daily.get(d) ?? { impactKm: 0, km: 0 };
    if (new Date(`${d}T00:00:00Z`).getUTCDay() === 1) {
      tolerance = Math.max(7 * C * COEF.toleranceOfChronic, COEF.toleranceFloorKm);
    }
    A = A * kA + day.impactKm;
    C = C * kC + day.impactKm * (1 - kC);
    rows.push({ date: d, impactKm: day.impactKm, km: day.km, acute: A * (1 - kA) * 7, chronic: 7 * C, tolerance });
  }
  return rows;
}

export function status(ratio: number) {
  if (ratio > 1.1) return "well above tolerance: high injury risk, back off";
  if (ratio > 1) return "above tolerance: elevated risk, ease off";
  if (ratio > 0.85) return "near tolerance: productive but hold volume";
  if (ratio > 0.6) return "within tolerance: room to build";
  return "low load: detraining zone";
}
