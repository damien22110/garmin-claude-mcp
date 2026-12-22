/**
 * New ground: trace a course on real paths between waypoints, anywhere, with its elevation profile.
 * Routing and elevation come from the public Valhalla server of OpenStreetMap Germany (FOSSGIS). No key, light use.
 */
import { dist, type Pt } from "./courses.ts";

const HOST = "https://valhalla1.openstreetmap.de/route";
const STEP = 30;
const MAX_POINTS = 10;
export type Waypoint = { lat: number; lon: number };

/** Google polyline with 6 decimals. */
export const decode = (s: string): [number, number][] => {
  const out: [number, number][] = [];
  let i = 0;
  let lat = 0;
  let lon = 0;
  const next = () => {
    let r = 0;
    let shift = 0;
    let b: number;
    do {
      b = s.charCodeAt(i++) - 63;
      r |= (b & 31) << shift;
      shift += 5;
    } while (b >= 32 && i < s.length);
    return r & 1 ? ~(r >> 1) : r >> 1;
  };
  while (i < s.length) {
    lat += next();
    lon += next();
    out.push([lat / 1e6, lon / 1e6]);
  }
  return out;
};

/** One leg as points every 15 m at most, each with its elevation. */
export const legPoints = (shape: string, elevation: number[]): Pt[] => {
  const p = decode(shape).map(([la, lo]) => [la, lo, 0] as Pt);
  if (p.length < 2) return p;
  const dense: { q: Pt; d: number }[] = [];
  let d = 0;
  for (let i = 1; i < p.length; i++) {
    const [a, b] = [p[i - 1], p[i]];
    const s = dist(a, b);
    const n = Math.max(1, Math.ceil(s / 15));
    for (let k = 0; k < n; k++) dense.push({ q: [a[0] + ((b[0] - a[0]) * k) / n, a[1] + ((b[1] - a[1]) * k) / n, 0], d: d + (s * k) / n });
    d += s;
  }
  dense.push({ q: p[p.length - 1], d });
  return dense.map(({ q, d: at }) => {
    if (elevation.length < 2 || !d) return [q[0], q[1], elevation[0] ?? 0];
    const x = (at / d) * (elevation.length - 1);
    const i = Math.min(Math.floor(x), elevation.length - 2);
    return [q[0], q[1], elevation[i] + (elevation[i + 1] - elevation[i]) * (x - i)];
  });
};

/** Glue legs, dropping short dead ends (out and back under 250 m) left around a waypoint beside the path. */
export const joinLegs = (legs: Pt[][]): Pt[] => {
  let out = [...(legs[0] ?? [])];
  for (const g of legs.slice(1)) {
    let best: [number, number, number] | undefined;
    for (let i = out.length - 1, d = 0; i >= 0 && d <= 250; i--) {
      if (i < out.length - 1) d += dist(out[i], out[i + 1]);
      for (let j = 0, e = 0; j < g.length && e <= 250; j++) {
        if (j) e += dist(g[j - 1], g[j]);
        if (Math.abs(d - e) < 25 && dist(out[i], g[j]) < 6 && (!best || d + e > best[2])) best = [i, j, d + e];
      }
    }
    // Still overlapping at the limit: a real out and back, wanted, so it stays whole.
    if (best && best[2] > 10 && best[2] < 460) out = [...out.slice(0, best[0] + 1), ...g.slice(best[1] + 1)];
    else out.push(...g.slice(1));
  }
  return out;
};

/** Route through the waypoints in order. Long lists are sent in several requests that share their end point. */
export const trace = async (points: Waypoint[], { loop = true } = {}): Promise<Pt[]> => {
  if (points.length < 2) throw new Error("At least two waypoints are needed");
  const all = loop && dist([points[0].lat, points[0].lon, 0], [points[points.length - 1].lat, points[points.length - 1].lon, 0]) > 30 ? [...points, points[0]] : points;
  const legs: Pt[][] = [];
  for (let i = 0; i < all.length - 1; i += MAX_POINTS - 1) {
    const body = {
      locations: all.slice(i, i + MAX_POINTS).map((p) => ({ lat: p.lat, lon: p.lon })),
      costing: "pedestrian",
      costing_options: { pedestrian: { max_hiking_difficulty: 3, use_tracks: 1, use_hills: 1, walkway_factor: 0.7 } },
      elevation_interval: STEP,
      directions_type: "none",
    };
    const res = await fetch(HOST, { method: "POST", headers: { "Content-Type": "application/json", "User-Agent": "garmin-claude-mcp (personal training server)" }, body: JSON.stringify(body) });
    const text = await res.text();
    if (!res.ok) throw new Error(`Routing ${res.status}: ${text.slice(0, 200)}`);
    for (const leg of (JSON.parse(text).trip?.legs ?? []) as { shape: string; elevation?: number[] }[]) legs.push(legPoints(leg.shape, leg.elevation ?? []));
  }
  if (!legs.length) throw new Error("No path found between these waypoints");
  return joinLegs(legs);
};
