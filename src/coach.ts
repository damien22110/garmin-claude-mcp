/**
 * Coaching algorithms on intervals.icu data. Pure functions, no I/O.
 *
 * - readiness: HRV-guided training (Plews / Kiviniemi): 7-day rolling ln(rMSSD) vs a personal
 *   baseline with a smallest-worthwhile-change band (0.5 SD), plus resting HR and sleep.
 * - nextWeek: closed-loop weekly load target. Solves the CTL ramp (Banister / PMC, tau 42/7 d) for the
 *   daily load that reaches the ramp, capped by an acute spike limit, a form (TSB) floor, readiness,
 *   recovery-week cycling (3:1), race taper, and running tolerance. Foster monotony/strain on the
 *   proposed week.
 * - predictRace: trail race time from the athlete's own long runs, in ITRA effort-km
 *   (km + D+/100), Riegel scaling with a trail exponent.
 */

const DAY = 86400000;
const kC = Math.exp(-1 / 42);
const kA = Math.exp(-1 / 7);

const mean = (xs: number[]) => xs.reduce((s, x) => s + x, 0) / (xs.length || 1);
const sd = (xs: number[]) => {
  if (xs.length < 2) return 0;
  const m = mean(xs);
  return Math.sqrt(xs.reduce((s, x) => s + (x - m) ** 2, 0) / (xs.length - 1));
};
const r1 = (x: number, d = 1) => Math.round(x * 10 ** d) / 10 ** d;
const num = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x) && x > 0;
const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
const daysBetween = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / DAY);

// ---------------- Readiness ----------------

export type WellnessRow = { date: string; hrv?: number; restingHR?: number; sleepSecs?: number; sleepScore?: number };

export type Readiness = {
  status: "green" | "amber" | "red";
  advice: string;
  score: number;
  flags: string[];
  hrv?: { today?: number; rolling7?: number; baseline?: number; normalRange?: [number, number]; cv7Pct?: number; trend: string };
  restingHR?: { today?: number; avg7?: number; baseline?: number };
  sleep?: { lastNightH?: number; lastNightScore?: number; avg3H?: number };
};

export function readiness(rows: WellnessRow[]): Readiness {
  const sorted = [...rows].sort((a, b) => a.date.localeCompare(b.date));
  const last = sorted[sorted.length - 1];
  const lastDate = last?.date ?? "";
  const recent = (n: number) => sorted.filter((r) => daysBetween(r.date, lastDate) < n);
  const base = sorted.filter((r) => daysBetween(r.date, lastDate) >= 7);
  const flags: string[] = [];
  let score = 0;
  const out: Readiness = { status: "green", advice: "", score: 0, flags };

  // HRV (ln rMSSD). Rolling 7-day mean is the decision variable; single days are noisy.
  const lnBase = base.map((r) => r.hrv).filter(num).map(Math.log);
  const ln7 = recent(7).map((r) => r.hrv).filter(num).map(Math.log);
  if (lnBase.length >= 14 && ln7.length >= 4) {
    const m = mean(lnBase);
    const s = sd(lnBase);
    const swc = 0.5 * s;
    const roll = mean(ln7);
    const cv7 = (sd(ln7) / mean(ln7)) * 100;
    const cvBase = (s / m) * 100;
    let trend = "within normal range";
    if (roll < m - swc) {
      trend = "below normal range";
      score += 2;
      flags.push("HRV 7-day average below your normal range");
    } else if (roll > m + swc) trend = "above normal range";
    if (cv7 > cvBase * 1.5 && cv7 > 3) {
      score += 1;
      flags.push("HRV unstable this week (high day-to-day variation)");
    }
    const lnToday = num(last?.hrv) ? Math.log(last!.hrv!) : undefined;
    if (lnToday !== undefined && lnToday < m - s) {
      score += 1;
      flags.push("HRV this morning well below baseline");
    }
    out.hrv = {
      today: last?.hrv,
      rolling7: r1(Math.exp(roll), 0),
      baseline: r1(Math.exp(m), 0),
      normalRange: [r1(Math.exp(m - swc), 0), r1(Math.exp(m + swc), 0)],
      cv7Pct: r1(cv7, 1),
      trend,
    };
  }

  // Resting HR.
  const rhrBase = base.map((r) => r.restingHR).filter(num);
  const rhr7 = recent(7).map((r) => r.restingHR).filter(num);
  if (rhrBase.length >= 14 && rhr7.length >= 3) {
    const b = mean(rhrBase);
    const a7 = mean(rhr7);
    if (a7 - b >= 3) {
      score += 1;
      flags.push(`Resting HR up ${r1(a7 - b)} bpm over the week`);
    }
    if (num(last?.restingHR) && last!.restingHR! - b >= 5) {
      score += 1;
      flags.push("Resting HR high this morning");
    }
    out.restingHR = { today: last?.restingHR, avg7: r1(a7), baseline: r1(b) };
  }

  // Sleep.
  const sleep3 = recent(3).map((r) => r.sleepSecs).filter(num).map((s) => s / 3600);
  const lastH = num(last?.sleepSecs) ? last!.sleepSecs! / 3600 : undefined;
  if (sleep3.length) {
    const avg3 = mean(sleep3);
    if (avg3 < 6.5) {
      score += 1;
      flags.push(`Short sleep: ${r1(avg3)} h average over 3 nights`);
    }
    if ((lastH !== undefined && lastH < 5) || (num(last?.sleepScore) && last!.sleepScore! < 50)) {
      score += 1;
      flags.push("Poor sleep last night");
    }
    out.sleep = { lastNightH: lastH !== undefined ? r1(lastH) : undefined, lastNightScore: last?.sleepScore, avg3H: r1(avg3) };
  }

  out.score = score;
  if (score >= 4) {
    out.status = "red";
    out.advice = "Easy day or rest: swap any quality session for easy aerobic or mobility. Reassess tomorrow.";
  } else if (score >= 2) {
    out.status = "amber";
    out.advice = "Train as planned but add nothing: keep hard sessions controlled, cut 10-20% if legs feel heavy.";
  } else {
    out.status = "green";
    out.advice = "Green light: do the planned session fully; extra volume or intensity is OK today.";
  }
  return out;
}

// ---------------- Monotony / strain (Foster) ----------------

export function monotony(dailyLoads: number[]) {
  const m = mean(dailyLoads);
  const s = sd(dailyLoads);
  const mono = s > 0 ? m / s : dailyLoads.some((x) => x > 0) ? 10 : 0;
  const week = dailyLoads.reduce((a, b) => a + b, 0);
  return { weekLoad: Math.round(week), monotony: r1(mono, 2), strain: Math.round(week * mono) };
}

// ---------------- Next week load ----------------

export type NextWeekInput = {
  today: string;
  ctl: number;
  atl: number;
  last7Loads: number[]; // daily load (all sports), oldest first
  completedWeeks: number[]; // weekly loads of the last completed weeks, oldest first (>= 4 ideally)
  readiness: Readiness["status"];
  toleranceRatio?: number; // acute / tolerance, running impact
  runToleranceKm?: number; // tolerance in impact km
  impactPerKm?: number;
  loadPerHour?: number; // athlete's average training load per hour
  raceDate?: string;
  rampPerWeek?: number; // override CTL ramp target
  tsbFloor?: number; // default -30
};

// Share of the week per day (Mon..Sun): quality Tue/Thu, long run Sat, back-to-back Sun.
const TEMPLATE = [0.05, 0.16, 0.11, 0.16, 0.05, 0.31, 0.16];
const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

export function nextWeek(i: NextWeekInput) {
  const reasons: string[] = [];
  const tsbFloor = i.tsbFloor ?? -30;
  const daysToRace = i.raceDate ? daysBetween(i.today, i.raceDate) : undefined;
  const lastWeekLoad = i.last7Loads.reduce((a, b) => a + b, 0);
  const chronicWeek = 7 * i.ctl;

  // Phase.
  let phase = "build";
  let fixed: number | undefined;
  if (daysToRace !== undefined && daysToRace < 0) phase = "post-race";
  else if (daysToRace !== undefined && daysToRace <= 7) {
    phase = "race week";
    fixed = 0.4 * chronicWeek;
    reasons.push("Race week: ~40% of usual load, short sharpening, rest 2 days before.");
  } else if (daysToRace !== undefined && daysToRace <= 14) {
    phase = "taper";
    fixed = 0.6 * chronicWeek;
    reasons.push("Taper week 2: ~60% of usual load, keep some intensity.");
  } else if (daysToRace !== undefined && daysToRace <= 21) {
    phase = "taper";
    fixed = 0.8 * chronicWeek;
    reasons.push("Taper week 1: ~80% of usual load.");
  }

  // Recovery week after 3 building weeks (3:1), or when readiness is red.
  const w = i.completedWeeks.slice(-3);
  const threeBuild = w.length === 3 && w[1] >= 0.9 * w[0] && w[2] >= 0.9 * w[1] && w[2] > 0.8 * chronicWeek;
  if (fixed === undefined && (threeBuild || i.readiness === "red")) {
    phase = "recovery";
    fixed = 0.65 * Math.max(chronicWeek, w[w.length - 1] ?? 0);
    reasons.push(threeBuild ? "3 building weeks in a row: recovery week (~65%) to absorb them." : "Readiness red: recovery week.");
  }

  let ramp = i.rampPerWeek ?? (i.readiness === "green" ? 5 : i.readiness === "amber" ? 3 : 0);
  if (i.toleranceRatio !== undefined && i.toleranceRatio > 1) {
    ramp = Math.min(ramp, 1.5);
    reasons.push("Running tolerance exceeded: ramp capped, add volume on the bike, not running.");
  }

  let weekLoad: number;
  if (fixed !== undefined) weekLoad = fixed;
  else {
    // Daily load d so that CTL after 7 days = ctl + ramp.
    const k7 = Math.pow(kC, 7);
    let d = (i.ctl + ramp - i.ctl * k7) / (1 - k7);
    reasons.push(`Build: target fitness (CTL) +${ramp}/week (${i.readiness} readiness).`);
    // Spike cap: no more than +20% over last week (and at least the chronic level).
    const cap = Math.max(1.2 * lastWeekLoad, chronicWeek) / 7;
    if (d > cap) {
      d = cap;
      reasons.push("Capped at +20% vs last week (acute spike limit).");
    }
    // Form floor.
    const a7 = (dd: number) => i.atl * Math.pow(kA, 7) + dd * (1 - Math.pow(kA, 7));
    const c7 = (dd: number) => i.ctl * k7 + dd * (1 - k7);
    while (d > 0 && c7(d) - a7(d) < tsbFloor) d -= 1;
    if (c7(d) - a7(d) <= tsbFloor + 1) reasons.push(`Held so form (TSB) stays above ${tsbFloor}.`);
    weekLoad = 7 * d;
  }

  const k7 = Math.pow(kC, 7);
  const d = weekLoad / 7;
  const ctlEnd = i.ctl * k7 + d * (1 - k7);
  const atlEnd = i.atl * Math.pow(kA, 7) + d * (1 - Math.pow(kA, 7));
  const days = TEMPLATE.map((f, idx) => {
    const load = weekLoad * f;
    return {
      day: DAYS[idx],
      load: Math.round(load),
      minutesApprox: i.loadPerHour ? Math.round((load / i.loadPerHour) * 60) : undefined,
    };
  });

  const runKmCap = i.runToleranceKm && i.impactPerKm ? r1(i.runToleranceKm / i.impactPerKm, 0) : undefined;

  return {
    phase,
    daysToRace,
    weekLoad: Math.round(weekLoad),
    lastWeekLoad: Math.round(lastWeekLoad),
    changePct: lastWeekLoad > 0 ? Math.round((weekLoad / lastWeekLoad - 1) * 100) : undefined,
    projected: { ctl: r1(ctlEnd), atl: r1(atlEnd), form: r1(ctlEnd - atlEnd) },
    runKmCap,
    runKmCapNote: runKmCap ? "Max running km this week from running tolerance; extra aerobic work goes on the bike." : undefined,
    lastWeek: monotony(i.last7Loads),
    proposedWeek: { ...monotony(days.map((x) => x.load)), days },
    reasons,
  };
}

// ---------------- Race prediction ----------------

export type LongRun = { date: string; km: number; dplus: number; movingSec: number; avgHr?: number };

export function predictRace(runs: LongRun[], target: { km: number; dplus: number; cutoffH?: number; aidStations?: number }) {
  const effort = (km: number, dp: number) => km + dp / 100;
  const Et = effort(target.km, target.dplus);
  const EXP = 1.1; // trail/ultra Riegel exponent
  const RACE_FACTOR = 0.95; // race day vs training long runs
  const refs = runs
    .filter((r) => r.movingSec >= 75 * 60 && r.km >= 10)
    .map((r) => {
      const Er = effort(r.km, r.dplus);
      return { ...r, effortKm: r1(Er), predSec: r.movingSec * Math.pow(Et / Er, EXP) * RACE_FACTOR };
    })
    .sort((a, b) => b.effortKm - a.effortKm)
    .slice(0, 4);
  if (!refs.length) return { error: "No run of 75+ min and 10+ km in the period to base a prediction on" };
  const preds = refs.map((r) => r.predSec).sort((a, b) => a - b);
  const mid = preds[Math.floor(preds.length / 2)];
  const aid = (target.aidStations ?? Math.max(1, Math.round(target.km / 15))) * 120;
  const total = mid + aid;
  const fmt = (s: number) => `${Math.floor(s / 3600)}h${String(Math.round((s % 3600) / 60)).padStart(2, "0")}`;
  const longest = refs[0];
  const stretch = Et / longest.effortKm;
  return {
    target: { ...target, effortKm: r1(Et) },
    predicted: fmt(total),
    range: [fmt(total * 0.92), fmt(total * 1.1)],
    avgKmh: r1(target.km / (total / 3600)),
    minPerEffortKm: r1(mid / 60 / Et, 1),
    cutoffMarginH: target.cutoffH ? r1(target.cutoffH - total / 3600) : undefined,
    basedOn: refs.map((r) => ({ date: r.date, km: r1(r.km), dplus: Math.round(r.dplus), effortKm: r.effortKm, time: fmt(r.movingSec), predicts: fmt(r.predSec + aid) })),
    readiness: {
      longestEffortKm: longest.effortKm,
      raceIsXTimesLongest: r1(stretch, 2),
      note:
        stretch > 1.6
          ? "Race is much longer than anything recent: prediction is optimistic until long runs reach ~60-70% of race effort-km."
          : "Long-run base is close enough for a reliable prediction.",
    },
    method: "ITRA effort-km (km + D+/100), Riegel exponent 1.10, race-day factor 0.95, +2 min per aid station.",
  };
}

export const _test = { addDays, daysBetween };
