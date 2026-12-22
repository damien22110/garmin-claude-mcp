/**
 * Read-only client for Garmin's official Personal API (opened to individuals in October 2026).
 *
 * The owner creates a key on https://connect.garmin.com/app/settings/personalApiToken and stores it as the
 * GARMIN_PERSONAL_API_KEY secret. No password. It reads what Garmin measured (HRV status, sleep stages, body
 * battery, training load, impact load) and keeps the coach working if intervals.icu has to withhold Garmin data.
 * It cannot write: workouts still go through intervals.icu and courses through Ride with GPS.
 * Endpoints as in Garmin's reference client: https://github.com/garmin/connect-personal-api-python
 */
const HOST = "https://personal.connectapi.garmin.com";
const TOKEN_PATH = "/personalapitoken-service/personal-api/personal-api-key/token";
type Json = Record<string, any>;

const round = (n: unknown, d = 1) => (typeof n === "number" && Number.isFinite(n) ? Math.round(n * 10 ** d) / 10 ** d : undefined);
const clean = (o: Json) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null));
const pace = (mps: unknown) => {
  if (typeof mps !== "number" || mps <= 0) return undefined;
  const s = Math.round(1000 / mps);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}/km`;
};

export const GARMIN_HINT =
  "Garmin Personal API is not set up. The owner creates a key on https://connect.garmin.com/app/settings/personalApiToken and stores it as the GARMIN_PERSONAL_API_KEY secret in Cloudflare (never in chat).";

/** Expiry of a JWT in ms, without checking its signature. */
const expiry = (jwt: string) => {
  try {
    const part = jwt.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    return Number(JSON.parse(atob(part.padEnd(Math.ceil(part.length / 4) * 4, "="))).exp) * 1000;
  } catch {
    return Date.now() + 3600_000;
  }
};

// Kept in memory only, one per key.
let cached: { key: string; token: string; until: number } | undefined;

export class GarminPersonal {
  private key?: string;

  constructor(key?: string) {
    this.key = key;
  }

  get ready() {
    return Boolean(this.key?.trim());
  }

  private async token(force = false): Promise<string> {
    if (!this.ready) throw new Error(GARMIN_HINT);
    const key = this.key!.trim();
    if (!force && cached?.key === key && cached.until - Date.now() > 3600_000) return cached.token;
    const res = await fetch(`${HOST}${TOKEN_PATH}`, { method: "POST", headers: { Accept: "*/*", Authorization: `ApiKey ${key}` } });
    if (!res.ok) throw new Error(`Garmin key refused (${res.status}): it may have expired, create a new one in Garmin Connect`);
    const token = (await res.text()).trim();
    cached = { key, token, until: expiry(token) };
    return token;
  }

  private async get(path: string): Promise<any> {
    const ask = async (force: boolean) =>
      fetch(`${HOST}${path}`, { headers: { Accept: "application/json", Authorization: `Bearer ${await this.token(force)}` } });
    let res = await ask(false);
    if (res.status === 401) res = await ask(true);
    if (!res.ok) throw new Error(`Garmin ${res.status} on ${path.split("?")[0]}`);
    const body = await res.text();
    return body ? JSON.parse(body) : null;
  }

  /** One row per day: HRV with Garmin's own status and baseline, sleep stages, resting HR, body battery, stress. */
  async days(from: string, to: string): Promise<Json[]> {
    const parts = await Promise.allSettled([
      this.get(`/hrv-service/hrv/daily/${from}/${to}`),
      this.get(`/sleep-service/sleep/dailySleepSummariesByDate?startDate=${from}&endDate=${to}`),
      this.get(`/usersummary-service/v2/dailysummaries?startDate=${from}&endDate=${to}`),
    ]);
    if (parts.every((p) => p.status === "rejected")) throw (parts[0] as PromiseRejectedResult).reason;
    const [hrv, sleep, day] = parts.map((p) => (p.status === "fulfilled" ? p.value : null));
    const rows = new Map<string, Json>();
    const row = (d: unknown) => {
      const k = String(d).slice(0, 10);
      if (!rows.has(k)) rows.set(k, { date: k });
      return rows.get(k)!;
    };
    for (const h of (hrv?.hrvSummaries ?? []) as Json[])
      if (h.calendarDate)
        Object.assign(row(h.calendarDate), {
          hrv: h.lastNightAvg,
          hrvWeek: h.weeklyAvg,
          hrvStatus: h.status,
          hrvNormal: h.baseline ? [h.baseline.balancedLow, h.baseline.balancedUpper] : undefined,
        });
    for (const s of (Array.isArray(sleep) ? sleep : []) as Json[])
      if (s?.calendarDate)
        Object.assign(row(s.calendarDate), {
          sleepSecs: s.sleepTimeSeconds,
          sleepScore: s.sleepScores?.overall?.value,
          deepMin: round(s.deepSleepSeconds / 60, 0),
          remMin: round(s.remSleepSeconds / 60, 0),
          awakeMin: round(s.awakeSleepSeconds / 60, 0),
          sleepNote: s.sleepScoreFeedback,
        });
    for (const x of (day?.data ?? []) as Json[])
      if (x.calendarDate)
        Object.assign(row(x.calendarDate), {
          restingHR: x.heartRate?.restingValue,
          bodyBattery: x.bodyBattery ? [x.bodyBattery.minValue, x.bodyBattery.maxValue] : undefined,
          stress: x.stress?.avgLevel,
        });
    return [...rows.values()].sort((a, b) => a.date.localeCompare(b.date)).map(clean);
  }

  /** Recent activities with the values Garmin computes itself: training load, training effect, impact load, GAP. */
  async activities(from: string, to: string, limit = 30): Promise<Json[]> {
    const list = await this.get(`/activitylist-service/activities/search/activities?start=0&limit=${limit}&startDate=${from}&endDate=${to}`);
    return ((Array.isArray(list) ? list : []) as Json[]).map((a) =>
      clean({
        id: a.activityId,
        date: String(a.startTimeLocal ?? "").slice(0, 16),
        type: a.activityType?.typeKey,
        name: a.activityName,
        km: round(a.distance / 1000, 2),
        min: round((a.movingDuration ?? a.duration) / 60, 0),
        dplus: round(a.elevationGain, 0),
        dminus: round(a.elevationLoss, 0),
        pace: pace(a.averageSpeed),
        gap: pace(a.avgGradeAdjustedSpeed),
        hr: round(a.averageHR, 0),
        hrMax: round(a.maxHR, 0),
        trainingLoad: round(a.activityTrainingLoad, 0),
        aerobicEffect: round(a.aerobicTrainingEffect, 1),
        anaerobicEffect: round(a.anaerobicTrainingEffect, 1),
        benefit: a.trainingEffectLabel,
        impactLoad: round(a.impactLoad, 1),
        bodyBatteryChange: a.differenceBodyBattery,
        vo2max: a.vO2MaxValue,
      }),
    );
  }
}

/**
 * Fill the holes of intervals.icu wellness rows with Garmin's own values. Existing values are never replaced.
 * Rows keep the intervals.icu shape (id, hrv, restingHR, sleepSecs, sleepScore) so every tool works unchanged.
 */
export const fillWellness = (rows: Json[], garmin: Json[]): Json[] => {
  const out = new Map(rows.map((r) => [String(r.id), { ...r }]));
  for (const g of garmin) {
    const r = out.get(g.date) ?? { id: g.date };
    let used = false;
    for (const k of ["hrv", "restingHR", "sleepSecs", "sleepScore"])
      if ((r[k] === undefined || r[k] === null) && g[k] !== undefined) {
        r[k] = g[k];
        used = true;
      }
    if (used) r.filledFrom = "garmin";
    if (used || out.has(g.date)) out.set(g.date, r);
  }
  return [...out.values()].sort((a, b) => String(a.id).localeCompare(String(b.id)));
};
