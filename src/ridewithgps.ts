/**
 * Courses to the watch, the official way.
 *
 * Ride with GPS is a Garmin partner: a route pinned there is sent to Garmin Connect, which sends it to the watch.
 * So this server uploads GPX files to the owner's Ride with GPS library and pins the ones the calendar needs next.
 * The Garmin password is never involved. API: https://ridewithgps.com/api
 */
const HOST = "https://ridewithgps.com";
type Json = Record<string, any>;

export type RwgpsSecrets = { RWGPS_API_KEY?: string; RWGPS_AUTH_TOKEN?: string };
export type Route = { id: number; name: string; km?: number; dplus?: number; visibility?: string; lat?: number; lng?: number };

export const SETUP_HINT =
  "Ride with GPS is not set up. The owner creates an API client and an auth token on https://ridewithgps.com/api/api_clients, then stores them as the RWGPS_API_KEY and RWGPS_AUTH_TOKEN secrets in Cloudflare (never in chat).";

const toRoute = (r: Json): Route => ({
  id: r.id,
  name: String(r.name ?? ""),
  km: typeof r.distance === "number" ? Math.round(r.distance / 100) / 10 : undefined,
  dplus: typeof r.elevation_gain === "number" ? Math.round(r.elevation_gain) : undefined,
  visibility: r.visibility,
  lat: r.first_lat,
  lng: r.first_lng,
});

export class RideWithGps {
  private secrets: RwgpsSecrets;
  private wait: (ms: number) => Promise<unknown>;

  constructor(secrets: RwgpsSecrets, wait = (ms: number): Promise<unknown> => new Promise((r) => setTimeout(r, ms))) {
    this.secrets = secrets;
    this.wait = wait;
  }

  get ready() {
    return Boolean(this.secrets.RWGPS_API_KEY && this.secrets.RWGPS_AUTH_TOKEN);
  }

  private async call(path: string, init: RequestInit = {}): Promise<Json> {
    if (!this.ready) throw new Error(SETUP_HINT);
    const res = await fetch(`${HOST}${path}`, {
      ...init,
      headers: {
        Accept: "application/json",
        ...(init.headers as Record<string, string> | undefined),
        "x-rwgps-api-key": this.secrets.RWGPS_API_KEY!,
        "x-rwgps-auth-token": this.secrets.RWGPS_AUTH_TOKEN!,
      },
    });
    const body = await res.text();
    if (!res.ok) throw new Error(`Ride with GPS ${res.status} on ${path.split("?")[0]}: ${body.slice(0, 300)}`);
    try {
      return body ? JSON.parse(body) : {};
    } catch {
      return {};
    }
  }

  async user(): Promise<Json> {
    const d = await this.call("/api/v1/users/current.json");
    return d.user ?? d;
  }

  async routes(): Promise<Route[]> {
    const out: Route[] = [];
    for (let page = 1; page <= 10; page++) {
      const d = await this.call(`/api/v1/routes.json?page=${page}&page_size=200`);
      const rows = (d.routes ?? []) as Json[];
      out.push(...rows.map(toRoute));
      const pages = d.meta?.pagination?.page_count;
      if (typeof pages === "number" ? page >= pages : rows.length < 200) break;
    }
    return out;
  }

  /** Track of one route as [lat, lon, ele]. */
  async track(id: number): Promise<{ route: Route; points: [number, number, number][] }> {
    const d = await this.call(`/api/v1/routes/${id}.json`);
    const r = d.route ?? d;
    const points = ((r.track_points ?? []) as Json[])
      .map((p) => [p.y ?? p.lat, p.x ?? p.lng, p.e ?? p.ele ?? 0] as [number, number, number])
      .filter((p) => typeof p[0] === "number" && typeof p[1] === "number");
    return { route: toRoute(r), points };
  }

  /** Upload a GPX as a new route. The API works in the background, so this waits for the result. */
  async upload(name: string, gpx: string, description?: string): Promise<Route> {
    const form = new FormData();
    form.append("file", new Blob([gpx], { type: "application/gpx+xml" }), `${name.replace(/[^\w.+ -]+/g, "_")}.gpx`);
    form.append("name", name);
    if (description) form.append("description", description);
    let task = (await this.call("/api/v1/routes.json", { method: "POST", body: form })).task as Json | undefined;
    if (!task?.id) throw new Error("Ride with GPS accepted the file but returned no task to follow");
    // Always rebuild the address from the id: the token never follows a link sent back by the server.
    const id = encodeURIComponent(String(task.id));
    for (let i = 0; i < 20 && task?.status !== "completed"; i++) {
      await this.wait(i < 5 ? 1000 : 2000);
      task = (await this.call(`/api/v1/tasks/${id}.json`)).task as Json | undefined;
    }
    if (task?.status !== "completed") throw new Error("Upload still processing: check listCourses in a minute before sending it again");
    const item = ((task.items ?? []) as Json[]).find((x) => String(x.item_type).toLowerCase().includes("route")) ?? task.items?.[0];
    if (!item?.item_id) throw new Error(`Upload refused: ${((task.errors ?? []) as Json[]).map((e) => e.code ?? e.message).join(", ") || "unknown reason"}`);
    return { id: Number(item.item_id), name };
  }

  async pinned(): Promise<Route[]> {
    const d = await this.call("/api/v1/collections/pinned.json");
    return (((d.collection ?? d).routes ?? []) as Json[]).map(toRoute);
  }

  /** Pin routes in the order given: the last one ends up first in the list. */
  async pin(ids: number[]) {
    if (!ids.length) return;
    await this.call("/api/v1/collections/pinned/items.json", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ items: ids.map((id) => ({ type: "route", id })) }),
    });
  }

  async unpin(id: number) {
    await this.call(`/api/v1/collections/pinned/items/route/${id}.json`, { method: "DELETE" });
  }

  async remove(id: number) {
    await this.call(`/api/v1/routes/${id}.json`, { method: "DELETE" });
  }
}

/** "SL 4h · 1130 D+ · 🗺️ 0901 Bures +10" -> "0901 Bures +10". The map emoji marks the course name in a session title. */
export const courseOf = (eventName: unknown): string | undefined => {
  const m = /\u{1F5FA}\uFE0F?\s*([^·|]+)/u.exec(String(eventName ?? ""));
  return m?.[1].trim() || undefined;
};

/** Same course whatever the spelling: accents, case, underscores, "p10" for "+10", file extension. */
export const courseKey = (name: string) =>
  name
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\.(gpx|fit|tcx)$/, "")
    .replace(/[_\s-]p(\d+)\b/g, " +$1")
    .replace(/[^a-z0-9+]+/g, " ")
    .trim();

export type SyncState = { uploaded: Record<string, string>; last?: Json };
export type SyncStore = { get(): Promise<SyncState>; put(s: SyncState): Promise<void> };

/**
 * Pin the courses of the coming sessions, soonest on top, and unpin the ones this server uploaded that are no
 * longer needed. Routes the owner added himself are never unpinned.
 */
export const syncCourses = async (
  rw: RideWithGps,
  events: { date: string; name: string }[],
  store: SyncStore,
  { tidy = true, dryRun = false } = {},
) => {
  const needed: { key: string; name: string; date: string; session: string }[] = [];
  for (const e of [...events].sort((a, b) => a.date.localeCompare(b.date))) {
    const name = courseOf(e.name);
    if (!name) continue;
    const key = courseKey(name);
    if (!needed.some((n) => n.key === key)) needed.push({ key, name, date: e.date, session: e.name });
  }
  const [routes, pinned, state] = await Promise.all([rw.routes(), rw.pinned(), store.get()]);
  const byKey = new Map<string, Route>();
  for (const r of routes) if (!byKey.has(courseKey(r.name))) byKey.set(courseKey(r.name), r);
  const isPinned = new Set(pinned.map((r) => r.id));
  const found = needed.map((n) => ({ ...n, route: byKey.get(n.key) }));
  const keep = new Set(found.flatMap((f) => (f.route ? [f.route.id] : [])));

  const toPin = found.filter((f) => f.route && !isPinned.has(f.route.id));
  const toUnpin = tidy ? pinned.filter((r) => state.uploaded[String(r.id)] !== undefined && !keep.has(r.id)) : [];
  if (!dryRun) {
    await rw.pin(toPin.map((f) => f.route!.id).reverse());
    for (const r of toUnpin) await rw.unpin(r.id);
  }
  const report = {
    dryRun: dryRun || undefined,
    ready: found.filter((f) => f.route).map((f) => ({ date: f.date, course: f.name, km: f.route!.km, dplus: f.route!.dplus, newlyPinned: toPin.includes(f) || undefined })),
    missing: found.filter((f) => !f.route).map((f) => ({ date: f.date, course: f.name, session: f.session })),
    unpinned: toUnpin.map((r) => r.name),
  };
  if (!dryRun) await store.put({ ...state, last: { at: new Date().toISOString(), pinned: toPin.length, missing: report.missing.map((m) => m.course) } });
  return report;
};
