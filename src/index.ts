import { McpAgent } from "agents/mcp";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import OAuthProvider from "@cloudflare/workers-oauth-provider";
import { AsyncLocalStorage } from "node:async_hooks";
import { gapFactor, nextWeek, predictRace, readiness, sessionSpikes, SESSION_CAP } from "./coach";
import { buildCourse, elevationGain, lengthKm, parseCourse, thin, toGpx, type Pt } from "./courses";
import { climbBook, climbsOfRun, progressReport, strideFatigue, type ClimbRun } from "./form";
import { DATASETS, fillWellness, GarminPersonal, type GarminDataset } from "./garmin";
import { trace } from "./plan";
import { courseKey, RideWithGps, SETUP_HINT, syncCourses, type Route, type SyncState, type SyncStore } from "./ridewithgps";
import { COEF, impactFromStreams, impactFromSummary, loadSeries, median, status, type Impact, type RunRefs, type RunSummary } from "./tolerance";

const BASE = "https://intervals.icu/api/v1";
const DAY = 86400000;

type Json = Record<string, any>;
type Secrets = {
  INTERVALS_API_KEY: string;
  INTERVALS_ATHLETE_ID: string;
  MCP_PASSWORD: string;
  /** Optional JSON map of coached athletes, e.g. {"hugo":"i123456"}. They must accept you as coach on intervals.icu. */
  ATHLETES?: string;
  /** Optional, courses to the watch: API key and auth token from https://ridewithgps.com/api/api_clients */
  RWGPS_API_KEY?: string;
  RWGPS_AUTH_TOKEN?: string;
  /** Optional, direct read of Garmin data: key from https://connect.garmin.com/app/settings/personalApiToken */
  GARMIN_PERSONAL_API_KEY?: string;
};

// Athlete id for the tool call in progress (per call, safe with concurrent calls).
const currentAthlete = new AsyncLocalStorage<string>();

const isoDate = (d: Date) => d.toISOString().slice(0, 10);
const daysFromNow = (n: number) => isoDate(new Date(Date.now() + n * DAY));
const round = (n: unknown, digits = 1) =>
  typeof n === "number" && Number.isFinite(n) ? Math.round(n * 10 ** digits) / 10 ** digits : undefined;
const minutes = (s: unknown) => (typeof s === "number" ? Math.round(s / 60) : undefined);
const km = (m: unknown) => (typeof m === "number" ? round(m / 1000, 2) : undefined);
const pace = (mps: unknown) => {
  if (typeof mps !== "number" || mps <= 0) return undefined;
  const sec = Math.round(1000 / mps);
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}/km`;
};
/** Drop undefined/null so compact payloads stay small. */
const clean = (o: Json) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null));
const text = (data: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(data) }] });

/** ISO week start (Monday) for a YYYY-MM-DD string. */
const weekStart = (date: string) => {
  const d = new Date(`${date.slice(0, 10)}T00:00:00Z`);
  const dow = (d.getUTCDay() + 6) % 7;
  return isoDate(new Date(d.getTime() - dow * DAY));
};

const compactEvent = (e: Json, withDescription = false) =>
  clean({
    id: e.id,
    date: e.start_date_local?.slice(0, 10),
    category: e.category,
    type: e.type,
    name: e.name,
    min: minutes(e.moving_time),
    km: km(e.distance),
    load: e.icu_training_load,
    done: e.paired_activity_id ? true : undefined,
    description: withDescription ? e.description : undefined,
  });

const compactActivity = (a: Json) =>
  clean({
    id: a.id,
    date: a.start_date_local?.slice(0, 16),
    type: a.type,
    name: a.name,
    min: minutes(a.moving_time),
    km: km(a.distance),
    dplus: round(a.total_elevation_gain, 0),
    pace: a.type?.includes("Run") ? pace(a.average_speed) : undefined,
    hr: round(a.average_heartrate, 0),
    hrMax: a.max_heartrate,
    // intervals.icu stores run cadence per leg; double it to steps/min like Garmin shows.
    cadence: round(a.type?.includes("Run") && a.average_cadence ? a.average_cadence * 2 : a.average_cadence, 0),
    load: a.icu_training_load,
    rpe: a.icu_rpe ?? a.perceived_exertion,
    feel: a.feel,
    decoupling: round(a.decoupling, 1),
  });

const compactWellness = (w: Json) =>
  clean({
    date: w.id,
    hrv: w.hrv,
    restingHR: w.restingHR,
    sleepH: round(typeof w.sleepSecs === "number" ? w.sleepSecs / 3600 : undefined, 1),
    sleepScore: w.sleepScore,
    weight: w.weight,
    ctl: round(w.ctl, 1),
    atl: round(w.atl, 1),
    form: typeof w.ctl === "number" && typeof w.atl === "number" ? round(w.ctl - w.atl, 1) : undefined,
    steps: w.steps,
    vo2max: w.vo2max,
  });

const isRun = (a: Json) => String(a.type).includes("Run") && a.type !== "VirtualRun";
/** Typical outdoor run speed (m/s): median average speed of runs of 30+ min. Used to estimate km of time-only planned runs. */
const typicalRunSpeed = (acts: Json[]) => {
  const v = acts
    .filter((a) => isRun(a) && (a.moving_time ?? 0) >= 1800 && typeof a.average_speed === "number" && a.average_speed > 1)
    .map((a) => a.average_speed as number)
    .sort((a, b) => a - b);
  return v.length ? v[Math.floor(v.length / 2)] : 2.7; // ~6:10/km fallback
};
/** Planned km of an event: its distance, else duration x typical speed (flagged as estimated). */
const plannedKm = (e: Json, speed: number) => {
  if (typeof e.distance === "number" && e.distance > 0) return { km: e.distance / 1000, estimated: false };
  if (typeof e.moving_time === "number" && e.moving_time > 0) return { km: (e.moving_time * speed) / 1000, estimated: true };
  return { km: 0, estimated: false };
};
/** Longest single run (km) in the 30 days before `date` (exclusive). */
const longestRun30d = (acts: Json[], date: string) => {
  const from = isoDate(new Date(Date.parse(`${date}T00:00:00Z`) - 30 * DAY));
  const km = acts
    .filter((a) => isRun(a) && String(a.start_date_local).slice(0, 10) >= from && String(a.start_date_local).slice(0, 10) < date)
    .map((a) => (a.distance ?? 0) / 1000);
  return km.length ? Math.max(...km) : undefined;
};

const plannedSessions = (evs: Json[]) =>
  evs
    .filter((e) => e.category === "WORKOUT" && !e.paired_activity_id)
    .map((e) => ({ date: String(e.start_date_local).slice(0, 10), name: String(e.name ?? "") }));

/** Which courses this server uploaded, and the result of the last sync. */
const courseStore = (env: any): SyncStore => ({
  get: async () => ((await env.OAUTH_KV.get("courses:v1", "json").catch(() => null)) as SyncState | null) ?? { uploaded: {} },
  put: (s) => env.OAUTH_KV.put("courses:v1", JSON.stringify(s)),
});

const range = {
  oldest: z.string().optional().describe("YYYY-MM-DD, inclusive"),
  newest: z.string().optional().describe("YYYY-MM-DD, inclusive"),
};

export class MyMCP extends McpAgent<Env & Secrets> {
  server = new McpServer({ name: "Intervals.icu", version: "2.8.0" });

  private authHeader() {
    return `Basic ${btoa(`API_KEY:${this.env.INTERVALS_API_KEY}`)}`;
  }

  private async icu(path: string, init: RequestInit = {}) {
    const res = await fetch(`${BASE}${path}`, {
      ...init,
      headers: { ...init.headers, Authorization: this.authHeader(), "Content-Type": "application/json" },
    });
    if (!res.ok) throw new Error(`intervals.icu ${res.status}: ${await res.text()}`);
    const body = await res.text();
    if (!body) return { ok: true };
    try {
      return JSON.parse(body);
    } catch {
      return { ok: true, raw: body };
    }
  }

  private athletes(): Record<string, string> {
    try {
      const m = JSON.parse(this.env.ATHLETES || "{}");
      return Object.fromEntries(Object.entries(m).map(([k, v]) => [k.toLowerCase(), String(v)]));
    } catch {
      return {};
    }
  }

  /** Resolve the optional `athlete` argument: empty/"me" = owner, a known name, or a raw intervals.icu id. */
  private resolveAthlete(name?: string) {
    if (!name || ["me", "moi"].includes(name.toLowerCase())) return this.env.INTERVALS_ATHLETE_ID;
    const known = this.athletes();
    const hit = known[name.toLowerCase()];
    if (hit) return hit;
    if (/^i?\d+$/.test(name)) return name;
    throw new Error(`Unknown athlete "${name}". Known: me, ${Object.keys(known).join(", ") || "(none)"}`);
  }

  private aid() {
    return currentAthlete.getStore() ?? this.env.INTERVALS_ATHLETE_ID;
  }

  private garmin = () => new GarminPersonal(this.env.GARMIN_PERSONAL_API_KEY);

  /** Ride with GPS belongs to the owner: a coached athlete's calendar must never reach the owner's watch. */
  private rwgps() {
    if (this.aid() !== this.env.INTERVALS_ATHLETE_ID) throw new Error("Courses are only available for the owner of this server");
    const rw = new RideWithGps(this.env);
    if (!rw.ready) throw new Error(SETUP_HINT);
    return rw;
  }

  /** Second-by-second streams of one activity, by type. `points` pairs the GPS track with its elevation. */
  private async streams(activityId: string, types: string[]) {
    const raw = await this.icu(`/activity/${encodeURIComponent(activityId)}/streams?types=${types.join(",")}`);
    const all = (Array.isArray(raw) ? raw : []) as Json[];
    const get = (...names: string[]) => (names.map((n) => all.find((x) => x.type === n)?.data).find((d) => d?.length) ?? []) as (number | null)[];
    const altitude = get("fixed_altitude", "altitude");
    const ll = all.find((x) => x.type === "latlng");
    let e = 0;
    // Either [lat, lng] pairs, or latitudes in data and longitudes in data2. `index` points back to the sample.
    const points: Pt[] = [];
    const index: number[] = [];
    ((ll?.data ?? []) as any[]).forEach((v, i) => {
      const [la, lo] = Array.isArray(v) ? v : [v, ll?.data2?.[i]];
      e = altitude[i] ?? e;
      if (typeof la !== "number" || typeof lo !== "number") return;
      points.push([la, lo, e]);
      index.push(i);
    });
    return { get, altitude, points, index };
  }

  /** Wellness rows from intervals.icu. Missing HRV, sleep or resting HR are filled from Garmin when the key is set. */
  private async wellness(from: string, to?: string): Promise<Json[]> {
    const rows: Json[] = await this.icu(`/athlete/${this.aid()}/wellness?oldest=${from}${to ? `&newest=${to}` : ""}`);
    const garmin = this.garmin();
    if (this.aid() !== this.env.INTERVALS_ATHLETE_ID || !garmin.ready) return rows;
    // Only the recent past matters for coaching, and Garmin ranges stay small. Skip the call when nothing is missing.
    const start = from > daysFromNow(-60) ? from : daysFromNow(-60);
    const end = to && to < daysFromNow(0) ? to : daysFromNow(0);
    if (start > end) return rows;
    const complete = rows.filter((r) => String(r.id) >= start && String(r.id) <= end && r.hrv != null && r.sleepSecs != null).length;
    const expected = Math.round((Date.parse(end) - Date.parse(start)) / DAY) + 1;
    if (complete >= expected) return rows;
    return garmin
      .days(start, end)
      .then((g) => fillWellness(rows, g))
      .catch(() => rows);
  }

  private updateBody(u: { date?: string; name?: string; type?: string; description?: string }) {
    const body: Json = {};
    if (u.date) body.start_date_local = `${u.date}T00:00:00`;
    if (u.name) body.name = u.name;
    if (u.type) body.type = u.type;
    if (u.description) body.description = u.description;
    return body;
  }

  /** Running tolerance computation, shared by runningTolerance and nextWeekLoad. */
  private async computeTolerance(weeks = 6, detailDays = 42): Promise<Json> {
      const seedDays = 42;
      const today = isoDate(new Date());
      const reportFrom = weekStart(daysFromNow(-(weeks - 1) * 7));
      const from = isoDate(new Date(Date.parse(`${reportFrom}T00:00:00Z`) - seedDays * DAY));
      const acts: Json[] = await this.icu(`/athlete/${this.aid()}/activities?oldest=${from}&newest=${today}`);
      const runs = acts
        .filter((a) => String(a.type).includes("Run") && a.type !== "VirtualRun" && (a.distance ?? 0) > 200)
        .sort((a, b) => String(a.start_date_local).localeCompare(String(b.start_date_local)));
      if (!runs.length) return { error: "No runs in the period" } as Json;

      const summary = (a: Json): RunSummary => ({
        distance: a.distance ?? 0,
        movingTime: a.moving_time ?? 0,
        gain: a.total_elevation_gain ?? undefined,
        loss: a.total_elevation_loss ?? undefined,
        vo: a.average_vertical_oscillation ?? undefined,
        gct: a.average_stance_time ?? undefined,
        weight: a.icu_weight ?? undefined,
      });
      const threshold = runs.map((a) => a.threshold_pace).filter((x) => typeof x === "number" && x > 1).pop() ?? 3.5;
      const refs: RunRefs = {
        vEasy: threshold * COEF.easyOfThreshold,
        voRef: median(runs.map((a) => a.average_vertical_oscillation)),
        gctRef: median(runs.map((a) => a.average_stance_time)),
        weightRef: median(runs.map((a) => a.icu_weight)),
      };

      // Streams for recent runs, cached in KV (computed results only). Cap fresh fetches per call.
      const kv = (this.env as any).OAUTH_KV as KVNamespace | undefined;
      const detailFrom = daysFromNow(-detailDays);
      const cacheKey = (a: Json) => `rt:v1:${this.aid()}:${a.id}:${Math.round(refs.vEasy * 100)}`;
      let fetched = 0;
      const MAX_FETCH = 25;
      const impacts = new Map<string, Impact>();
      const recent = runs.filter((a) => String(a.start_date_local).slice(0, 10) >= detailFrom);
      await Promise.all(
        recent.map(async (a) => {
          const cached = await kv?.get(cacheKey(a), "json").catch(() => null);
          if (cached) return impacts.set(a.id, cached as Impact);
          if (fetched >= MAX_FETCH) return;
          fetched++;
          try {
            const raw = await this.icu(
              `/activity/${a.id}/streams?types=time,distance,velocity_smooth,altitude,fixed_altitude,cadence`,
            );
            const list = (Array.isArray(raw) ? raw : []) as Json[];
            const get = (t: string) => list.find((s) => s.type === t)?.data as (number | null)[] | undefined;
            const imp = impactFromStreams(
              {
                time: get("time") ?? [],
                distance: get("distance"),
                velocity_smooth: get("velocity_smooth"),
                altitude: get("fixed_altitude") ?? get("altitude"),
                cadence: get("cadence"),
              },
              summary(a),
              refs,
            );
            if (imp) {
              impacts.set(a.id, imp);
              await kv?.put(cacheKey(a), JSON.stringify(imp), { expirationTtl: 200 * 86400 }).catch(() => {});
            }
          } catch {
            /* fall back to totals */
          }
        }),
      );
      for (const a of runs) {
        if (!impacts.has(a.id)) {
          const imp = impactFromSummary(summary(a), refs);
          if (imp) impacts.set(a.id, imp);
        }
      }

      const daily = new Map<string, { impactKm: number; km: number }>();
      for (const a of runs) {
        const imp = impacts.get(a.id);
        if (!imp) continue;
        const d = String(a.start_date_local).slice(0, 10);
        const cur = daily.get(d) ?? { impactKm: 0, km: 0 };
        daily.set(d, { impactKm: cur.impactKm + imp.impactKm, km: cur.km + imp.km });
      }
      const series = loadSeries(daily, from, today, seedDays).filter((r) => r.date >= reportFrom);
      const now = series[series.length - 1];

      // Average impact per real km over the last 4 weeks, to translate impact km into real km.
      const last4 = series.filter((r) => r.date >= daysFromNow(-28));
      const imp4 = last4.reduce((s, r) => s + r.impactKm, 0);
      const km4 = last4.reduce((s, r) => s + r.km, 0);
      const perKm = km4 > 0 ? imp4 / km4 : 1;
      const room = now.tolerance - now.acute;

      const weeksOut = new Map<string, Json>();
      for (const r of series) {
        const w = weekStart(r.date);
        const row = weeksOut.get(w) ?? { week: w, km: 0, impactKm: 0, peakAcute: 0, tolerance: r.tolerance };
        row.km += r.km;
        row.impactKm += r.impactKm;
        row.peakAcute = Math.max(row.peakAcute, r.acute);
        weeksOut.set(w, row);
      }

      return {
        today: {
          date: now.date,
          acuteImpactKm: round(now.acute, 1),
          toleranceKm: round(now.tolerance, 1),
          ratio: round(now.acute / now.tolerance, 2),
          status: status(now.acute / now.tolerance),
          roomImpactKm: round(room, 1),
          roomRealKmApprox: round(room / perKm, 1),
          impactPerKm: round(perKm, 2),
          chronicWeeklyImpactKm: round(now.chronic, 1),
          ...(() => {
            const l30 = longestRun30d(runs, daysFromNow(1));
            return l30 ? { longestRun30dKm: round(l30, 1), nextRunMaxKm: round(l30 * SESSION_CAP, 1) } : {};
          })(),
        },
        weeks: [...weeksOut.values()].map((w) =>
          clean({
            week: w.week,
            km: round(w.km, 1),
            impactKm: round(w.impactKm, 1),
            peakAcute: round(w.peakAcute, 1),
            tolerance: round(w.tolerance, 1),
            peakRatio: round(w.peakAcute / w.tolerance, 2),
          }),
        ),
        runs: runs
          .filter((a) => String(a.start_date_local).slice(0, 10) >= daysFromNow(-14))
          .reverse()
          .map((a) => {
            const imp = impacts.get(a.id);
            return clean({
              id: a.id,
              date: String(a.start_date_local).slice(0, 10),
              type: a.type,
              km: round(imp?.km, 1),
              dplus: round(a.total_elevation_gain, 0),
              dminus: round(a.total_elevation_loss, 0),
              impactKm: round(imp?.impactKm, 1),
              factor: round(imp?.factor, 2),
              walkPct: imp?.walkPct || undefined,
              steepDownhillKm: imp?.steepDownhillKm || undefined,
              method: imp?.method,
            });
          }),
        notes: clean({
          model:
            "Approximation, not Garmin's algorithm. 1 impact km = 1 km easy on flat. Tolerance = 1.3 x 6-week chronic load (ratio 1 = acute:chronic 1.3), refreshed Mondays. nextRunMaxKm: no single run more than 10% longer than the longest of the last 30 days (Frandsen et al., BJSM 2025), the strongest load-injury signal in runners.",
          refs: { easyPace: pace(refs.vEasy), voRefMm: round(refs.voRef, 0), gctRefMs: round(refs.gctRef, 0), weightRefKg: refs.weightRef },
          pendingStreams:
            fetched >= MAX_FETCH && recent.some((a) => impacts.get(a.id)?.method === "summary")
              ? "Some recent runs used totals; call again to refine"
              : undefined,
        }),
      } as Json;
  }

  async init() {
    // Every tool gets an optional `athlete` argument (coached athletes); the call runs in that athlete's context.
    const register = this.server.tool.bind(this.server) as any;
    (this.server as any).tool = (name: string, description: string, schema: Json, handler: any) =>
      register(
        name,
        description,
        {
          ...schema,
          athlete: z
            .string()
            .optional()
            .describe('Whose data: omit or "me" for the owner, or a coached athlete name (see listAthletes)'),
        },
        async (args: Json, extra: any) => {
          const id = this.resolveAthlete(args.athlete);
          return currentAthlete.run(id, () => handler(args, extra));
        },
      );

    this.server.tool(
      "listAthletes",
      "Athletes this server can read and plan for: the owner plus coached athletes (they must accept the owner as coach on intervals.icu).",
      {},
      async () => {
        const list = [{ name: "me", id: this.env.INTERVALS_ATHLETE_ID }, ...Object.entries(this.athletes()).map(([name, id]) => ({ name, id }))];
        const checked = await Promise.all(
          list.map(async (a) => {
            try {
              const p = await currentAthlete.run(a.id, () => this.icu(`/athlete/${a.id}`));
              return { ...a, fullName: p.name, access: "ok" };
            } catch (e) {
              return { ...a, access: String(e).slice(0, 120) };
            }
          }),
        );
        return text(checked);
      },
    );

    // ---------- Activities (done) ----------

    this.server.tool(
      "getRecentActivities",
      "Completed activities. Compact summary by default (km, pace, HR, D+, load, RPE); set full=true for raw intervals.icu objects.",
      {
        days: z.number().optional().describe("Days back, default 14 (ignored if oldest is set)"),
        ...range,
        full: z.boolean().optional().describe("Return raw objects instead of the compact summary"),
      },
      async ({ days = 14, oldest, newest, full }) => {
        const from = oldest ?? daysFromNow(-days);
        const q = `oldest=${from}${newest ? `&newest=${newest}` : ""}`;
        const data: Json[] = await this.icu(`/athlete/${this.aid()}/activities?${q}`);
        return text(full ? data : data.map(compactActivity));
      },
    );

    this.server.tool(
      "getActivity",
      "Details of one completed activity, with its laps/intervals (pace, HR, duration per interval).",
      { activityId: z.string().describe("Activity id from getRecentActivities, e.g. i123456") },
      async ({ activityId }) => {
        const [a, iv] = await Promise.all([
          this.icu(`/activity/${activityId}`),
          this.icu(`/activity/${activityId}/intervals`).catch(() => null),
        ]);
        const intervals = (iv?.icu_intervals ?? iv ?? []) as Json[];
        return text({
          ...compactActivity(a),
          description: a.description,
          intervals: Array.isArray(intervals)
            ? intervals.map((i) =>
                clean({
                  type: i.type,
                  label: i.label,
                  min: round(typeof i.moving_time === "number" ? i.moving_time / 60 : undefined, 1),
                  km: km(i.distance),
                  pace: pace(i.average_speed),
                  hr: round(i.average_heartrate, 0),
                  hrMax: i.max_heartrate,
                  dplus: round(i.total_elevation_gain, 0),
                }),
              )
            : undefined,
        });
      },
    );

    this.server.tool(
      "analyzeActivity",
      "Second-by-second analysis of one activity: aerobic decoupling (pace:HR drift between 1st and 2nd half) on raw pace AND on grade-adjusted pace (GAP), with a terrain check (are both halves comparable in D+/D-?), a climb/descent profile (VAM in m/h on climbs, pace and HR on descents and steep descents, 1st vs 2nd half), 10-minute blocks (pace, GAP, HR, efficiency, D+), and sensor glitch detection (HR dropouts/spikes, GPS speed spikes, pauses). On trail, use gapDecouplingPct. Defaults to the longest interval; or pass fromMin/toMin.",
      {
        activityId: z.string(),
        fromMin: z.number().optional().describe("Window start, minutes from activity start"),
        toMin: z.number().optional().describe("Window end, minutes from activity start"),
        blockMin: z.number().optional().describe("Block size for the table, default 10"),
      },
      async ({ activityId, fromMin, toMin, blockMin = 10 }) => {
        const [streamsRaw, iv] = await Promise.all([
          this.icu(`/activity/${activityId}/streams?types=time,heartrate,velocity_smooth,altitude,distance`),
          this.icu(`/activity/${activityId}/intervals`).catch(() => null),
        ]);
        const streams = (Array.isArray(streamsRaw) ? streamsRaw : []) as Json[];
        const get = (t: string) => (streams.find((s) => s.type === t)?.data ?? []) as (number | null)[];
        const time = get("time");
        const hr = get("heartrate");
        const vel = get("velocity_smooth");
        const alt = get("altitude");
        const distS = get("distance");
        if (!time.length) return text({ error: "No streams for this activity" });

        // Grade over the last ~20 m at each sample, for grade-adjusted pace.
        const n = time.length;
        const dist: number[] = new Array(n);
        let acc = 0;
        for (let i = 0; i < n; i++) {
          const d = distS[i];
          if (typeof d === "number") acc = d;
          else if (i > 0) {
            const dt = (time[i] ?? 0) - (time[i - 1] ?? 0);
            const v = vel[i];
            if (typeof v === "number" && dt > 0 && dt < 30) acc += v * dt;
          }
          dist[i] = acc;
        }
        const grade: number[] = new Array(n).fill(0);
        let j = 0;
        for (let i = 1; i < n; i++) {
          while (j < i - 1 && dist[i] - dist[j + 1] >= 20) j++;
          const span = dist[i] - dist[j];
          const a1 = alt[i];
          const a0 = alt[j];
          if (span >= 10 && typeof a1 === "number" && typeof a0 === "number") grade[i] = Math.max(-0.4, Math.min(0.4, (a1 - a0) / span));
        }

        // Window: explicit, else longest interval, else whole activity.
        let i0 = 0;
        let i1 = time.length - 1;
        let source = "whole activity";
        if (fromMin !== undefined || toMin !== undefined) {
          const a = (fromMin ?? 0) * 60;
          const b = (toMin ?? Infinity) * 60;
          i0 = time.findIndex((t) => (t ?? 0) >= a);
          const last = time.findIndex((t) => (t ?? 0) > b);
          i1 = last === -1 ? time.length - 1 : last - 1;
          source = "fromMin/toMin";
        } else {
          const list = ((iv?.icu_intervals ?? iv ?? []) as Json[]).filter(
            (x) => typeof x.start_index === "number" && typeof x.end_index === "number",
          );
          const longest = list.sort((a, b) => b.end_index - b.start_index - (a.end_index - a.start_index))[0];
          if (longest && longest.end_index - longest.start_index > 300) {
            i0 = longest.start_index;
            i1 = Math.min(longest.end_index, time.length - 1);
            source = "longest interval";
          }
        }
        if (i0 < 0 || i1 <= i0) return text({ error: "Empty window" });

        type Agg = { n: number; hr: number; v: number; gap: number; secs: number; up: number; down: number };
        const agg = (a: number, b: number): Agg => {
          const r: Agg = { n: 0, hr: 0, v: 0, gap: 0, secs: 0, up: 0, down: 0 };
          for (let i = a; i <= b; i++) {
            const h = hr[i];
            const v = vel[i];
            if (i > a && typeof alt[i] === "number" && typeof alt[i - 1] === "number" && alt[i]! > alt[i - 1]!)
              r.up += alt[i]! - alt[i - 1]!;
            if (i > a && typeof alt[i] === "number" && typeof alt[i - 1] === "number" && alt[i]! < alt[i - 1]!)
              r.down += alt[i - 1]! - alt[i]!;
            if (typeof h !== "number" || h < 60 || typeof v !== "number" || v < 1) continue; // skip stops/dropouts
            r.n++;
            r.hr += h;
            r.v += v;
            r.gap += v * gapFactor(grade[i] ?? 0);
          }
          r.secs = (time[b] ?? 0) - (time[a] ?? 0);
          if (r.n) {
            r.hr /= r.n;
            r.v /= r.n;
            r.gap /= r.n;
          }
          return r;
        };
        const fmt = (r: Agg) =>
          clean({
            min: round(r.secs / 60, 1),
            pace: pace(r.v),
            gap: pace(r.gap),
            hr: round(r.hr, 0),
            ef: r.n ? round((r.v * 60) / r.hr, 3) : undefined, // metres per heartbeat
            dplus: round(r.up, 0),
            dminus: round(r.down, 0),
          });

        const tMid = ((time[i0] ?? 0) + (time[i1] ?? 0)) / 2;
        let iMid = i0;
        while (iMid < i1 && (time[iMid] ?? 0) < tMid) iMid++;
        const h1 = agg(i0, iMid);
        const h2 = agg(iMid + 1, i1);
        const ef1 = h1.n ? h1.v / h1.hr : 0;
        const ef2 = h2.n ? h2.v / h2.hr : 0;
        const decoupling = ef1 ? round(((ef1 - ef2) / ef1) * 100, 1) : undefined;
        const g1 = h1.n ? h1.gap / h1.hr : 0;
        const g2 = h2.n ? h2.gap / h2.hr : 0;
        const gapDecoupling = g1 ? round(((g1 - g2) / g1) * 100, 1) : undefined;
        // Climb / descent profile over the window (grade buckets).
        type Bucket = { secs: number; m: number; gain: number; loss: number; hr: number; hrN: number };
        const nb = (): Bucket => ({ secs: 0, m: 0, gain: 0, loss: 0, hr: 0, hrN: 0 });
        const terrain = (a: number, b: number) => {
          const up = nb(), flat = nb(), down = nb(), steepDown = nb();
          for (let i = Math.max(a, 1); i <= b; i++) {
            const dt = (time[i] ?? 0) - (time[i - 1] ?? 0);
            const ds = dist[i] - dist[i - 1];
            if (!(dt > 0) || dt > 10 || !(ds >= 0) || ds / dt > 7) continue;
            const g = grade[i] ?? 0;
            const da = typeof alt[i] === "number" && typeof alt[i - 1] === "number" ? alt[i]! - alt[i - 1]! : 0;
            const bs = g >= 0.05 ? [up] : g <= -0.05 ? (g <= -0.1 ? [down, steepDown] : [down]) : Math.abs(g) < 0.03 ? [flat] : [];
            for (const bk of bs) {
              bk.secs += dt;
              bk.m += ds;
              if (da > 0) bk.gain += da;
              else bk.loss -= da;
              const h = hr[i];
              if (typeof h === "number" && h >= 60) {
                bk.hr += h;
                bk.hrN++;
              }
            }
          }
          const out = (bk: Bucket, kind: "up" | "flat" | "down") =>
            bk.secs >= 60
              ? clean({
                  min: round(bk.secs / 60, 0),
                  km: round(bk.m / 1000, 1),
                  vamMh: kind === "up" ? round((bk.gain / bk.secs) * 3600, 0) : undefined,
                  descentMh: kind === "down" ? round((bk.loss / bk.secs) * 3600, 0) : undefined,
                  pace: pace(bk.m / bk.secs),
                  hr: bk.hrN ? round(bk.hr / bk.hrN, 0) : undefined,
                })
              : undefined;
          return clean({ climbs: out(up, "up"), flat: out(flat, "flat"), descents: out(down, "down"), steepDescents: out(steepDown, "down") });
        };
        const climbProfile = {
          whole: terrain(i0, i1),
          firstHalf: terrain(i0, iMid),
          secondHalf: terrain(iMid + 1, i1),
          note: "climbs = grade >= +5% (vamMh = vertical metres per hour climbed), descents <= -5%, steepDescents <= -10%. Compare halves: a falling VAM or slower descents in the 2nd half = muscular fatigue; compare across weeks for progress.",
        };
        const climb1 = h1.up + h1.down;
        const climb2 = h2.up + h2.down;
        const terrainComparable = Math.abs(climb1 - climb2) <= Math.max(100, 0.3 * Math.max(climb1, climb2));

        const blocks: Json[] = [];
        const step = blockMin * 60;
        for (let start = time[i0] ?? 0; start < (time[i1] ?? 0); start += step) {
          let a = i0;
          while (a < i1 && (time[a] ?? 0) < start) a++;
          let b = a;
          while (b < i1 && (time[b + 1] ?? 0) < start + step) b++;
          if (b > a) blocks.push({ fromMin: round((start - (time[0] ?? 0)) / 60, 0), ...fmt(agg(a, b)) });
        }

        // Sensor checks over the whole recording.
        let hrDropouts = 0;
        let hrJumps = 0;
        let speedSpikes = 0;
        let pauses = 0;
        for (let i = 1; i < time.length; i++) {
          const dt = (time[i] ?? 0) - (time[i - 1] ?? 0);
          if (dt > 10) pauses++;
          const h = hr[i];
          const hp = hr[i - 1];
          if (typeof h !== "number" || h < 60) hrDropouts++;
          else if (typeof hp === "number" && hp >= 60 && Math.abs(h - hp) >= 15 && dt <= 3) hrJumps++;
          const v = vel[i];
          if (typeof v === "number" && v > 7) speedSpikes++;
        }
        const hrs = hr.filter((h): h is number => typeof h === "number" && h >= 60);
        const sorted = [...hrs].sort((a, b) => a - b);
        const p99 = sorted[Math.floor(sorted.length * 0.99)];

        return text({
          window: { source, fromMin: round(((time[i0] ?? 0) - (time[0] ?? 0)) / 60, 1), toMin: round(((time[i1] ?? 0) - (time[0] ?? 0)) / 60, 1) },
          overall: fmt(agg(i0, i1)),
          firstHalf: fmt(h1),
          secondHalf: fmt(h2),
          decouplingPct: decoupling,
          gapDecouplingPct: gapDecoupling,
          terrainComparable,
          decouplingNote: terrainComparable
            ? "Pace:HR drift, positive = efficiency dropped in 2nd half. <5% good aerobic durability."
            : "Halves differ in climbing: raw decoupling is not meaningful here. Read gapDecouplingPct (grade-adjusted, approximate) and the HR on climbs in the blocks.",
          climbProfile,
          blocks,
          sensor: clean({
            hrDropoutSecs: hrDropouts || undefined,
            hrJumpsOver15bpm: hrJumps || undefined,
            hrMax: sorted[sorted.length - 1],
            hrP99: p99,
            gpsSpeedSpikes: speedSpikes || undefined,
            pausesOver10s: pauses || undefined,
          }),
        });
      },
    );

    this.server.tool(
      "runningTolerance",
      "Running tolerance (open approximation of Garmin's Forerunner 970 feature): impact load of each run in 'impact km' (1 = 1 km easy on flat; weighted second by second by speed, slope with descents weighing most, walking at half, plus running dynamics and body weight), acute impact load (~7-day decay) vs a personal tolerance refreshed each Monday from ~6 weeks of history. Returns today's status, km left this week, a weekly table and recent runs.",
      {
        weeks: z.number().min(1).max(16).optional().describe("Weeks of history to report, default 6"),
        detailDays: z
          .number()
          .min(0)
          .max(120)
          .optional()
          .describe("Runs in the last N days are computed from second-by-second streams (default 42); older runs from activity totals"),
      },
      async ({ weeks = 6, detailDays = 42 }) => text(await this.computeTolerance(weeks, detailDays)),
    );

    // ---------- Coaching algorithms ----------

    this.server.tool(
      "readiness",
      "HRV-guided readiness for today (Plews/Kiviniemi method): 7-day rolling ln(rMSSD) vs your 60-day normal range, HRV stability, resting HR and sleep. Returns green (push), amber (as planned), red (easy/rest) with the reasons.",
      {},
      async () => {
        const rows: Json[] = await this.wellness(daysFromNow(-60), daysFromNow(0));
        return text(readiness(rows.map((r) => ({ date: r.id, hrv: r.hrv, restingHR: r.restingHR, sleepSecs: r.sleepSecs, sleepScore: r.sleepScore }))));
      },
    );

    this.server.tool(
      "nextWeekLoad",
      "Closed-loop weekly load target for the next 7 days: solves the fitness (CTL) ramp (5/week green, 3 amber, 0 red, max 8), capped at +30% vs recent build weeks (recovery weeks excluded, never vs last week alone), a form floor (TSB -30), 3:1 recovery-week cycling, race taper (from the next RACE_A or raceDate) and running tolerance. Returns target load, projected CTL/ATL/form, per-day split with minutes, max running km, the long-run ceiling (+10% vs longest run of the last 30 days), monotony/strain (Foster) and the reasons. Use it with checkPlannedRuns, then adjust the week with bulkUpdateWorkouts.",
      {
        raceDate: z.string().optional().describe("YYYY-MM-DD; default: next RACE_A in the calendar"),
        rampPerWeek: z.number().min(0).max(8).optional().describe("Override CTL ramp per week (default from readiness: 5 green, 3 amber)"),
      },
      async ({ raceDate, rampPerWeek }) => {
        const today = isoDate(new Date());
        const [wRows, acts, tol, races] = await Promise.all([
          this.wellness(daysFromNow(-60), today),
          this.icu(`/athlete/${this.aid()}/activities?oldest=${daysFromNow(-49)}&newest=${today}`) as Promise<Json[]>,
          this.computeTolerance(2, 42).catch(() => ({}) as Json),
          raceDate
            ? Promise.resolve([] as Json[])
            : (this.icu(`/athlete/${this.aid()}/events?oldest=${today}&newest=${daysFromNow(365)}`) as Promise<Json[]>),
        ]);
        const race = raceDate ?? races.filter((e) => e.category === "RACE_A").map((e) => String(e.start_date_local).slice(0, 10)).sort()[0];
        const ready = readiness(wRows.map((r) => ({ date: r.id, hrv: r.hrv, restingHR: r.restingHR, sleepSecs: r.sleepSecs, sleepScore: r.sleepScore })));
        const lastW = [...wRows].sort((a, b) => String(a.id).localeCompare(String(b.id))).filter((r) => typeof r.ctl === "number").pop() ?? {};

        const daily = new Map<string, number>();
        const dailyRunKm = new Map<string, number>();
        let runLoad = 0;
        let runH = 0;
        for (const a of acts) {
          const d = String(a.start_date_local).slice(0, 10);
          daily.set(d, (daily.get(d) ?? 0) + (a.icu_training_load ?? 0));
          if (isRun(a)) dailyRunKm.set(d, (dailyRunKm.get(d) ?? 0) + (a.distance ?? 0) / 1000);
          if (String(a.type).includes("Run") && a.icu_training_load && a.moving_time) {
            runLoad += a.icu_training_load;
            runH += a.moving_time / 3600;
          }
        }
        const last7 = Array.from({ length: 7 }, (_, k) => daily.get(daysFromNow(k - 6)) ?? 0);
        const thisWeek = weekStart(today);
        const weekly = new Map<string, number>();
        for (const [d, l] of daily) if (weekStart(d) < thisWeek) weekly.set(weekStart(d), (weekly.get(weekStart(d)) ?? 0) + l);
        const weekKeys = [...weekly.keys()].sort().slice(-6);
        const completedWeeks = weekKeys.map((w) => weekly.get(w) ?? 0);
        const runKmByWeek = new Map<string, number>();
        for (const [d, k] of dailyRunKm) runKmByWeek.set(weekStart(d), (runKmByWeek.get(weekStart(d)) ?? 0) + k);
        const completedRunKmWeeks = weekKeys.map((w) => runKmByWeek.get(w) ?? 0);

        const t = (tol as Json).today ?? {};
        const plan = nextWeek({
          today,
          ctl: lastW.ctl ?? 0,
          atl: lastW.atl ?? 0,
          last7Loads: last7,
          completedWeeks,
          readiness: ready.status,
          toleranceRatio: t.ratio,
          runToleranceKm: t.toleranceKm,
          impactPerKm: t.impactPerKm,
          loadPerHour: runH > 0 ? runLoad / runH : undefined,
          raceDate: race,
          rampPerWeek,
          completedRunKmWeeks,
          longestRun30dKm: longestRun30d(acts, daysFromNow(1)),
        });
        return text({ raceDate: race, readiness: { status: ready.status, flags: ready.flags }, now: { ctl: round(lastW.ctl), atl: round(lastW.atl), form: round((lastW.ctl ?? 0) - (lastW.atl ?? 0)) }, runningTolerance: t, ...plan });
      },
    );

    this.server.tool(
      "predictRace",
      "Predict a trail race finish time from your own recent long runs (75+ min): ITRA effort-km (km + D+/100), Riegel scaling (exponent 1.10), race-day factor, aid-station time. Returns time, range, average speed, margin on the cutoff and how far the race is beyond your longest recent run.",
      {
        km: z.number().describe("Race distance, km"),
        dplus: z.number().describe("Race elevation gain, m"),
        cutoffH: z.number().optional().describe("Max race time, hours"),
        aidStations: z.number().optional(),
        days: z.number().optional().describe("History window, default 120 days"),
      },
      async ({ km: dist, dplus, cutoffH, aidStations, days = 120 }) => {
        const acts: Json[] = await this.icu(`/athlete/${this.aid()}/activities?oldest=${daysFromNow(-days)}&newest=${daysFromNow(0)}`);
        const runs = acts
          .filter((a) => String(a.type).includes("Run") && a.type !== "VirtualRun")
          .map((a) => ({
            date: String(a.start_date_local).slice(0, 10),
            km: (a.distance ?? 0) / 1000,
            dplus: a.total_elevation_gain ?? 0,
            movingSec: a.moving_time ?? 0,
            avgHr: a.average_heartrate,
          }));
        return text(predictRace(runs, { km: dist, dplus, cutoffH, aidStations }));
      },
    );

    this.server.tool(
      "checkPlannedRuns",
      "Single-session spike check on the planned calendar (Frandsen et al., BJSM 2025, 5,205 Garmin runners): each planned run vs the longest run of the 30 days before it (completed runs plus earlier planned runs, assumed done). Over +10% raises overuse-injury rate (x1.64 for +10-30%, x1.52 for +30-100%, x2.28 above). Time-only workouts (treadmill, trail by duration) get km estimated from your typical run speed. Returns per run: km, reference km, ratio, status, max km.",
      {
        days: z.number().min(1).max(120).optional().describe("Days ahead to check, default 28"),
        onlyProblems: z.boolean().optional().describe("Return only runs over +10%"),
      },
      async ({ days = 28, onlyProblems }) => {
        const today = isoDate(new Date());
        const [acts, evs]: Json[][] = await Promise.all([
          this.icu(`/athlete/${this.aid()}/activities?oldest=${daysFromNow(-42)}&newest=${today}`),
          this.icu(`/athlete/${this.aid()}/events?oldest=${today}&newest=${daysFromNow(days)}`),
        ]);
        const speed = typicalRunSpeed(acts);
        const doneIds = new Set(evs.map((e) => e.paired_activity_id).filter(Boolean));
        const done = acts
          .filter(isRun)
          .map((a) => ({ date: String(a.start_date_local).slice(0, 10), km: (a.distance ?? 0) / 1000 }));
        const planned = evs
          .filter((e) => e.category === "WORKOUT" && String(e.type).includes("Run") && !e.paired_activity_id && !doneIds.has(e.id))
          .map((e) => {
            const p = plannedKm(e, speed);
            return { id: e.id, date: String(e.start_date_local).slice(0, 10), name: e.name, km: p.km, estimated: p.estimated || undefined };
          })
          .filter((p) => p.km > 0 && p.date >= today);
        let rows = sessionSpikes(done, planned);
        if (onlyProblems) rows = rows.filter((r) => r.status !== "ok" && r.refKm !== undefined);
        return text({
          typicalPace: pace(speed),
          rule: "No single run more than 10% longer than the longest run of the previous 30 days. Prescribe long runs as duration + D+ range with maxKm as the ceiling.",
          runs: rows.map((r) => clean(r as Json)),
        });
      },
    );

    // ---------- Coach memory (KV) ----------

    const kv = () => (this.env as any).OAUTH_KV as KVNamespace;
    const memKey = () => `coach:v1:${this.aid()}`;
    type Note = { date: string; text: string; tags?: string[] };
    const readNotes = async (): Promise<Note[]> => ((await kv().get(memKey(), "json").catch(() => null)) as Note[] | null) ?? [];

    this.server.tool(
      "coachLog",
      "Coach memory: save a decision, an athlete feedback or a fact to remember across sessions (e.g. 'knee sore after downhill', 'tolerates 80 g/h', 'kept the Brittany week as planned'). Stored server-side, readable by every future session via coachNotes and coachSnapshot.",
      {
        text: z.string().max(500),
        tags: z.array(z.string()).max(5).optional().describe("e.g. injury, nutrition, decision, feedback, race"),
        date: z.string().optional().describe("YYYY-MM-DD, default today"),
      },
      async ({ text: t, tags, date }) => {
        const notes = await readNotes();
        notes.push(clean({ date: date ?? isoDate(new Date()), text: t, tags }) as Note);
        const kept = notes.sort((a, b) => a.date.localeCompare(b.date)).slice(-300);
        await kv().put(memKey(), JSON.stringify(kept));
        return text({ saved: true, total: kept.length });
      },
    );

    this.server.tool(
      "coachNotes",
      "Coach memory: read saved notes (decisions, athlete feedback, injuries, nutrition), newest first.",
      {
        limit: z.number().min(1).max(100).optional().describe("Default 20"),
        tag: z.string().optional(),
        sinceDays: z.number().optional().describe("Only notes from the last N days"),
      },
      async ({ limit = 20, tag, sinceDays }) => {
        let notes = await readNotes();
        if (tag) notes = notes.filter((n) => n.tags?.includes(tag));
        if (sinceDays) notes = notes.filter((n) => n.date >= daysFromNow(-sinceDays));
        return text(notes.reverse().slice(0, limit));
      },
    );

    // ---------- One-call coaching snapshot ----------

    this.server.tool(
      "coachSnapshot",
      "Start here. One call with everything a coach checks: readiness (HRV/RHR/sleep), fitness/fatigue/form, running tolerance and the max distance of the next run, planned vs done over the last 7 days (missed sessions, overshoots > +15%), short nights over 14 days, the next 3 days planned with a single-run spike check, and the latest coach notes.",
      {},
      async () => {
        const today = isoDate(new Date());
        const garmin = this.garmin();
        const ownDay =
          garmin.ready && this.aid() === this.env.INTERVALS_ATHLETE_ID
            ? garmin.days(daysFromNow(-1), today).then((g) => g[g.length - 1]).catch(() => undefined)
            : Promise.resolve(undefined);
        const [wRows, acts, past, next, tol, notes] = await Promise.all([
          this.wellness(daysFromNow(-60), today),
          this.icu(`/athlete/${this.aid()}/activities?oldest=${daysFromNow(-42)}&newest=${today}`) as Promise<Json[]>,
          this.icu(`/athlete/${this.aid()}/events?oldest=${daysFromNow(-7)}&newest=${daysFromNow(-1)}`) as Promise<Json[]>,
          this.icu(`/athlete/${this.aid()}/events?oldest=${today}&newest=${daysFromNow(3)}`) as Promise<Json[]>,
          this.computeTolerance(2, 42).catch(() => ({}) as Json),
          readNotes(),
        ]);
        const sorted = [...wRows].sort((a, b) => String(a.id).localeCompare(String(b.id)));
        const ready = readiness(sorted.map((r) => ({ date: r.id, hrv: r.hrv, restingHR: r.restingHR, sleepSecs: r.sleepSecs, sleepScore: r.sleepScore })));
        const last = sorted.filter((r) => typeof r.ctl === "number").pop() ?? {};

        // Planned vs done, last 7 days.
        const byId = new Map(acts.map((a) => [a.id, a]));
        const compliance = past
          .filter((e) => e.category === "WORKOUT")
          .map((e) => {
            const a = e.paired_activity_id ? byId.get(e.paired_activity_id) : undefined;
            const pl = e.moving_time ?? 0;
            const dn = a?.moving_time ?? 0;
            const pct = a && pl > 0 ? Math.round((dn / pl - 1) * 100) : undefined;
            return clean({
              date: String(e.start_date_local).slice(0, 10),
              name: e.name,
              status: !a ? "missed or not paired" : pct !== undefined && pct > 15 ? "overshoot" : pct !== undefined && pct < -25 ? "shortened" : "done",
              plannedMin: minutes(pl),
              doneMin: a ? minutes(dn) : undefined,
              diffPct: pct,
            });
          });
        const unplanned = acts
          .filter((a) => String(a.start_date_local).slice(0, 10) >= daysFromNow(-7) && !past.some((e) => e.paired_activity_id === a.id))
          .map((a) => clean({ date: String(a.start_date_local).slice(0, 10), name: a.name, type: a.type, min: minutes(a.moving_time) }));

        // Short nights.
        const nights = sorted
          .filter((r) => String(r.id) >= daysFromNow(-14) && typeof r.sleepSecs === "number")
          .map((r) => ({ date: String(r.id), h: r.sleepSecs / 3600 }));
        const short = nights.filter((n) => n.h < 5).map((n) => ({ date: n.date, h: round(n.h, 1), day: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][new Date(`${n.date}T00:00:00Z`).getUTCDay()] }));

        // Next 3 days + single-run check.
        const speed = typicalRunSpeed(acts);
        const done = acts.filter(isRun).map((a) => ({ date: String(a.start_date_local).slice(0, 10), km: (a.distance ?? 0) / 1000 }));
        const plannedRuns = next
          .filter((e) => e.category === "WORKOUT" && String(e.type).includes("Run") && !e.paired_activity_id)
          .map((e) => ({ id: e.id, date: String(e.start_date_local).slice(0, 10), name: e.name, ...plannedKm(e, speed) }))
          .filter((r) => r.km > 0);
        const spikes = sessionSpikes(done, plannedRuns.map((r) => ({ ...r, estimated: r.estimated || undefined })));
        const t = (tol as Json).today ?? {};

        return text({
          date: today,
          readiness: { status: ready.status, flags: ready.flags, hrv: ready.hrv, restingHR: ready.restingHR, sleep: ready.sleep },
          load: { ctl: round(last.ctl), atl: round(last.atl), form: round((last.ctl ?? 0) - (last.atl ?? 0)) },
          garmin: await ownDay.then((g) => g && clean({ date: g.date, hrvStatus: g.hrvStatus, hrvNormal: g.hrvNormal, bodyBattery: g.bodyBattery, stress: g.stress, sleepNeedH: g.sleepNeedH, vo2max: g.vo2max })),
          dataWarning:
            this.aid() === this.env.INTERVALS_ATHLETE_ID &&
            (sorted.slice(-4).every((r) => r.hrv == null) || (acts.length > 0 && !acts.some((a) => typeof a.average_heartrate === "number")))
              ? "Garmin data looks missing: call checkSources before advising"
              : undefined,
          runningTolerance: clean({ ratio: t.ratio, status: t.status, roomRealKmApprox: t.roomRealKmApprox, longestRun30dKm: t.longestRun30dKm, nextRunMaxKm: t.nextRunMaxKm }),
          last7days: { compliance, unplanned },
          shortNights14d: short,
          next3days: next.map((e) => {
            const sp = spikes.find((x) => x.id === e.id);
            return clean({ ...compactEvent(e), km: sp ? sp.km : km(e.distance), kmEstimated: sp?.estimated, spike: sp && sp.status !== "ok" ? sp.status : undefined, maxKm: sp && "maxKm" in sp ? sp.maxKm : undefined });
          }),
          coachNotes: notes.slice(-8).reverse(),
        });
      },
    );

    // ---------- What the watch records every second ----------

    this.server.tool(
      "strideFatigue",
      "Did the legs hold? Compares the first and last third of a run on the same terrain (flat, uphill, downhill): ground contact, vertical ratio, step length, cadence, power, heart rate and walking share, with contact time corrected for speed. Use after long runs and fatigue sessions.",
      { activityId: z.string().describe("Activity id from getRecentActivities, e.g. i123456") },
      async ({ activityId }) => {
        const { get, altitude } = await this.streams(activityId, ["time", "distance", "altitude", "fixed_altitude", "velocity_smooth", "heartrate", "cadence", "watts", "stance_time", "vertical_ratio", "step_length"]);
        const time = get("time");
        if (!time.length) return text({ error: "No second-by-second data for this activity" });
        return text(
          strideFatigue({
            time,
            distance: get("distance"),
            altitude,
            speed: get("velocity_smooth"),
            hr: get("heartrate"),
            cadence: get("cadence"),
            watts: get("watts"),
            stance: get("stance_time"),
            ratio: get("vertical_ratio"),
            step: get("step_length"),
          }),
        );
      },
    );

    this.server.tool(
      "climbBook",
      "Personal climb records without Strava: finds every climb of the recent hilly runs, groups the ones done several times and gives best, first and latest ascent (time, metres climbed per hour, heart rate, power) and whether efficiency improved. Also a way to find hills for sessions. The first call may cover only part of the period: call again to complete it.",
      {
        days: z.number().int().min(7).max(400).optional().describe("Days back, default 120"),
        minTimes: z.number().int().min(1).max(20).optional().describe("Only climbs done at least this many times, default 2; use 1 to discover hills"),
        limit: z.number().int().min(1).max(60).optional().describe("Default 20"),
      },
      async ({ days = 120, minTimes = 2, limit = 20 }) => {
        const acts: Json[] = await this.icu(`/athlete/${this.aid()}/activities?oldest=${daysFromNow(-days)}&newest=${daysFromNow(0)}`);
        const hilly = acts.filter((a) => isRun(a) && (a.total_elevation_gain ?? 0) >= 60 && !a.trainer);
        const cache = (this.env as any).OAUTH_KV as KVNamespace;
        const MAX_FETCH = 15;
        let fetched = 0;
        let pending = 0;
        const all: ClimbRun[] = [];
        for (const a of hilly) {
          const key = `climbs:v1:${this.aid()}:${a.id}`;
          let found = (await cache.get(key, "json").catch(() => null)) as ClimbRun[] | null;
          if (!found) {
            if (fetched >= MAX_FETCH) {
              pending++;
              continue;
            }
            fetched++;
            const s = await this.streams(a.id, ["time", "latlng", "altitude", "fixed_altitude", "heartrate", "watts"]).catch(() => null);
            if (!s) continue;
            const pick = (v: (number | null)[]) => s.index.map((i) => v[i]);
            const time = pick(s.get("time")).map((t) => t ?? 0);
            found = s.points.length > 100 ? climbsOfRun(a.id, String(a.start_date_local).slice(0, 10), s.points, time, pick(s.get("heartrate")), pick(s.get("watts"))) : [];
            await cache.put(key, JSON.stringify(found), { expirationTtl: 400 * 86400 }).catch(() => undefined);
          }
          all.push(...found);
        }
        const book = climbBook(all, minTimes);
        return text({ hillyRuns: hilly.length - pending, pending: pending || undefined, climbs: book.length, book: book.slice(0, limit) });
      },
    );

    this.server.tool(
      "progress",
      "Is the training working? Last block of weeks against the one before: easy pace at a fixed heart rate, ground contact and vertical ratio on easy runs, heart rate drop in one minute, km and D+ per week, longest run, time in zones. Answers 'am I improving' with the athlete's own data.",
      {
        weeks: z.number().int().min(2).max(12).optional().describe("Length of each block, default 4"),
        refHr: z.number().int().min(100).max(180).optional().describe("Heart rate used to compare easy pace, default 140"),
      },
      async ({ weeks = 4, refHr }) => {
        const acts: Json[] = await this.icu(`/athlete/${this.aid()}/activities?oldest=${daysFromNow(-weeks * 14 - 1)}&newest=${daysFromNow(0)}`);
        return text(progressReport(acts, isoDate(new Date()), weeks * 7, refHr));
      },
    );

    // ---------- Courses: from an idea to the watch ----------

    /** Upload under a name, reusing the existing course unless `replace` is set. Old copies are deleted only if this server made them. */
    const saveCourse = async (rw: RideWithGps, name: string, points: Pt[], o: { pin?: boolean; replace?: boolean; note?: string }) => {
      const store = courseStore(this.env);
      const same = (await rw.routes()).filter((r) => courseKey(r.name) === courseKey(name));
      if (same.length && !o.replace) {
        if (o.pin) await rw.pin([same[0].id]);
        return { status: "already in the library", ...same[0], pinned: o.pin || undefined, hint: "Pass replace=true to send a new version" };
      }
      const route = await rw.upload(name, toGpx(name, thin(points)), o.note);
      const state = await store.get();
      state.uploaded[String(route.id)] = name;
      const removed: number[] = [];
      for (const old of same)
        if (state.uploaded[String(old.id)] !== undefined) {
          await rw.remove(old.id);
          delete state.uploaded[String(old.id)];
          removed.push(old.id);
        }
      await store.put(state);
      if (o.pin) await rw.pin([route.id]);
      return clean({
        status: "uploaded",
        id: route.id,
        name,
        km: round(lengthKm(points)),
        dplus: round(elevationGain(points), 0),
        pinned: o.pin || undefined,
        replaced: removed.length ? removed : undefined,
        next: o.pin ? "Pinned: Garmin Connect receives it, then the watch at its next sync" : "In the library: syncCourses pins it when the calendar needs it",
      });
    };

    const findRoute = async (rw: RideWithGps, course: string): Promise<Route> => {
      const all = await rw.routes();
      const hit = all.find((r) => String(r.id) === course || courseKey(r.name) === courseKey(course));
      if (!hit) throw new Error(`No course "${course}". Known: ${all.slice(0, 60).map((r) => r.name).join(", ") || "(none)"}`);
      return hit;
    };

    this.server.tool(
      "listCourses",
      "Courses in the owner's Ride with GPS library, with km, D+ and which ones are pinned (sent to the watch). Give km and/or dplus to rank them by fit with a session, or search to filter by name.",
      {
        search: z.string().optional().describe("Part of the name, e.g. Bures"),
        km: z.number().positive().optional().describe("Wanted distance"),
        dplus: z.number().min(0).optional().describe("Wanted elevation gain, m"),
        limit: z.number().int().min(1).max(200).optional().describe("Default 50"),
      },
      async ({ search, km: wantKm, dplus, limit = 50 }) => {
        const rw = this.rwgps();
        const [all, pinned] = await Promise.all([rw.routes(), rw.pinned()]);
        const pins = new Set(pinned.map((r) => r.id));
        let rows = search ? all.filter((r) => courseKey(r.name).includes(courseKey(search))) : all;
        const gap = (r: Route) =>
          (wantKm ? Math.abs((r.km ?? 0) - wantKm) / wantKm : 0) + (dplus !== undefined ? Math.abs((r.dplus ?? 0) - dplus) / Math.max(100, dplus) : 0);
        if (wantKm || dplus !== undefined) rows = [...rows].sort((a, b) => gap(a) - gap(b));
        return text({
          total: rows.length,
          courses: rows.slice(0, limit).map((r) => clean({ id: r.id, name: r.name, km: r.km, dplus: r.dplus, pinned: pins.has(r.id) || undefined, visibility: r.visibility === "private" ? undefined : r.visibility })),
          hint: rows.length && (wantKm || dplus !== undefined) && gap(rows[0]) > 0.3 ? "Nothing close: use buildCourse to make one" : undefined,
        });
      },
    );

    this.server.tool(
      "uploadCourse",
      "Send one course to the owner's Ride with GPS library, from a GPX or from 'lat,lon,ele' lines (shorter). With pin=true it goes to Garmin Connect and the watch right away; otherwise syncCourses pins it when a session needs it. Name it exactly as in the session title, after the map emoji.",
      {
        name: z.string().min(1).max(40).describe("Short name shown on the watch, e.g. '0901 Bures +10'"),
        content: z.string().min(20).describe("GPX document, or one 'lat,lon,ele' per line"),
        pin: z.boolean().optional().describe("Send to the watch now, default false"),
        replace: z.boolean().optional().describe("Replace the course of the same name, default false"),
      },
      async ({ name, content, pin, replace }) => {
        const rw = this.rwgps();
        return text(await saveCourse(rw, name, parseCourse(content), { pin, replace }));
      },
    );

    this.server.tool(
      "buildCourse",
      "Make a course for a session from ground the runner already knows: take a past run (activityId) or a library course, and repeat its best climb until the wanted D+ is reached, within maxKm. Returns km, D+, the climb used and the other climbs. Preview by default; pass save=true to put it in the library, pin=true to also send it to the watch.",
      {
        name: z.string().min(1).max(40).describe("Short name shown on the watch"),
        activityId: z.string().optional().describe("Past activity to start from, e.g. i123456"),
        course: z.string().optional().describe("Or a library course, by name or id"),
        targetDplus: z.number().min(0).max(5000).optional().describe("Wanted total elevation gain, m"),
        maxKm: z.number().positive().max(120).optional().describe("Distance not to exceed"),
        reps: z.number().int().min(0).max(60).optional().describe("Extra repeats, instead of targetDplus"),
        climbIndex: z.number().int().min(0).optional().describe("Which climb to repeat, from the list returned by the preview"),
        save: z.boolean().optional(),
        pin: z.boolean().optional(),
        replace: z.boolean().optional(),
        gpx: z.boolean().optional().describe("Also return the GPX text, to hand the file over without Ride with GPS"),
      },
      async ({ name, activityId, course, targetDplus, maxKm, reps, climbIndex, save, pin, replace, gpx }) => {
        if (Boolean(activityId) === Boolean(course)) throw new Error("Give activityId or course, not both");
        let base: Pt[];
        if (activityId) {
          base = (await this.streams(activityId, ["latlng", "altitude", "fixed_altitude"])).points;
          if (base.length < 50) throw new Error("No GPS track for this activity");
        } else {
          const rw = this.rwgps();
          base = (await rw.track((await findRoute(rw, course!)).id)).points;
          if (base.length < 2) throw new Error("This course has no track points");
        }
        const built = buildCourse(thin(base, 8), { targetDplus, maxKm, reps, climbIndex });
        const info = clean({
          name,
          km: round(built.km),
          dplus: round(built.dplus, 0),
          base: { km: round(built.baseKm), dplus: round(built.baseDplus, 0) },
          reps: built.reps || undefined,
          climb: built.climb && { atKm: round(built.climb.startKm), m: Math.round(built.climb.m), gain: Math.round(built.climb.gain), grade: round(built.climb.grade) },
          climbs: built.climbs.slice(0, 6).map((c, i) => ({ index: i, atKm: round(c.startKm), m: Math.round(c.m), gain: Math.round(c.gain), grade: round(c.grade) })),
          warning: built.loop
            ? targetDplus !== undefined && built.dplus < targetDplus * 0.9
              ? "D+ target not reached within maxKm"
              : undefined
            : `Not a loop: it ends ${Math.round(built.gapM)} m from the start`,
          gpx: gpx ? toGpx(name, thin(built.points)) : undefined,
        });
        if (!save && !pin) return text({ preview: true, ...info });
        const note = built.reps ? `${built.reps} extra repeats of the ${Math.round(built.climb!.m)} m climb at km ${round(built.climb!.startKm)}` : undefined;
        return text({ ...info, saved: await saveCourse(this.rwgps(), name, built.points, { pin, replace, note }) });
      },
    );

    this.server.tool(
      "planCourse",
      "Draw a new course anywhere, on real paths, from waypoints in order (coordinates from a map or place search, alternate low and high points for climbing). Returns km, D+, climbs and an estimate of the D+ Strava will show. Can run several laps and repeat the best climb to reach a D+ target within maxKm. Preview by default; gpx=true returns the file, save=true stores it, pin=true sends it to the watch. Always check first that the area is open to the public (quarries, military land, hunting days).",
      {
        name: z.string().min(1).max(40).describe("Short name shown on the watch"),
        waypoints: z.array(z.object({ lat: z.number().min(-90).max(90), lon: z.number().min(-180).max(180) })).min(2).max(40),
        loop: z.boolean().optional().describe("Come back to the start, default true"),
        laps: z.number().int().min(1).max(5).optional().describe("Default 1, loops only"),
        targetDplus: z.number().min(0).max(5000).optional().describe("Wanted D+ as measured on the track, m"),
        maxKm: z.number().positive().max(120).optional(),
        reps: z.number().int().min(0).max(60).optional(),
        climbIndex: z.number().int().min(0).optional(),
        gpx: z.boolean().optional(),
        save: z.boolean().optional(),
        pin: z.boolean().optional(),
        replace: z.boolean().optional(),
      },
      async ({ name, waypoints, loop = true, laps = 1, targetDplus, maxKm, reps, climbIndex, gpx, save, pin, replace }) => {
        const lap = await trace(waypoints, { loop });
        const base = loop ? Array.from({ length: laps }, (_, i) => (i ? lap.slice(1) : lap)).flat() : lap;
        const built = buildCourse(base, { targetDplus, maxKm, reps, climbIndex });
        const info = clean({
          name,
          km: round(built.km),
          dplus: round(built.dplus, 0),
          stravaDplusEstimate: Math.round((built.dplus * 1.15) / 10) * 10,
          lap: { km: round(lengthKm(lap)), dplus: round(elevationGain(lap), 0) },
          reps: built.reps || undefined,
          climb: built.climb && { atKm: round(built.climb.startKm), m: Math.round(built.climb.m), gain: Math.round(built.climb.gain), grade: round(built.climb.grade) },
          climbs: built.climbs.slice(0, 8).map((c, i) => ({ index: i, atKm: round(c.startKm), m: Math.round(c.m), gain: Math.round(c.gain), grade: round(c.grade) })),
          warning: targetDplus !== undefined && built.dplus < targetDplus * 0.9 ? "D+ target not reached within maxKm" : undefined,
          gpx: gpx ? toGpx(name, thin(built.points)) : undefined,
        });
        if (!save && !pin) return text({ preview: true, ...info });
        return text({ ...info, saved: await saveCourse(this.rwgps(), name, built.points, { pin, replace }) });
      },
    );

    this.server.tool(
      "syncCourses",
      "Send to the watch the courses of the coming sessions. Reads the calendar, takes the course name after the map emoji in each title, pins the matching library courses (soonest on top) and unpins the ones this server uploaded that are over. Reports courses named in the calendar but missing from the library. Also runs by itself every night.",
      {
        days: z.number().int().min(1).max(30).optional().describe("Days ahead, default 8"),
        tidy: z.boolean().optional().describe("Unpin past courses, default true"),
        dryRun: z.boolean().optional().describe("Report only, change nothing"),
      },
      async ({ days = 8, tidy, dryRun }) => {
        const rw = this.rwgps();
        const evs: Json[] = await this.icu(`/athlete/${this.aid()}/events?oldest=${daysFromNow(0)}&newest=${daysFromNow(days)}`);
        return text(await syncCourses(rw, plannedSessions(evs), courseStore(this.env), { tidy, dryRun }));
      },
    );

    this.server.tool(
      "deleteCourse",
      "Delete a course from the library. Only courses uploaded by this server can be deleted.",
      { course: z.string().describe("Name or id") },
      async ({ course }) => {
        const rw = this.rwgps();
        const store = courseStore(this.env);
        const [route, state] = await Promise.all([findRoute(rw, course), store.get()]);
        if (state.uploaded[String(route.id)] === undefined) throw new Error("This course was not uploaded by this server: delete it on ridewithgps.com");
        await rw.remove(route.id);
        delete state.uploaded[String(route.id)];
        await store.put(state);
        return text({ deleted: route.name });
      },
    );

    // ---------- Garmin, read directly ----------

    const ownerGarmin = () => {
      if (this.aid() !== this.env.INTERVALS_ATHLETE_ID) throw new Error("Direct Garmin data is only available for the owner of this server");
      return this.garmin();
    };

    this.server.tool(
      "garminDays",
      "Daily values straight from Garmin: overnight HRV with Garmin's own status and normal range, sleep stages and score, resting HR, body battery (min, max), stress. More detail than getWellness, and independent from intervals.icu.",
      { days: z.number().int().min(1).max(60).optional().describe("Days back, default 7") },
      async ({ days = 7 }) => {
        const rows = await ownerGarmin().days(daysFromNow(-days), daysFromNow(0));
        return text(rows.map(({ sleepSecs, ...r }) => clean({ ...r, sleepH: round(typeof sleepSecs === "number" ? sleepSecs / 3600 : undefined, 1) })));
      },
    );

    this.server.tool(
      "garminActivities",
      "Activities straight from Garmin with the values Garmin computes itself: training load, aerobic and anaerobic effect, impact load, grade-adjusted pace, body battery change, VO2max. Backup source if intervals.icu has no recent activity.",
      { days: z.number().int().min(1).max(90).optional().describe("Days back, default 14") },
      async ({ days = 14 }) => text(await ownerGarmin().activities(daysFromNow(-days), daysFromNow(0), Math.min(100, days * 3))),
    );

    this.server.tool(
      "garminData",
      `Any other dataset of Garmin's Personal API, as Garmin returns it: ${Object.keys(DATASETS).join(", ")}. Range datasets use from/to, single-day ones use 'to'. activity and activityWorkouts need activityId from garminActivities.`,
      {
        dataset: z.enum(Object.keys(DATASETS) as [GarminDataset, ...GarminDataset[]]),
        from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("YYYY-MM-DD, default 7 days ago"),
        to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("YYYY-MM-DD, default today"),
        activityId: z.string().optional(),
      },
      async ({ dataset, from = daysFromNow(-7), to = daysFromNow(0), activityId }) => {
        const out = JSON.stringify(await ownerGarmin().raw(dataset, from, to, activityId)) ?? "null";
        return { content: [{ type: "text" as const, text: out.length > 60000 ? `${out.slice(0, 60000)}... (cut, ask for a shorter range)` : out }] };
      },
    );

    this.server.tool(
      "checkSources",
      "Health check of every data source: is intervals.icu still delivering recent runs, heart rate and HRV, does the Garmin key work, are courses reaching Ride with GPS. Returns what to do when something is wrong. Use it when data looks empty or old.",
      {},
      async () => {
        const failed = (e: unknown) => ({ status: "error", detail: String(e).slice(0, 200) });
        const actions: string[] = [];
        const icu = async () => {
          const [acts, well]: Json[][] = await Promise.all([
            this.icu(`/athlete/${this.aid()}/activities?oldest=${daysFromNow(-14)}&newest=${daysFromNow(0)}`),
            this.icu(`/athlete/${this.aid()}/wellness?oldest=${daysFromNow(-7)}&newest=${daysFromNow(0)}`),
          ]);
          const day = (x?: Json) => String(x?.start_date_local ?? "").slice(0, 10) || undefined;
          const full = acts.filter((a) => typeof a.moving_time === "number" && typeof a.average_heartrate === "number");
          const lastHrv = well.filter((w) => w.hrv != null).map((w) => String(w.id)).sort().pop();
          const lastRun = full.map(day).sort().pop();
          const ok = Boolean(lastRun) && Boolean(lastHrv && lastHrv >= daysFromNow(-3));
          if (!ok) actions.push("intervals.icu no longer gives complete Garmin data: use garminDays and garminActivities, and check the Garmin link in intervals.icu settings");
          return clean({ status: ok ? "ok" : "incomplete", activities14d: acts.length, withHeartRate: full.length, lastActivity: lastRun, lastHrv });
        };
        const owner = this.aid() === this.env.INTERVALS_ATHLETE_ID;
        const garmin = async () => {
          const g = this.garmin();
          if (!g.ready) return { status: "not set up", role: "backup if intervals.icu has to stop sharing Garmin data" };
          const rows = await g.days(daysFromNow(-3), daysFromNow(0));
          return clean({ status: rows.some((r) => r.hrv !== undefined) ? "ok" : "no recent HRV", lastDay: rows[rows.length - 1]?.date });
        };
        const courses = async () => {
          const rw = new RideWithGps(this.env);
          if (!rw.ready) return { status: "not set up", role: "sends courses to the watch" };
          const [routes, pinned, state] = await Promise.all([rw.routes(), rw.pinned(), courseStore(this.env).get()]);
          const open = routes.filter((r) => r.visibility && r.visibility !== "private").length;
          if (open) actions.push(`${open} Ride with GPS routes are not private although they may start at home: set the default route privacy to private`);
          return clean({ status: "ok", library: routes.length, pinned: pinned.map((r) => r.name), lastSync: state.last });
        };
        const [a, b, c] = await Promise.all([
          icu().catch(failed),
          owner ? garmin().catch(failed) : undefined,
          owner ? courses().catch(failed) : undefined,
        ]);
        return text(clean({ intervals: a, garmin: b, courses: c, actions: actions.length ? actions : undefined }));
      },
    );

    // ---------- Wellness ----------

    this.server.tool(
      "getWellness",
      "Daily recovery: HRV, resting HR, sleep hours/score, weight, fitness (ctl), fatigue (atl), form. Compact by default.",
      {
        days: z.number().optional().describe("Days back, default 7 (ignored if oldest is set)"),
        ...range,
        full: z.boolean().optional().describe("Return raw objects instead of the compact summary"),
      },
      async ({ days = 7, oldest, newest, full }) => {
        const from = oldest ?? daysFromNow(-days);
        const data = await this.wellness(from, newest);
        return text(full ? data : data.map(compactWellness));
      },
    );

    this.server.tool(
      "logWeight",
      "Record body weight (kg) for a day. Shows up in getWellness.",
      {
        weight: z.number().describe("Kilograms, e.g. 103.7"),
        date: z.string().optional().describe("YYYY-MM-DD, default today"),
      },
      async ({ weight, date }) => {
        const day = date ?? isoDate(new Date());
        const data = await this.icu(`/athlete/${this.aid()}/wellness/${day}`, {
          method: "PUT",
          body: JSON.stringify({ id: day, weight }),
        });
        return text(compactWellness(data));
      },
    );

    // ---------- Calendar (planned) ----------

    this.server.tool(
      "listUpcomingEvents",
      "Planned calendar. Compact by default (id, date, type, name, minutes, km, load). Use getEvent for one session's full description.",
      {
        days: z.number().optional().describe("Days ahead, default 14 (ignored if newest is set)"),
        ...range,
        category: z.string().optional().describe("Filter, e.g. WORKOUT, RACE_A, NOTE"),
        withDescription: z.boolean().optional().describe("Include each description (larger)"),
        full: z.boolean().optional().describe("Return raw objects"),
      },
      async ({ days = 14, oldest, newest, category, withDescription, full }) => {
        const from = oldest ?? isoDate(new Date());
        const to = newest ?? daysFromNow(days);
        let data: Json[] = await this.icu(`/athlete/${this.aid()}/events?oldest=${from}&newest=${to}`);
        if (category) data = data.filter((e) => e.category === category);
        return text(full ? data : data.map((e) => compactEvent(e, withDescription)));
      },
    );

    this.server.tool(
      "getEvent",
      "Full details of one planned event (description and structured steps).",
      { eventId: z.number().describe("Event ID from listUpcomingEvents") },
      async ({ eventId }) => {
        const e = await this.icu(`/athlete/${this.aid()}/events/${eventId}`);
        return text({ ...compactEvent(e, true), steps: e.workout_doc?.steps });
      },
    );

    this.server.tool(
      "weeklySummary",
      "Totals per ISO week (Mon-Sun): planned sessions from the calendar and/or completed activities. Run km/hours, other cardio hours, strength sessions, D+, load. Planned runs written as a duration only (treadmill, trail by time) get km estimated from your typical run speed; runKmEstimated says how many planned km are estimates.",
      {
        ...range,
        source: z.enum(["planned", "done", "both"]).optional().describe("Default both"),
      },
      async ({ oldest, newest, source = "both" }) => {
        const from = oldest ?? daysFromNow(-28);
        const to = newest ?? daysFromNow(28);
        const weeks = new Map<string, Json>();
        const bucket = (date: string, kind: "planned" | "done") => {
          const w = weekStart(date);
          if (!weeks.has(w)) weeks.set(w, { week: w });
          const row = weeks.get(w)!;
          row[kind] ??= { runKm: 0, runH: 0, otherH: 0, strength: 0, mobility: 0, dplus: 0, load: 0, sessions: 0 };
          return row[kind];
        };
        let speed = 2.7;
        const add = (b: Json, x: Json, planned = false) => {
          const h = (x.moving_time ?? 0) / 3600;
          b.sessions += 1;
          b.load += x.icu_training_load ?? 0;
          if (x.type === "WeightTraining") {
            // Short WeightTraining entries are mobility/foot-care, not real strength sessions.
            if ((x.moving_time ?? 0) >= 15 * 60) b.strength += 1;
            else b.mobility += 1;
          }
          else if (String(x.type).includes("Run")) {
            if (planned) {
              const p = plannedKm(x, speed);
              b.runKm += p.km;
              if (p.estimated) b.runKmEstimated = (b.runKmEstimated ?? 0) + p.km;
            } else b.runKm += (x.distance ?? 0) / 1000;
            b.runH += h;
          } else b.otherH += h;
          b.dplus += x.total_elevation_gain ?? 0;
        };
        const [ev, act, recent]: (Json[] | undefined)[] = await Promise.all([
          source !== "done" ? this.icu(`/athlete/${this.aid()}/events?oldest=${from}&newest=${to}`) : undefined,
          source !== "planned" ? this.icu(`/athlete/${this.aid()}/activities?oldest=${from}&newest=${to}`) : undefined,
          source !== "done" ? this.icu(`/athlete/${this.aid()}/activities?oldest=${daysFromNow(-42)}&newest=${daysFromNow(0)}`) : undefined,
        ]);
        if (recent) speed = typicalRunSpeed(recent);
        ev?.filter((e) => e.category === "WORKOUT").forEach((e) => add(bucket(e.start_date_local, "planned"), e, true));
        act?.forEach((a) => add(bucket(a.start_date_local, "done"), a));
        const fmt = (b?: Json) =>
          b && {
            ...b,
            runKm: round(b.runKm, 1),
            runH: round(b.runH, 1),
            otherH: round(b.otherH, 1),
            dplus: Math.round(b.dplus) || undefined,
            load: Math.round(b.load),
            mobility: b.mobility || undefined,
            runKmEstimated: b.runKmEstimated ? round(b.runKmEstimated, 1) : undefined,
          };
        const rows = [...weeks.values()]
          .sort((a, b) => a.week.localeCompare(b.week))
          .map((r) => clean({ week: r.week, planned: fmt(r.planned), done: fmt(r.done) }));
        return text(rows);
      },
    );

    this.server.tool(
      "dailyBrief",
      "One-call coaching check-in: today's recovery vs 7-day baseline (HRV, resting HR, sleep), fitness/fatigue/form, last 7 days done, and the next 3 days planned.",
      {},
      async () => {
        const today = isoDate(new Date());
        const [well, acts, evs]: Json[][] = await Promise.all([
          this.wellness(daysFromNow(-7), today),
          this.icu(`/athlete/${this.aid()}/activities?oldest=${daysFromNow(-7)}`),
          this.icu(`/athlete/${this.aid()}/events?oldest=${today}&newest=${daysFromNow(3)}`),
        ]);
        const w = well.map(compactWellness);
        const last = w[w.length - 1] ?? {};
        const prior = w.slice(0, -1);
        const avg = (k: string) => {
          const v = prior.map((x) => x[k]).filter((n) => typeof n === "number");
          return v.length ? round(v.reduce((a, b) => a + b, 0) / v.length, 1) : undefined;
        };
        const baseline = clean({ hrv: avg("hrv"), restingHR: avg("restingHR"), sleepH: avg("sleepH") });
        const flags: string[] = [];
        if (last.hrv && baseline.hrv && last.hrv < baseline.hrv * 0.9) flags.push("HRV >10% below 7-day average");
        if (last.restingHR && baseline.restingHR && last.restingHR > baseline.restingHR + 4)
          flags.push("Resting HR >4 bpm above average");
        if (last.sleepH !== undefined && last.sleepH < 6.5) flags.push("Short sleep (<6.5 h)");
        if (typeof last.form === "number" && last.form < -20) flags.push("Form below -20 (high fatigue)");
        const runs = acts.filter((a) => String(a.type).includes("Run"));
        return text({
          today: last,
          baseline7d: baseline,
          flags,
          last7days: {
            sessions: acts.length,
            runKm: round(runs.reduce((t, a) => t + (a.distance ?? 0), 0) / 1000, 1),
            runH: round(runs.reduce((t, a) => t + (a.moving_time ?? 0), 0) / 3600, 1),
            dplus: Math.round(runs.reduce((t, a) => t + (a.total_elevation_gain ?? 0), 0)),
            load: Math.round(acts.reduce((t, a) => t + (a.icu_training_load ?? 0), 0)),
            activities: acts.map(compactActivity),
          },
          next3days: evs.map((e) => compactEvent(e)),
        });
      },
    );

    this.server.tool(
      "getAthleteSettings",
      "Athlete profile and zones: weight, max/threshold HR, threshold pace, HR and pace zones per sport.",
      { full: z.boolean().optional().describe("Return the raw athlete object") },
      async ({ full }) => {
        const a = await this.icu(`/athlete/${this.aid()}`);
        if (full) return text(a);
        const sports = ((a.sportSettings ?? []) as Json[]).map((s) =>
          clean({
            types: s.types,
            maxHR: s.max_hr,
            lthr: s.lthr,
            restingHR: s.resting_hr ?? a.icu_resting_hr,
            thresholdPace: pace(s.threshold_pace),
            hrZones: s.hr_zones,
            hrZoneNames: s.hr_zone_names,
            paceZones: s.pace_zones,
            paceZoneNames: s.pace_zone_names,
            ftp: s.ftp,
          }),
        );
        return text(clean({ name: a.name, weight: a.icu_weight ?? a.weight, sex: a.sex, sports }));
      },
    );

    // ---------- Writes ----------

    this.server.tool(
      "createWorkout",
      "Add a planned workout to the calendar. intervals.icu parses the description into structured steps and syncs it to Garmin.",
      {
        date: z.string().describe("YYYY-MM-DD"),
        name: z.string(),
        type: z.string().describe("Run, Ride, Swim, Walk, WeightTraining, etc."),
        description: z.string().describe("Structured steps, e.g. '- 10m Z2\\n- 6x800m Z4, 400m Z1 jog\\n- 10m Z2'"),
      },
      async ({ date, name, type, description }) => {
        const data = await this.icu(`/athlete/${this.aid()}/events`, {
          method: "POST",
          body: JSON.stringify({ start_date_local: `${date}T00:00:00`, category: "WORKOUT", type, name, description }),
        });
        return text(compactEvent(data));
      },
    );

    this.server.tool(
      "updateWorkout",
      "Change one planned workout. Only the fields given are modified.",
      {
        eventId: z.number().describe("Event ID from listUpcomingEvents"),
        date: z.string().optional().describe("YYYY-MM-DD"),
        name: z.string().optional(),
        type: z.string().optional(),
        description: z.string().optional(),
      },
      async ({ eventId, ...u }) => {
        const data = await this.icu(`/athlete/${this.aid()}/events/${eventId}`, {
          method: "PUT",
          body: JSON.stringify(this.updateBody(u)),
        });
        return text(compactEvent(data));
      },
    );

    this.server.tool(
      "bulkUpdateWorkouts",
      "Update several planned workouts in one call. Each item may change date, name, type and/or description. Returns per-item status.",
      {
        updates: z
          .array(
            z.object({
              eventId: z.number(),
              date: z.string().optional().describe("YYYY-MM-DD"),
              name: z.string().optional(),
              type: z.string().optional(),
              description: z.string().optional(),
            }),
          )
          .min(1)
          .max(50),
      },
      async ({ updates }) => {
        const results: Json[] = [];
        // Sequential on purpose: gentle on the intervals.icu rate limit.
        for (const { eventId, ...u } of updates) {
          try {
            const data = await this.icu(`/athlete/${this.aid()}/events/${eventId}`, {
              method: "PUT",
              body: JSON.stringify(this.updateBody(u)),
            });
            results.push({ ok: true, ...compactEvent(data) });
          } catch (err) {
            results.push({ ok: false, id: eventId, error: String(err) });
          }
        }
        return text(results);
      },
    );

    this.server.tool(
      "logWellness",
      "Record how the athlete feels for a day (any subset). Scales 1-4 where 1 = best (none/low) and 4 = worst, except mood/motivation where 1 = great. Also weight, sleep quality, kcal eaten, free-text comment.",
      {
        date: z.string().optional().describe("YYYY-MM-DD, default today"),
        weight: z.number().optional(),
        soreness: z.number().int().min(1).max(4).optional(),
        fatigue: z.number().int().min(1).max(4).optional(),
        stress: z.number().int().min(1).max(4).optional(),
        mood: z.number().int().min(1).max(4).optional(),
        motivation: z.number().int().min(1).max(4).optional(),
        injury: z.number().int().min(1).max(4).optional(),
        sleepQuality: z.number().int().min(1).max(4).optional(),
        kcalConsumed: z.number().optional(),
        comments: z.string().optional(),
      },
      async ({ date, ...fields }) => {
        const day = date ?? isoDate(new Date());
        const data = await this.icu(`/athlete/${this.aid()}/wellness/${day}`, {
          method: "PUT",
          body: JSON.stringify(clean({ id: day, ...fields })),
        });
        return text(
          clean({
            ...compactWellness(data),
            soreness: data.soreness,
            fatigue: data.fatigue,
            stress: data.stress,
            mood: data.mood,
            motivation: data.motivation,
            injury: data.injury,
            comments: data.comments,
          }),
        );
      },
    );

    this.server.tool(
      "updateActivity",
      "Annotate a completed activity: rename, add notes, set RPE (1-10) and feel (1 = strong ... 5 = weak).",
      {
        activityId: z.string(),
        name: z.string().optional(),
        description: z.string().optional(),
        rpe: z.number().int().min(1).max(10).optional(),
        feel: z.number().int().min(1).max(5).optional(),
      },
      async ({ activityId, name, description, rpe, feel }) => {
        const data = await this.icu(`/activity/${activityId}`, {
          method: "PUT",
          body: JSON.stringify(clean({ name, description, icu_rpe: rpe, feel })),
        });
        return text(compactActivity(data));
      },
    );

    this.server.tool(
      "createEvents",
      "Create several calendar events in one call: workouts, races (RACE_A/B/C) or notes. Returns per-item status.",
      {
        events: z
          .array(
            z.object({
              date: z.string().describe("YYYY-MM-DD"),
              category: z.enum(["WORKOUT", "RACE_A", "RACE_B", "RACE_C", "NOTE"]).optional().describe("Default WORKOUT"),
              name: z.string(),
              type: z.string().optional().describe("Run, Ride, WeightTraining... (needed for WORKOUT/RACE)"),
              description: z.string().optional(),
              minutes: z.number().optional().describe("Planned duration, for races or notes without steps"),
              km: z.number().optional().describe("Planned distance"),
            }),
          )
          .min(1)
          .max(50),
      },
      async ({ events }) => {
        const results: Json[] = [];
        for (const e of events) {
          try {
            const data = await this.icu(`/athlete/${this.aid()}/events`, {
              method: "POST",
              body: JSON.stringify(
                clean({
                  start_date_local: `${e.date}T00:00:00`,
                  category: e.category ?? "WORKOUT",
                  type: e.type,
                  name: e.name,
                  description: e.description,
                  moving_time: e.minutes ? Math.round(e.minutes * 60) : undefined,
                  distance: e.km ? Math.round(e.km * 1000) : undefined,
                }),
              ),
            });
            results.push({ ok: true, ...compactEvent(data) });
          } catch (err) {
            results.push({ ok: false, name: e.name, date: e.date, error: String(err) });
          }
        }
        return text(results);
      },
    );

    this.server.tool(
      "deleteEvents",
      "Delete several calendar events in one call. Returns per-item status.",
      { eventIds: z.array(z.number()).min(1).max(50) },
      async ({ eventIds }) => {
        const results: Json[] = [];
        for (const id of eventIds) {
          try {
            await this.icu(`/athlete/${this.aid()}/events/${id}`, { method: "DELETE" });
            results.push({ ok: true, id });
          } catch (err) {
            results.push({ ok: false, id, error: String(err) });
          }
        }
        return text(results);
      },
    );

    this.server.tool(
      "deleteEvent",
      "Delete one calendar event (workout, note or race).",
      { eventId: z.number().describe("Event ID from listUpcomingEvents") },
      async ({ eventId }) => {
        const data = await this.icu(`/athlete/${this.aid()}/events/${eventId}`, { method: "DELETE" });
        return text(data);
      },
    );
  }
}

function loginPage(state: string, error: string) {
  return `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Intervals.icu MCP</title>
  <body style="font-family:system-ui;max-width:20rem;margin:4rem auto">
  <h2>Intervals.icu MCP</h2>
  <p style="color:#c00">${error}</p>
  <form method="post">
    <input type="hidden" name="state" value="${state}">
    <input type="password" name="password" placeholder="Password" autofocus
           style="width:100%;padding:.5rem;margin-bottom:.5rem">
    <button style="width:100%;padding:.5rem">Authorize</button>
  </form></body>`;
}

const defaultHandler = {
  async fetch(request: Request, env: any) {
    const url = new URL(request.url);
    if (url.pathname !== "/authorize") return new Response("Not found", { status: 404 });
    const html = { "content-type": "text/html;charset=utf-8" };

    if (request.method === "GET") {
      const info = await env.OAUTH_PROVIDER.parseAuthRequest(request);
      return new Response(loginPage(btoa(JSON.stringify(info)), ""), { headers: html });
    }

    const body = await request.formData();
    const state = String(body.get("state") ?? "");
    if (String(body.get("password")) !== env.MCP_PASSWORD) {
      return new Response(loginPage(state, "Wrong password"), { status: 401, headers: html });
    }

    const info = JSON.parse(atob(state));
    const { redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({
      request: info,
      userId: "owner",
      metadata: {},
      scope: info.scope ?? [],
      props: {},
    });
    return Response.redirect(redirectTo, 302);
  },
};

const provider = new OAuthProvider({
  apiRoute: "/mcp",
  apiHandler: MyMCP.serve("/mcp") as any,
  defaultHandler: defaultHandler as any,
  authorizeEndpoint: "/authorize",
  tokenEndpoint: "/token",
  clientRegistrationEndpoint: "/register",
});

/** Every night: pin the courses of the next days, so the watch has them without asking anyone. */
async function nightlyCourses(env: Env & Secrets) {
  const rw = new RideWithGps(env);
  if (!rw.ready) return;
  const id = env.INTERVALS_ATHLETE_ID;
  const res = await fetch(`${BASE}/athlete/${id}/events?oldest=${daysFromNow(0)}&newest=${daysFromNow(8)}`, {
    headers: { Authorization: `Basic ${btoa(`API_KEY:${env.INTERVALS_API_KEY}`)}` },
  });
  if (!res.ok) throw new Error(`intervals.icu ${res.status}`);
  const report = await syncCourses(rw, plannedSessions((await res.json()) as Json[]), courseStore(env));
  console.log("courses", report.ready.length, "ready,", report.missing.length, "missing,", report.unpinned.length, "unpinned");
}

export default {
  fetch: (request: Request, env: any, ctx: ExecutionContext) => provider.fetch(request, env, ctx),
  scheduled: (_c: ScheduledController, env: any, ctx: ExecutionContext) => ctx.waitUntil(nightlyCourses(env)),
};
