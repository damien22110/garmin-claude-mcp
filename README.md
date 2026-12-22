# garmin-claude-mcp

Connect your Garmin training data to Claude, and let Claude push structured workouts back to your watch. Free to run. No subscription.

Claude reads your recent activities and wellness data, designs a workout, and writes it to your intervals.icu calendar. Intervals.icu syncs it to Garmin Connect, and it lands on your watch.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/kbaudour/garmin-claude-mcp)

## Why it works this way

Garmin's API for sending workouts and courses is reserved for organisations. Since October 2026 individuals can create a personal key, but it only reads. Unofficial libraries that log in with your Garmin password exist, but Garmin has broken them before by changing its auth flow.

Intervals.icu has an official Garmin partnership that predates the program closing. It already syncs both directions, including pushing planned workouts to your watch. It also has a documented API with a personal key. So Claude talks to intervals.icu, and intervals.icu talks to Garmin. Your Garmin password never leaves Garmin.

Two optional additions follow the same rule: courses go through Ride with GPS, another Garmin partner, and your own Garmin data can be read directly with Garmin's personal key.

## What you need

- A Garmin device syncing to Garmin Connect
- A free [intervals.icu](https://intervals.icu) account with Garmin connected under Settings > Integrations, and **"Upload planned workouts" turned on**
- Your intervals.icu API key and athlete id, both under Settings > Developer Settings
- A free Cloudflare account

If "Upload planned workouts" is off, everything below will work perfectly and nothing will ever reach your watch. Check it first.

## Setup

### Option 1: Deploy button

1. Click the button above. Cloudflare forks this repo to your GitHub, provisions the KV namespace and Durable Object, and prompts you for three secrets.
2. Fill in `INTERVALS_API_KEY`, `INTERVALS_ATHLETE_ID`, and `MCP_PASSWORD`. Generate the password with `openssl rand -hex 32`.
3. Deploy. You get a URL like `https://garmin-claude-mcp.<subdomain>.workers.dev`.

### Option 2: Manual

```bash
git clone https://github.com/kbaudour/garmin-claude-mcp
cd garmin-claude-mcp
npm install

npx wrangler kv namespace create OAUTH_KV
# paste the printed id into wrangler.jsonc

npx wrangler secret put INTERVALS_API_KEY
npx wrangler secret put INTERVALS_ATHLETE_ID
npx wrangler secret put MCP_PASSWORD

npm run deploy
```

### Connect it to Claude

In claude.ai, go to Settings > Connectors > Add custom connector and enter your worker URL **with `/mcp` on the end**:

```
https://garmin-claude-mcp.<subdomain>.workers.dev/mcp
```

That path matters. OAuth discovery lives at the domain root, so login will succeed even with the wrong URL, then the connection fails afterward with "Couldn't connect to the server." If you hit that, delete the connector and re-add it with the `/mcp` path rather than editing the URL in place, so the stale registration is discarded.

You will see a password page. Enter your `MCP_PASSWORD`. Once connected on web, it works on mobile too.

## Tools

| Tool | What it does |
| --- | --- |
| `coachSnapshot` | Start here: readiness, fitness/fatigue/form, running tolerance and next-run max km, planned vs done over 7 days (missed, overshoot), short nights over 14 days, next 3 days with spike check, latest coach notes |
| `coachLog` / `coachNotes` | Coach memory across sessions (decisions, feedback, injuries, nutrition), stored in KV |
| `dailyBrief` | Today's recovery vs 7-day baseline, warning flags, last 7 days, next 3 days |
| `getAthleteSettings` | Weight, max/threshold HR, threshold pace, HR and pace zones |
| `getRecentActivities` | Recent training history (compact: km, pace, HR, D+, load, RPE) |
| `getActivity` | One activity with its laps/intervals |
| `analyzeActivity` | Aerobic decoupling (1st vs 2nd half) on raw pace and on grade-adjusted pace (GAP), terrain check (are both halves comparable?), 10-min blocks with GAP and D+/D-, sensor glitch detection |
| `runningTolerance` | Open approximation of Garmin's Running Tolerance (FR970): impact km per run (speed, slope with descents weighing most, walking at half, running dynamics, weight), acute load vs a personal tolerance refreshed each Monday, km left this week, longest run of the last 30 days and the max distance for the next run (+10%). Model and coefficients in `src/tolerance.ts`; stream results cached in KV |
| `readiness` | HRV-guided readiness (7-day ln rMSSD vs 60-day normal range, HRV stability, resting HR, sleep): green / amber / red with reasons |
| `nextWeekLoad` | Weekly load target for the next 7 days: CTL ramp solved from readiness (5/3/0, max 8), soft cap +30% vs recent build weeks (recovery weeks excluded), TSB floor, 3:1 recovery weeks, race taper, running-km cap (lower of running tolerance and +30%), long-run ceiling, per-day split, Foster monotony/strain |
| `checkPlannedRuns` | Single-session spike check of the planned calendar: each planned run vs the longest run of the 30 days before it (+10% rule), with km estimated for duration-only workouts |
| `predictRace` | Trail race time from your own long runs (ITRA effort-km, Riegel 1.10), cutoff margin, how far the race is beyond your longest run |
| `getWellness` | Sleep, HRV, resting HR, weight, fitness/fatigue/form |
| `logWeight` | Records body weight for a day |
| `logWellness` | Records soreness, fatigue, stress, mood, motivation, injury, sleep quality, notes |
| `updateActivity` | Adds RPE, feel, name or notes to a completed activity |
| `listUpcomingEvents` | Calendar over any date range, compact by default |
| `getEvent` | Full description and steps of one planned event |
| `weeklySummary` | Planned vs done per week (run km, hours, strength, D+, load); planned km of duration-only runs are estimated from your typical speed (`runKmEstimated`) |
| `createWorkout` | Writes a structured workout, which syncs to Garmin |
| `updateWorkout` | Edits an existing planned workout |
| `bulkUpdateWorkouts` | Edits up to 50 planned workouts in one call |
| `createEvents` | Creates up to 50 workouts, races or notes in one call |
| `deleteEvent` | Removes a planned workout |
| `deleteEvents` | Removes up to 50 events in one call |

| `listCourses` | Courses in your Ride with GPS library, ranked by fit with a wanted distance and D+ |
| `buildCourse` | Makes a course from ground you already know: takes a past run or a library course and repeats its best climb until the wanted D+ is reached, within a maximum distance |
| `planCourse` | Draws a new course anywhere from waypoints, on real OpenStreetMap paths with elevation, with laps and climb repeats to reach a D+ target |
| `uploadCourse` | Sends a GPX (or `lat,lon,ele` lines) to the library, and to the watch with `pin` |
| `syncCourses` | Pins the courses the coming sessions need and unpins finished ones. Also runs every night at 02:40 UTC |
| `deleteCourse` | Deletes a course this server uploaded |
| `garminDays` | HRV status and normal range, sleep stages and need, body battery, stress, VO2max, weight, calories, straight from Garmin |
| `garminActivities` | Training load, training effect, impact load and GAP as computed by Garmin |
| `garminData` | Any other dataset of Garmin's Personal API: SpO2, fitness age, heart rate zones, hydration, food, workout steps... |
| `strideFatigue` | First vs last third of a run on the same terrain: ground contact (corrected for speed), vertical ratio, step length, power, heart rate, walking share |
| `climbBook` | Personal climb records without Strava: best, first and latest ascent of every hill done several times |
| `progress` | Last weeks vs the weeks before: easy pace at a fixed heart rate, stride, volume, D+, time in zones |
| `checkSources` | Health check of intervals.icu, Garmin and Ride with GPS, with what to do if one fails |

## Optional: courses on the watch, without importing GPX files one by one

Ride with GPS sends every pinned route to Garmin Connect, which sends it to the watch. This server fills the library and does the pinning.

1. Create a free [Ride with GPS](https://ridewithgps.com) account. In its privacy settings, make new routes **private by default**: the API cannot set it per upload, and courses often start at home.
2. Connect it to Garmin Connect and turn **Courses** on.
3. On <https://ridewithgps.com/api/api_clients>, create an API client, then an auth token for it.
4. In Cloudflare, open the worker, Settings > Variables and Secrets, and add `RWGPS_API_KEY` and `RWGPS_AUTH_TOKEN` as secrets.

Then name the course in the session title after a map emoji: `Long run 4h · 🗺️ Bures +10`. Every night the courses of the next 8 days are pinned, soonest on top. Pins you added yourself are left alone.

## Optional: read Garmin directly

Create a key on <https://connect.garmin.com/app/settings/personalApiToken> and store it as the `GARMIN_PERSONAL_API_KEY` secret. Garmin changed its partner terms in October 2026 and intervals.icu expects to have to block Garmin data in its API. With the key set, missing HRV, sleep and resting HR are filled from Garmin automatically. The key lasts one year at most: `checkSources` says when it stops working.

## Load rules and the evidence behind them

- **Single run: max +10% vs the longest run of the last 30 days.** In 5,205 Garmin runners followed for 18 months (Frandsen et al., *BJSM* 2025;59:1203-1210), a run 10-30% longer than that reference raised the overuse-injury rate 1.64x, 30-100% 1.52x, over 100% 2.28x. It was the clearest load signal. Used by `checkPlannedRuns`, `runningTolerance` and `nextWeekLoad`.
- **No week-vs-last-week spike limit.** The same study found no association between injury and week-to-week change or the acute:chronic ratio, and the ACWR itself has been strongly criticised (Impellizzeri et al., 2020-2021). The weekly cap is soft (+30%, the threshold from Nielsen et al. 2014 in novices) and compares with recent build weeks, so the week after a recovery week is not penalised.
- **CTL ramp 3-5 points/week, never above 8** (Friel; Couzens).
- **Running tolerance ratio 1 = acute:chronic 1.3**, the top of the classic 0.8-1.3 range: kept as a soft guard on impact (descents weigh most).
- **HRV-guided readiness**: meta-analyses show small benefits over fixed plans, mainly fewer hard sessions on low-HRV days.
- **Grade-adjusted pace** uses a heart-rate-shaped curve (easiest around -10%, steeper descents cost more again), not Minetti's metabolic curve, which overstates the downhill bonus.

Read tools return a compact summary by default to keep responses small; pass `full: true` for the raw intervals.icu objects. Ranges accept `oldest` / `newest` (YYYY-MM-DD).

## Coaching friends (multi-athlete)

Every tool accepts an optional `athlete` argument, so one server can read and plan for several people with your own API key.

1. Your friend creates a free intervals.icu account and connects Garmin (or Strava).
2. In intervals.icu, they add you as their coach and you accept. Your API key can then reach their data.
3. Store their id under a short name: `npx wrangler secret put ATHLETES` with `{"hugo":"i123456"}` (or set it in the Cloudflare dashboard).
4. Ask Claude things like "plan Hugo's week" — calls go to Hugo with `athlete: "hugo"`. Omit it (or use `"me"`) for yourself. `listAthletes` checks access.

## First prompt to try

```
Pull my wellness data for the last 7 days and my recent activities for the
last 14 days.

Based on what you see there, recovery, training load, how recent runs have
gone, design one run for tomorrow. Walk me through your reasoning before you
create it.

Then create it, and list my upcoming events so I can confirm it landed.
```

Then open Garmin Connect and check tomorrow's date.

## Known issues and limits

- **Claude's free plan allows one custom connector.** This uses that slot.
- **The password page has no rate limiting and no CSRF token.** It is a single-user server behind a random 64 character password. Fine for that. Not production auth.
- **`updateWorkout` and `deleteEvent` are lightly tested.** The read tools and `createWorkout` are confirmed working end to end, watch included.
- **Token refresh over long periods is untested.** If the connector goes stale, reconnecting takes a few seconds.
- **Anyone with your worker URL sees the password page.** They cannot get further without the password, but the URL is not secret.

## Tests

```bash
npm test                                             # course geometry, sync rules, stride and climbs
npx wrangler deploy --dry-run --outdir dist && node tests/e2e.mjs   # whole server, offline, with fake services
```

## Cost

$0/month. Cloudflare Workers free tier covers 100,000 requests per day. Intervals.icu's free tier includes Garmin sync. Durable Objects have been on the free tier since April 2025, so older guides saying otherwise are out of date.

## License

MIT
