// Anonymous weekly usage counts: how many installs were active each week, and
// how many forecasts they fetched, by country.
//
// Two halves, both pure and tested in Node (testusage.mjs):
//
//   - createUsageReporter (the app): tallies counts locally per ISO week and
//     sends them in small batches to /api/usage. No identifier of any kind is
//     sent: "active" is a 1 the app sends at most once per install per week,
//     remembered locally (usageActiveWeek), so adding them up counts installs
//     without anyone being told which install is which.
//
//   - handleUsageRequest (the Worker): checks a batch and adds it to one row
//     per (week, country) in D1. The country comes from Cloudflare
//     (request.cf.country), never from the app. Nothing else about the
//     request is kept: no IP address, no time, no per-request row.
//
// Who counts as a user: only installs with at least one saved route of their
// own. The app passes this check in as shouldCount. Until it passes (the
// welcome screen and the example route), the only thing counted is
// "visitors": a 1, at most once per install per week (usageVisitorWeek), for
// opening the app with no saved route. Nothing else is counted then: not
// active, not forecasts. An install that saves its first route mid-week can
// appear as both a visitor and a user that week.
//
// What counts as a forecast fetch: one successful Open-Meteo request for one
// forecast station. A route refresh is usually a few of these (one per
// station); a forecast reused from the 30-minute saved copy is not counted.
// "ensembles" counts the separate ensemble requests the same way.

export const USAGE_ENDPOINT = "/api/usage";
// Settings keys (IndexedDB settings store). Not part of the Drive backup.
export const USAGE_OFF_KEY = "usageReportingOff";
export const USAGE_PENDING_KEY = "usagePending";
export const USAGE_ACTIVE_WEEK_KEY = "usageActiveWeek";
export const USAGE_VISITOR_WEEK_KEY = "usageVisitorWeek";

// The server accepts weeks from this many weeks ago up to next week (a phone's
// clock can be a little ahead). Older pending counts are dropped by the app.
export const MAX_WEEKS_BACK = 8;
// Per-entry ceilings: generous for a real install, small enough that one junk
// request can't swamp a week.
export const MAX_FETCHES_PER_ENTRY = 1000;
export const MAX_ENTRIES = MAX_WEEKS_BACK + 2;

const WEEK_MS = 7 * 86400000;

/** ISO 8601 week of a UTC instant, as "2026-W49". */
export function isoWeek(ms) {
  const d = new Date(ms);
  const day = (d.getUTCDay() + 6) % 7; // Monday 0 … Sunday 6
  // The Thursday of this week decides the week's year.
  const thu = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - day + 3);
  const year = new Date(thu).getUTCFullYear();
  const week = 1 + Math.floor((thu - Date.UTC(year, 0, 1)) / WEEK_MS);
  return `${year}-W${String(week).padStart(2, "0")}`;
}

/** Monday 00:00 UTC of an ISO week string, or null if it isn't one. */
export function weekStartMs(week) {
  const m = /^(\d{4})-W(\d{2})$/.exec(week || "");
  if (!m) return null;
  const year = Number(m[1]), w = Number(m[2]);
  if (w < 1 || w > 53) return null;
  // Jan 4th is always in week 1.
  const jan4 = Date.UTC(year, 0, 4);
  const jan4Day = (new Date(jan4).getUTCDay() + 6) % 7;
  const start = jan4 - jan4Day * 86400000 + (w - 1) * WEEK_MS;
  return isoWeek(start) === week ? start : null; // rejects W53 in 52-week years
}

/* ------------------------------------------------------------------ *
 * App side
 * ------------------------------------------------------------------ */

const COUNT_FIELDS = ["active", "visitors", "forecasts", "ensembles"];
const emptyEntry = () => ({ active: 0, visitors: 0, forecasts: 0, ensembles: 0 });
const hasCounts = (e) => !!e && COUNT_FIELDS.some((k) => e[k] > 0);

/**
 * @param {Object} o
 * @param {Object} o.store - has getSetting(key, default) / setSetting(key, value)
 * @param {Function} [o.now] - () => epoch ms
 * @param {Function} [o.send] - async (body) => boolean (true when the server took it)
 * @param {number} [o.debounceMs] - wait after the last count before sending
 * @param {Function} [o.shouldCount] - async () => boolean; false (no saved
 *   route yet) means count only visitors, and throw away any other pending counts
 */
export function createUsageReporter({ store, now = () => Date.now(), send = defaultSend, debounceMs = 15000, shouldCount = async () => true }) {
  let pending = {};       // week → { active, visitors, forecasts, ensembles }
  let activeWeek = null;  // last week this install was counted as active (a user)
  let visitorWeek = null; // last week it was counted as a visitor (no route yet)
  let off = false;
  let timer = null;
  let sending = null;

  const ready = (async () => {
    try {
      off = !!(await store.getSetting(USAGE_OFF_KEY, false));
      activeWeek = await store.getSetting(USAGE_ACTIVE_WEEK_KEY, null);
      visitorWeek = await store.getSetting(USAGE_VISITOR_WEEK_KEY, null);
      const p = await store.getSetting(USAGE_PENDING_KEY, null);
      if (p && typeof p === "object") {
        // Entries saved by an older version have no visitors field.
        for (const [week, e] of Object.entries(p)) pending[week] = { ...emptyEntry(), ...e };
      }
    } catch { /* counting must never break the app */ }
  })();

  function prune() {
    const oldest = now() - MAX_WEEKS_BACK * WEEK_MS;
    for (const week of Object.keys(pending)) {
      const start = weekStartMs(week);
      const e = pending[week];
      if (start == null || start + WEEK_MS <= oldest || !hasCounts(e)) delete pending[week];
    }
  }
  function save() {
    prune();
    return store.setSetting(USAGE_PENDING_KEY, pending).catch(() => {});
  }
  function schedule() {
    clearTimeout(timer);
    timer = setTimeout(() => { timer = null; flush(); }, debounceMs);
    if (timer && typeof timer.unref === "function") timer.unref();
  }

  // Count this install as active this week, once.
  function markActive(week) {
    if (activeWeek === week) return false;
    activeWeek = week;
    (pending[week] ||= emptyEntry()).active = 1;
    store.setSetting(USAGE_ACTIVE_WEEK_KEY, week).catch(() => {});
    return true;
  }

  // Count this install as a visitor (no saved route) this week, once.
  function markVisitor(week) {
    if (visitorWeek === week) return false;
    visitorWeek = week;
    (pending[week] ||= emptyEntry()).visitors = 1;
    store.setSetting(USAGE_VISITOR_WEEK_KEY, week).catch(() => {});
    return true;
  }

  // Is this install a user yet (a saved route)? If not, make sure no user
  // counts are left over (e.g. saved by an older version of the app); only
  // visitor counts may wait to be sent.
  async function counting() {
    let yes = false;
    try { yes = !!(await shouldCount()); } catch { yes = false; }
    const stray = Object.values(pending).some((e) => e.active || e.forecasts || e.ensembles);
    if (!yes && (stray || activeWeek != null)) {
      for (const e of Object.values(pending)) { e.active = 0; e.forecasts = 0; e.ensembles = 0; }
      activeWeek = null;
      await save();
      store.setSetting(USAGE_ACTIVE_WEEK_KEY, null).catch(() => {});
    }
    return yes;
  }

  /** The app was opened (or came back to the front). */
  async function noteActive() {
    await ready;
    if (off) return;
    const week = isoWeek(now());
    const counted = (await counting()) ? markActive(week) : markVisitor(week);
    if (counted) await save();
    // Also sends anything left over from last time (offline, app closed early).
    prune();
    if (Object.keys(pending).length) schedule();
  }

  /** One successful Open-Meteo request. kind: "forecast" | "ensemble". */
  async function noteFetch(kind) {
    await ready;
    if (off || !(await counting())) return;
    const week = isoWeek(now());
    markActive(week);
    const e = (pending[week] ||= emptyEntry());
    if (kind === "ensemble") e.ensembles++; else e.forecasts++;
    await save();
    schedule();
  }

  /** Send everything pending. Safe to call any time; one send at a time. */
  function flush() {
    if (sending) return sending;
    sending = (async () => {
      await ready;
      if (off) return false;
      await counting(); // without a saved route, leaves only visitor counts
      prune();
      const weeks = Object.keys(pending).sort().slice(-MAX_ENTRIES);
      if (!weeks.length) { await save(); return true; }
      // Snapshot: counts that arrive while sending stay pending for next time.
      const snap = weeks.map((week) => ({ week, ...pending[week] }));
      let ok = false;
      try { ok = await send({ entries: snap }); } catch { ok = false; }
      if (ok) {
        for (const s of snap) {
          const e = pending[s.week];
          if (!e) continue;
          for (const k of COUNT_FIELDS) e[k] = Math.max(0, (e[k] || 0) - (s[k] || 0));
        }
        await save();
      }
      return ok;
    })().finally(() => { sending = null; });
    return sending;
  }

  /** Turn sharing on or off. Off also throws away anything not yet sent. */
  async function setEnabled(enabled) {
    await ready;
    off = !enabled;
    try { await store.setSetting(USAGE_OFF_KEY, off); } catch { /* ignore */ }
    if (off) {
      clearTimeout(timer);
      pending = {};
      await save();
    }
  }

  async function isEnabled() { await ready; return !off; }

  return { noteActive, noteFetch, flush, setEnabled, isEnabled, ready };
}

async function defaultSend(body) {
  if (typeof fetch === "undefined") return false;
  const res = await fetch(USAGE_ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    keepalive: true,
    cache: "no-store",
  });
  // A 4xx means the server will never take this batch (it was refused, not
  // lost), so it counts as done rather than being retried forever. Only a
  // failed connection or a 5xx keeps it for next time.
  return res.ok || (res.status >= 400 && res.status < 500);
}

/* ------------------------------------------------------------------ *
 * Server side
 * ------------------------------------------------------------------ */

export const USAGE_TABLE_SQL =
  "CREATE TABLE IF NOT EXISTS usage_weekly (" +
  "week TEXT NOT NULL, country TEXT NOT NULL, " +
  "active INTEGER NOT NULL DEFAULT 0, forecasts INTEGER NOT NULL DEFAULT 0, ensembles INTEGER NOT NULL DEFAULT 0, " +
  "visitors INTEGER NOT NULL DEFAULT 0, " +
  "PRIMARY KEY (week, country))";
// The first live table was created before visitors existed.
export const ADD_VISITORS_SQL = "ALTER TABLE usage_weekly ADD COLUMN visitors INTEGER NOT NULL DEFAULT 0";

/** Bring the table up to date: create it, or add the visitors column. */
export async function ensureUsageSchema(db) {
  await db.prepare(USAGE_TABLE_SQL).run();
  try { await db.prepare(ADD_VISITORS_SQL).run(); } catch { /* already there */ }
}

const UPSERT_SQL =
  "INSERT INTO usage_weekly (week, country, active, visitors, forecasts, ensembles) VALUES (?1, ?2, ?3, ?4, ?5, ?6) " +
  "ON CONFLICT (week, country) DO UPDATE SET " +
  "active = active + excluded.active, visitors = visitors + excluded.visitors, " +
  "forecasts = forecasts + excluded.forecasts, ensembles = ensembles + excluded.ensembles";

const json = (status, body) => new Response(body == null ? null : JSON.stringify(body), {
  status,
  headers: { ...(body == null ? {} : { "content-type": "application/json" }), "cache-control": "no-store" },
});

const isCount = (v, max) => Number.isInteger(v) && v >= 0 && v <= max;

/** Cloudflare's two-letter country, or "XX" when it's missing or odd. */
export function normaliseCountry(c) {
  return typeof c === "string" && /^[A-Z][A-Z0-9]$/.test(c) ? c : "XX";
}

/**
 * Check one batch from the app. Returns { entries } or { error }.
 */
export function parseUsageBody(body, nowMs) {
  if (!body || typeof body !== "object" || !Array.isArray(body.entries)) return { error: "bad_body" };
  if (body.entries.length === 0 || body.entries.length > MAX_ENTRIES) return { error: "bad_body" };
  const earliest = weekStartMs(isoWeek(nowMs)) - MAX_WEEKS_BACK * WEEK_MS;
  const latest = weekStartMs(isoWeek(nowMs)) + WEEK_MS; // next week, for a clock running ahead
  const seen = new Set();
  const entries = [];
  for (const e of body.entries) {
    if (!e || typeof e !== "object") return { error: "bad_entry" };
    const start = weekStartMs(e.week);
    if (start == null || start < earliest || start > latest || seen.has(e.week)) return { error: "bad_week" };
    seen.add(e.week);
    const active = e.active ?? 0, visitors = e.visitors ?? 0, forecasts = e.forecasts ?? 0, ensembles = e.ensembles ?? 0;
    if (!isCount(active, 1) || !isCount(visitors, 1) ||
        !isCount(forecasts, MAX_FETCHES_PER_ENTRY) || !isCount(ensembles, MAX_FETCHES_PER_ENTRY)) {
      return { error: "bad_count" };
    }
    if (active || visitors || forecasts || ensembles) entries.push({ week: e.week, active, visitors, forecasts, ensembles });
  }
  return { entries };
}

/**
 * The /api/usage endpoint.
 * @param {Request} request
 * @param {Object} o
 * @param {Object} [o.db] - D1 binding; when missing the batch is checked and dropped
 * @param {string} [o.country] - request.cf.country
 * @param {number} [o.now]
 */
export async function handleUsageRequest(request, { db, country, now = Date.now() } = {}) {
  if (request.method !== "POST") return json(405, { error: "method_not_allowed" });
  const text = await request.text();
  if (text.length > 4096) return json(413, { error: "too_large" });
  let body;
  try { body = JSON.parse(text); } catch { return json(400, { error: "bad_json" }); }
  const parsed = parseUsageBody(body, now);
  if (parsed.error) return json(400, { error: parsed.error });
  if (!db || !parsed.entries.length) return json(204);
  const cc = normaliseCountry(country);
  const write = () => {
    const stmt = db.prepare(UPSERT_SQL);
    return db.batch(parsed.entries.map((e) => stmt.bind(e.week, cc, e.active, e.visitors, e.forecasts, e.ensembles)));
  };
  try {
    await write();
  } catch {
    // Most likely the table doesn't exist yet, or predates the visitors
    // column: bring it up to date and try once more.
    try {
      await ensureUsageSchema(db);
      await write();
    } catch {
      return json(503, { error: "unavailable" });
    }
  }
  return json(204);
}

/* ------------------------------------------------------------------ *
 * Stats (public): /api/stats → the weekly totals for /stats.html
 * ------------------------------------------------------------------ */

export const STATS_MAX_WEEKS = 52;

/**
 * Group usage_weekly rows into weeks, newest first, each with its totals and
 * its countries (most users first). Pure, for testing.
 */
export function summariseUsage(rows) {
  const weeks = new Map();
  for (const r of rows || []) {
    let w = weeks.get(r.week);
    if (!w) {
      w = { week: r.week, start: weekStartMs(r.week), active: 0, visitors: 0, forecasts: 0, ensembles: 0, countries: [] };
      weeks.set(r.week, w);
    }
    const visitors = r.visitors || 0;
    w.active += r.active; w.visitors += visitors; w.forecasts += r.forecasts; w.ensembles += r.ensembles;
    w.countries.push({ country: r.country, active: r.active, visitors, forecasts: r.forecasts, ensembles: r.ensembles });
  }
  const out = [...weeks.values()].sort((a, b) => (a.week < b.week ? 1 : -1));
  for (const w of out) w.countries.sort((a, b) => b.active - a.active || b.visitors - a.visitors || b.forecasts - a.forecasts || (a.country < b.country ? -1 : 1));
  return out;
}

/**
 * The /api/stats endpoint: GET ?weeks=N (default 12, at most 52). Public: it
 * only ever returns the anonymous weekly totals.
 */
export async function handleStatsRequest(request, { db, now = Date.now() } = {}) {
  if (request.method !== "GET") return json(405, { error: "method_not_allowed" });
  const n = Number(new URL(request.url).searchParams.get("weeks"));
  const count = Number.isInteger(n) && n >= 1 ? Math.min(n, STATS_MAX_WEEKS) : 12;
  // ISO week strings sort in date order, so the oldest week wanted is a
  // plain string comparison.
  const since = isoWeek(weekStartMs(isoWeek(now)) - (count - 1) * WEEK_MS);
  const body = { generatedAt: now, currentWeek: isoWeek(now), weeksRequested: count, configured: !!db, weeks: [] };
  if (db) {
    const read = async () => (await db
      .prepare("SELECT week, country, active, visitors, forecasts, ensembles FROM usage_weekly WHERE week >= ?1")
      .bind(since)
      .all()).results;
    try {
      body.weeks = summariseUsage(await read());
    } catch {
      // The table predates the visitors column, or doesn't exist yet: bring it
      // up to date and read again. Still failing → an empty list.
      try { await ensureUsageSchema(db); body.weeks = summariseUsage(await read()); } catch { /* empty */ }
    }
  }
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json", "cache-control": "public, max-age=60" },
  });
}
