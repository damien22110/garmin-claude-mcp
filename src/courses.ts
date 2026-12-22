/**
 * Course geometry: parse a track, measure it, find its climbs, and repeat a climb to reach a D+ target.
 * Pure functions, no network. Coordinates are [lat, lon, elevation in metres].
 */
export type Pt = [number, number, number];

export type Climb = { from: number; to: number; m: number; gain: number; grade: number; startKm: number };

const RAD = Math.PI / 180;
export const dist = (a: Pt, b: Pt) =>
  6371000 * Math.hypot((b[1] - a[1]) * RAD * Math.cos(((a[0] + b[0]) / 2) * RAD), (b[0] - a[0]) * RAD);

export const cumulative = (p: Pt[]) => {
  const c = [0];
  for (let i = 1; i < p.length; i++) c.push(c[i - 1] + dist(p[i - 1], p[i]));
  return c;
};
export const lengthKm = (p: Pt[]) => (p.length > 1 ? cumulative(p)[p.length - 1] / 1000 : 0);

/** Light 5-point smoothing of elevation, enough to remove barometer noise. */
const smooth = (p: Pt[]) =>
  p.map((_, i) => {
    const w = p.slice(Math.max(0, i - 2), i + 3);
    return w.reduce((s, q) => s + q[2], 0) / w.length;
  });

/** Elevation gain, ignoring wiggles below `step` metres. */
export const elevationGain = (p: Pt[], step = 3) => {
  if (!p.length) return 0;
  const e = smooth(p);
  let gain = 0;
  let ref = e[0];
  for (const a of e) {
    if (a - ref >= step) {
      gain += a - ref;
      ref = a;
    } else if (ref - a >= step) ref = a;
  }
  return gain;
};

const valid = (lat: number, lon: number) =>
  Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180;

/** Read a GPX document, or plain "lat,lon,ele" lines (shorter, handy for long courses). */
export const parseCourse = (src: string): Pt[] => {
  const out: Pt[] = [];
  if (/<gpx[\s>]/i.test(src)) {
    const tag = /<trkpt[\s>]/i.test(src) ? "trkpt" : "rtept";
    const re = new RegExp(`<${tag}\\b([^>]*?)(?:/>|>([\\s\\S]*?)</${tag}>)`, "gi");
    for (const m of src.matchAll(re)) {
      const lat = Number(/\blat\s*=\s*["']([^"']+)/i.exec(m[1])?.[1]);
      const lon = Number(/\blon\s*=\s*["']([^"']+)/i.exec(m[1])?.[1]);
      const ele = Number(/<ele>\s*([-\d.]+)/i.exec(m[2] ?? "")?.[1] ?? 0);
      if (valid(lat, lon)) out.push([lat, lon, Number.isFinite(ele) ? ele : 0]);
    }
  } else {
    for (const line of src.split(/[\n;]+/)) {
      const [lat, lon, ele] = line.split(",").map((x) => Number(x.trim() || NaN));
      if (valid(lat, lon)) out.push([lat, lon, Number.isFinite(ele) ? ele : 0]);
    }
  }
  if (out.length < 2) throw new Error("No usable track: send a GPX file, or one 'lat,lon,ele' per line");
  return out;
};

const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** Keep one point every `min` metres (first and last always kept): lighter file, same line. */
export const thin = (p: Pt[], min = 12): Pt[] => {
  if (p.length < 3) return p;
  const out = [p[0]];
  for (const q of p.slice(1, -1)) if (dist(out[out.length - 1], q) >= min) out.push(q);
  out.push(p[p.length - 1]);
  return out;
};

/** GPX without timestamps, so planners read it as a route to follow and not as a past activity. */
export const toGpx = (name: string, p: Pt[]) =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="garmin-claude-mcp" xmlns="http://www.topografix.com/GPX/1/1">\n<trk><name>${xml(name)}</name><trkseg>\n${p
    .map((q) => `<trkpt lat="${q[0].toFixed(6)}" lon="${q[1].toFixed(6)}"><ele>${q[2].toFixed(1)}</ele></trkpt>`)
    .join("\n")}\n</trkseg></trk></gpx>\n`;

/** Climbs worth repeating: at least `minGain` m, `minGrade` %, 150 m to `maxM` long. Best gain first. */
export const findClimbs = (p: Pt[], { minGain = 12, minGrade = 3.5, maxM = 1500 } = {}): Climb[] => {
  const e = smooth(p);
  const c = cumulative(p);
  // Turning points of the profile, with 5 m of hysteresis.
  const turns: number[] = [0];
  let lo = 0;
  let hi = 0;
  let dir = 0;
  for (let i = 1; i < e.length; i++) {
    if (e[i] > e[hi]) hi = i;
    if (e[i] < e[lo]) lo = i;
    if (dir >= 0 && e[hi] - e[i] >= 5) {
      turns.push(hi);
      dir = -1;
      lo = i;
      hi = i;
    } else if (dir <= 0 && e[i] - e[lo] >= 5) {
      turns.push(lo);
      dir = 1;
      hi = i;
      lo = i;
    }
  }
  turns.push(dir > 0 ? hi : e.length - 1);
  const climbs: Climb[] = [];
  for (let k = 1; k < turns.length; k++) {
    let [a, b] = [turns[k - 1], turns[k]];
    if (e[b] - e[a] < minGain) continue;
    // Trim flat approaches and flat tops: they add distance, not D+.
    const total = e[b] - e[a];
    while (a < b && e[a] - e[turns[k - 1]] < total * 0.04) a++;
    while (b > a && e[turns[k]] - e[b] < total * 0.04) b--;
    // Too long: keep the steepest window of maxM.
    if (c[b] - c[a] > maxM) {
      let best = [a, b, -1];
      for (let i = a, j = a; i < b; i++) {
        while (j < b && c[j + 1] - c[i] <= maxM) j++;
        if (e[j] - e[i] > best[2]) best = [i, j, e[j] - e[i]];
      }
      [a, b] = best;
    }
    const m = c[b] - c[a];
    const gain = e[b] - e[a];
    const grade = m > 0 ? (gain / m) * 100 : 0;
    if (m >= 150 && gain >= minGain && grade >= minGrade) climbs.push({ from: a, to: b, m, gain, grade, startKm: c[a] / 1000 });
  }
  return climbs.sort((x, y) => y.gain - x.gain);
};

/** Insert `n` extra down-and-up repeats once the top of the climb is reached. The rest of the loop is unchanged. */
export const repeatClimb = (p: Pt[], climb: Climb, n: number): Pt[] => {
  const up = p.slice(climb.from, climb.to + 1);
  const down = [...up].reverse();
  const out = p.slice(0, climb.to + 1);
  for (let i = 0; i < n; i++) out.push(...down.slice(1), ...up.slice(1));
  return [...out, ...p.slice(climb.to + 1)];
};

/** Bring the track back to its start when it nearly closes; say so when it does not. */
export const closeLoop = (p: Pt[], maxGap = 400): { points: Pt[]; loop: boolean; gapM: number } => {
  const gapM = dist(p[0], p[p.length - 1]);
  if (gapM <= 20) return { points: p, loop: true, gapM };
  if (gapM <= maxGap) return { points: [...p, p[0]], loop: true, gapM };
  return { points: p, loop: false, gapM };
};

export type BuildOptions = { targetDplus?: number; maxKm?: number; reps?: number; climbIndex?: number };

/** Turn a base track into a session course: same loop, plus enough repeats of one climb to reach the D+ target. */
export const buildCourse = (base: Pt[], o: BuildOptions = {}) => {
  const { points, loop, gapM } = closeLoop(base);
  const baseKm = lengthKm(points);
  const baseGain = elevationGain(points);
  const climbs = findClimbs(points);
  const wanted = o.reps ?? (o.targetDplus !== undefined ? Math.max(0, o.targetDplus - baseGain) : 0);
  let climb: Climb | undefined;
  let reps = 0;
  if (wanted > 0) {
    if (!climbs.length) throw new Error("No climb long or steep enough to repeat on this track");
    if (o.climbIndex !== undefined) {
      climb = climbs[o.climbIndex];
      if (!climb) throw new Error(`climbIndex must be 0 to ${climbs.length - 1}`);
    } else {
      // Fewest metres per metre climbed, but not a tiny bump repeated 40 times.
      const usable = climbs.filter((c) => c.gain >= Math.min(25, climbs[0].gain));
      climb = usable.reduce((a, b) => (b.grade * Math.sqrt(b.gain) > a.grade * Math.sqrt(a.gain) ? b : a));
    }
    if (o.reps !== undefined) reps = o.reps;
    else {
      // Measured gain per repeat is a bit under the raw height difference, because of smoothing.
      const perRep = (elevationGain(repeatClimb(points, climb, 4)) - baseGain) / 4;
      reps = Math.round(wanted / Math.max(1, perRep));
    }
    if (o.maxKm !== undefined) reps = Math.min(reps, Math.max(0, Math.floor(((o.maxKm - baseKm) * 1000) / (2 * climb.m))));
    reps = Math.min(reps, 60);
  }
  const out = climb && reps ? repeatClimb(points, climb, reps) : points;
  return {
    points: out,
    km: lengthKm(out),
    dplus: elevationGain(out),
    baseKm,
    baseDplus: baseGain,
    loop,
    gapM,
    reps,
    climb,
    climbs,
  };
};
