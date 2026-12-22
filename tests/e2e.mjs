/**
 * End to end, offline: runs the bundled worker in Miniflare with fake intervals.icu, Ride with GPS and Garmin,
 * goes through the real OAuth login, then calls the tools over MCP.
 *   npx wrangler deploy --dry-run --outdir dist && node tests/e2e.mjs
 */
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { convertV4MiniflareOptions, Miniflare, Response as MfResponse } from "miniflare";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
const seen = [];
const lib = new Map();
let pins = [];
let nextId = 100;
let withheld = false;
let refuseGarmin = false;
const jwt = `x.${Buffer.from(JSON.stringify({ exp: Date.now() / 1000 + 86400 })).toString("base64url")}.y`;
const json = (d, status = 200) => new MfResponse(d === undefined ? null : JSON.stringify(d), { status, headers: { "content-type": "application/json" } });

// A 600 m climb at 10 %, on an invented line at latitude 0.
const lat = [], lng = [], alt = [];
for (let i = 0; i <= 320; i++) {
  const up = i <= 160;
  lat.push(((up ? i : 320 - i) * 10) / 111195);
  lng.push(up ? 0 : 0.0005);
  alt.push(50 + Math.max(0, Math.min(60, (up ? i : 320 - i) - 100)));
}

const encode = (pts) => {
  let [a, b] = [0, 0];
  const one = (v) => { v = v < 0 ? ~(v << 1) : v << 1; let s = ""; while (v >= 32) { s += String.fromCharCode((32 | (v & 31)) + 63); v >>= 5; } return s + String.fromCharCode(v + 63); };
  return pts.map(([x, y]) => { const [p, q] = [Math.round(x * 1e6), Math.round(y * 1e6)]; const s = one(p - a) + one(q - b); [a, b] = [p, q]; return s; }).join("");
};

async function outbound(req) {
  const u = new URL(req.url);
  const p = u.pathname;
  seen.push(`${req.method} ${u.host}${p}`);
  if (u.host === "intervals.icu") {
    assert.ok(req.headers.get("authorization")?.startsWith("Basic "));
    if (p.endsWith("/events"))
      return json([
        { id: 1, category: "WORKOUT", type: "Run", name: "SL 3h · 🗺️ Ocean +8", start_date_local: `${day(2)}T00:00:00`, moving_time: 10800 },
        { id: 2, category: "WORKOUT", type: "Run", name: "EF 30' · 🗺️ Nowhere", start_date_local: `${day(3)}T00:00:00`, moving_time: 1800 },
        { id: 3, category: "NOTE", name: "🗺️ Not a session", start_date_local: `${day(3)}T00:00:00` },
      ]);
    if (p.includes("/streams")) {
      const n = lat.length;
      const all = { time: lat.map((_, i) => i * 4), distance: lat.map((_, i) => i * 10), velocity_smooth: Array(n).fill(2.5), heartrate: Array(n).fill(150), cadence: Array(n).fill(80), watts: Array(n).fill(300), stance_time: Array(n).fill(280), vertical_ratio: Array(n).fill(8), step_length: Array(n).fill(950), altitude: alt };
      const want = u.searchParams.get("types").split(",");
      return json([...(want.includes("latlng") ? [{ type: "latlng", data: lat, data2: lng }] : []), ...Object.entries(all).filter(([k]) => want.includes(k)).map(([type, data]) => ({ type, data }))]);
    }
    if (p.endsWith("/activities")) return json(withheld ? [{ id: "i9", start_date_local: `${day(-1)}T08:00:00` }] : [{ id: "i9", type: "Run", start_date_local: `${day(-1)}T08:00:00`, moving_time: 3600, distance: 10000, total_elevation_gain: 120, average_heartrate: 140, average_speed: 2.8 }]);
    if (p.endsWith("/wellness")) return json([-3, -2, -1, 0].map((n) => ({ id: day(n), ctl: 50, atl: 55, hrv: withheld ? null : 60, sleepSecs: withheld ? null : 25200 })));
  }
  if (u.host === "ridewithgps.com") {
    assert.equal(req.headers.get("x-rwgps-api-key"), "rk");
    assert.equal(req.headers.get("x-rwgps-auth-token"), "rt");
    if (p === "/api/v1/users/current.json") return json({ user: { id: 1 } });
    if (p === "/api/v1/routes.json" && req.method === "GET") return json({ routes: [...lib.values()].map(({ gpx, ...r }) => r), meta: { pagination: { page_count: 1 } } });
    if (p === "/api/v1/routes.json") {
      const f = await req.formData();
      const gpx = await f.get("file").text();
      assert.ok(gpx.startsWith("<?xml") && !gpx.includes("<time>"));
      const id = nextId++;
      lib.set(id, { id, name: f.get("name"), distance: 15000, elevation_gain: 500, visibility: "private", gpx });
      return json({ task: { id: `t${id}`, status: "pending", url: "https://evil.example/steal" } }, 202);
    }
    if (p.startsWith("/api/v1/tasks/")) return json({ task: { id: "t", status: "completed", items: [{ item_type: "route", item_id: Number(p.match(/t(\d+)/)[1]) }], errors: [] } });
    if (p === "/api/v1/collections/pinned.json") return json({ collection: { routes: pins.map((i) => lib.get(i)).filter(Boolean) } });
    if (p === "/api/v1/collections/pinned/items.json") {
      for (const i of (await req.json()).items) if (!pins.includes(i.id)) pins.unshift(i.id);
      return json(undefined, 204);
    }
    if (req.method === "DELETE" && p.includes("/pinned/items/route/")) return (pins = pins.filter((i) => !p.endsWith(`/${i}.json`))), json(undefined, 204);
    if (req.method === "DELETE") return lib.delete(Number(p.match(/routes\/(\d+)/)[1])), json(undefined, 204);
    const one = lib.get(Number(p.match(/routes\/(\d+)/)?.[1]));
    if (one) return json({ route: { ...one, track_points: lat.map((y, i) => ({ y, x: lng[i], e: alt[i] })) } });
  }
  if (u.host === "personal.connectapi.garmin.com") {
    if (p.endsWith("/token")) return refuseGarmin ? new MfResponse("no", { status: 401 }) : (assert.equal(req.headers.get("authorization"), "ApiKey gk"), new MfResponse(jwt));
    assert.equal(req.headers.get("authorization"), `Bearer ${jwt}`);
    if (p.includes("/hrv/daily/")) return json({ hrvSummaries: [-1, 0].map((n) => ({ calendarDate: day(n), lastNightAvg: 58, weeklyAvg: 57, status: "BALANCED", baseline: { balancedLow: 50, balancedUpper: 70 } })) });
    if (p.includes("dailySleepSummaries")) return json([{ calendarDate: day(0), sleepTimeSeconds: 27000, deepSleepSeconds: 3600, sleepScores: { overall: { value: 81 } } }]);
    if (p.includes("dailysummaries")) return json({ data: [{ calendarDate: day(0), heartRate: { restingValue: 47 }, bodyBattery: { minValue: 20, maxValue: 90 }, stress: { avgLevel: 25 } }] });
    if (p.includes("/maxmet/")) return json([{ generic: { calendarDate: day(0), vo2MaxValue: 53 } }]);
    if (p.includes("/weight/range/")) return json({ dailyWeightSummaries: [{ summaryDate: day(0), latestWeight: { weight: 102700, bodyFat: 17.2 } }] });
    if (p.includes("/fitnessage/")) return json({ fitnessAge: 25 });
    if (p.includes("/activities/search/")) return json([{ activityId: 5, startTimeLocal: `${day(-1)} 08:00:00`, activityType: { typeKey: "trail_running" }, distance: 12000, duration: 4800, averageSpeed: 2.5, averageHR: 150, activityTrainingLoad: 180.4, impactLoad: 14.2 }]);
  }
  if (u.host === "valhalla1.openstreetmap.de") {
    const { locations: l } = await req.json();
    assert.ok(l.length <= 10);
    // Straight legs, 60 m higher at every other waypoint.
    return json({ trip: { legs: l.slice(1).map((b, i) => ({ shape: encode([[l[i].lat, l[i].lon], [b.lat, b.lon]]), elevation: i % 2 ? [110, 80, 50] : [50, 80, 110] })) } });
  }
  return json({ error: `unexpected ${req.method} ${req.url}` }, 500);
}

const start = (secrets) =>
  new Miniflare(convertV4MiniflareOptions({
    modules: true,
    scriptPath: "dist/index.js",
    compatibilityDate: "2026-07-02",
    compatibilityFlags: ["nodejs_compat"],
    kvNamespaces: ["OAUTH_KV"],
    durableObjects: { MCP_OBJECT: { className: "MyMCP", useSQLite: true } },
    bindings: { INTERVALS_API_KEY: "ik", INTERVALS_ATHLETE_ID: "i1", MCP_PASSWORD: "pw", ATHLETES: '{"hugo":"i2"}', ...secrets },
    outboundService: outbound,
  }));

async function connect(mf) {
  const base = String(await mf.ready).replace(/\/$/, "");
  const redirect = "http://localhost/cb";
  const reg = await (await fetch(`${base}/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: [redirect], client_name: "t", token_endpoint_auth_method: "none" }) })).json();
  const verifier = randomBytes(32).toString("base64url");
  const q = new URLSearchParams({ response_type: "code", client_id: reg.client_id, redirect_uri: redirect, state: "s", code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256" });
  const page = await (await fetch(`${base}/authorize?${q}`)).text();
  const state = page.match(/name="state" value="([^"]+)"/)[1];
  const bad = await fetch(`${base}/authorize`, { method: "POST", body: new URLSearchParams({ state, password: "nope" }), redirect: "manual" });
  assert.equal(bad.status, 401);
  const ok = await fetch(`${base}/authorize`, { method: "POST", body: new URLSearchParams({ state, password: "pw" }), redirect: "manual" });
  const code = new URL(ok.headers.get("location")).searchParams.get("code");
  const tok = await (await fetch(`${base}/token`, { method: "POST", body: new URLSearchParams({ grant_type: "authorization_code", code, client_id: reg.client_id, redirect_uri: redirect, code_verifier: verifier }) })).json();
  assert.equal((await fetch(`${base}/mcp`, { method: "POST" })).status, 401);
  const client = new Client({ name: "t", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${tok.access_token}` } } }));
  const call = async (name, args = {}) => {
    const r = await client.callTool({ name, arguments: args });
    return r.isError ? { error: r.content[0].text } : JSON.parse(r.content[0].text);
  };
  return { client, call };
}

const step = (m) => console.log(`ok  ${m}`);

// 1. Without the new secrets, nothing changes for an existing install.
{
  const mf = start({});
  const { client, call } = await connect(mf);
  const names = (await client.listTools()).tools.map((t) => t.name);
  for (const n of ["coachSnapshot", "createWorkout", "listCourses", "uploadCourse", "buildCourse", "planCourse", "syncCourses", "deleteCourse", "garminDays", "garminActivities", "garminData", "strideFatigue", "climbBook", "progress", "checkSources"]) assert.ok(names.includes(n), n);
  assert.equal((await call("getWellness", { days: 3 })).length, 4);
  assert.match((await call("syncCourses")).error, /not set up/);
  assert.match((await call("garminDays")).error, /not set up/);
  const s = await call("checkSources");
  assert.deepEqual([s.intervals.status, s.garmin.status, s.courses.status], ["ok", "not set up", "not set up"]);
  const b = await call("buildCourse", { name: "Ocean +8", activityId: "i9", targetDplus: 500, gpx: true });
  assert.ok(b.preview && b.gpx.startsWith("<?xml") && Math.abs(b.dplus - 500) < 45, JSON.stringify({ ...b, gpx: undefined }));
  const zigzag = Array.from({ length: 12 }, (_, i) => ({ lat: i % 2 ? 0.006 : 0, lon: i * 0.002 }));
  const plan = await call("planCourse", { name: "New", waypoints: zigzag, gpx: true });
  assert.ok(plan.preview && plan.dplus > 250 && plan.km > 8 && plan.climbs[0].grade > 7 && plan.gpx.includes("<trkpt"), JSON.stringify({ ...plan, gpx: undefined }));
  assert.ok((await call("strideFatigue", { activityId: "i9" })).error);
  assert.equal((await call("climbBook", { minTimes: 1 })).climbs, 1);
  const before = seen.length;
  assert.equal((await call("climbBook", { minTimes: 1 })).climbs, 1);
  assert.ok(!seen.slice(before).some((x) => x.includes("streams")), "climbs come from the cache the second time");
  assert.match((await call("progress")).verdict, /not enough/);
  const snap = await call("coachSnapshot");
  assert.ok(snap.readiness && !snap.garmin && !snap.dataWarning, JSON.stringify(snap).slice(0, 300));
  assert.ok(!seen.some((x) => x.includes("ridewithgps") || x.includes("garmin.com")));
  const w = await mf.getWorker();
  assert.equal((await w.scheduled({ cron: "40 2 * * *" })).outcome, "ok");
  await client.close();
  await mf.dispose();
  step(`no secrets: ${names.length} tools, old ones unchanged, clear setup messages, nightly job idle`);
}

// 2. With the secrets.
{
  const mf = start({ RWGPS_API_KEY: "rk", RWGPS_AUTH_TOKEN: "rt", GARMIN_PERSONAL_API_KEY: "gk" });
  const { client, call } = await connect(mf);
  const made = await call("buildCourse", { name: "Ocean +8", activityId: "i9", targetDplus: 500, save: true });
  assert.equal(made.saved.status, "uploaded", JSON.stringify(made));
  assert.ok(!seen.some((x) => x.includes("evil")));
  assert.equal((await call("uploadCourse", { name: "Ocean_p8", content: lat.map((y, i) => `${y},${lng[i]},${alt[i]}`).join("\n") })).status, "already in the library");
  assert.equal((await call("uploadCourse", { name: "Spare", content: lat.map((y, i) => `${y},${lng[i]},${alt[i]}`).join("\n"), pin: true })).status, "uploaded");
  assert.equal(pins.length, 1);
  step("build from a past run, upload, no duplicate, pin");

  const dry = await call("syncCourses", { dryRun: true });
  assert.deepEqual([dry.ready.length, dry.missing[0].course, dry.unpinned[0]], [1, "Nowhere", "Spare"]);
  assert.equal(pins.length, 1);
  const w = await mf.getWorker();
  assert.equal((await w.scheduled({ cron: "40 2 * * *" })).outcome, "ok");
  await new Promise((r) => setTimeout(r, 500));
  assert.deepEqual(pins.map((i) => lib.get(i).name), ["Ocean +8"]);
  step("nightly job pins the next course and unpins the finished one");

  const again = await call("buildCourse", { name: "Ocean +8", course: "ocean +8", reps: 2, pin: true, replace: true });
  assert.equal(again.saved.replaced.length, 1);
  assert.equal([...lib.values()].filter((r) => r.name === "Ocean +8").length, 1);
  assert.equal((await call("listCourses", { km: 15 })).courses.length, 2);
  lib.set(7, { id: 7, name: "His own", visibility: "public" });
  assert.match((await call("deleteCourse", { course: "His own" })).error, /not uploaded by this server/);
  assert.equal((await call("deleteCourse", { course: "Spare" })).deleted, "Spare");
  assert.match((await call("syncCourses", { athlete: "hugo" })).error, /only available for the owner/);
  assert.match((await call("garminDays", { athlete: "hugo" })).error, /only available for the owner/);
  step("replace, list, delete only its own, closed to coached athletes");

  assert.equal((await call("garminDays", { days: 2 })).at(-1).hrvStatus, "BALANCED");
  assert.equal((await call("garminActivities"))[0].impactLoad, 14.2);
  const last = (await call("garminDays", { days: 2 })).at(-1);
  assert.deepEqual([last.vo2max, last.weightKg, last.bodyFatPct], [53, 102.7, 17.2]);
  assert.equal((await call("garminData", { dataset: "fitnessAge" })).fitnessAge, 25);
  assert.match((await call("garminData", { dataset: "activity" })).error, /activityId/);
  assert.equal((await call("coachSnapshot")).garmin.hrvStatus, "BALANCED");
  withheld = true;
  const well = await call("getWellness", { days: 3 });
  assert.deepEqual([well.at(-1).hrv, well.at(-1).sleepH, well.at(-1).ctl], [58, 7.5, 50]);
  const s = await call("checkSources");
  assert.equal(s.intervals.status, "incomplete");
  assert.equal(s.garmin.status, "ok");
  assert.ok(s.actions.some((a) => a.includes("not private")));
  step("intervals.icu withholds Garmin data: HRV and sleep still come through");
  await client.close();
  await mf.dispose();
}

// 3. An expired Garmin key must not break anything else.
{
  refuseGarmin = true;
  const mf = start({ GARMIN_PERSONAL_API_KEY: "gk" });
  const { client, call } = await connect(mf);
  assert.equal((await call("getWellness", { days: 3 })).length, 4);
  assert.match((await call("garminDays")).error, /expired/);
  await client.close();
  await mf.dispose();
  step("expired Garmin key: other tools keep working");
}
process.exit(0);
