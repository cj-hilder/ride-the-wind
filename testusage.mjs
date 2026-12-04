// Anonymous weekly usage counts (src/lib/usageReport.js): the app-side
// reporter with a fake store and fake server, and the /api/usage handler with
// a fake D1.
import {
  isoWeek, weekStartMs, createUsageReporter, handleUsageRequest, parseUsageBody, normaliseCountry,
  handleStatsRequest, summariseUsage, USAGE_VISITOR_WEEK_KEY, USAGE_PENDING_KEY, USAGE_ACTIVE_WEEK_KEY, USAGE_OFF_KEY, MAX_WEEKS_BACK,
} from './src/lib/usageReport.js';

let pass = 0, fail = 0;
const ok = (n, c, d = '') => { c ? (pass++, console.log('  PASS ' + n)) : (fail++, console.log('  FAIL ' + n + '  ' + d)); };
const DAY = 86400000;

console.log('\nisoWeek / weekStartMs:');
ok('Thu 3 Dec 2026 is 2026-W49', isoWeek(Date.UTC(2026, 11, 3)) === '2026-W49', isoWeek(Date.UTC(2026, 11, 3)));
ok('Mon 29 Dec 2025 is 2026-W01', isoWeek(Date.UTC(2025, 11, 29)) === '2026-W01');
ok('Sun 3 Jan 2027 is 2026-W53', isoWeek(Date.UTC(2027, 0, 3)) === '2026-W53');
ok('Mon 4 Jan 2027 is 2027-W01', isoWeek(Date.UTC(2027, 0, 4)) === '2027-W01');
ok('Sunday 23:59 UTC stays in its week', isoWeek(Date.UTC(2026, 11, 6, 23, 59)) === '2026-W49');
ok('week start is Monday 00:00 UTC', weekStartMs('2026-W49') === Date.UTC(2026, 10, 30));
ok('round trip over two years', (() => {
  for (let t = Date.UTC(2025, 0, 1); t < Date.UTC(2027, 0, 1); t += DAY) {
    const w = isoWeek(t), s = weekStartMs(w);
    if (s == null || s > t || t - s >= 7 * DAY) return false;
  }
  return true;
})());
ok('rejects junk and W53 in a 52-week year', weekStartMs('x') === null && weekStartMs('2027-W53') === null && weekStartMs('2026-W00') === null);

// Fake settings store.
function fakeStore(init = {}) {
  const m = new Map(Object.entries(init));
  return {
    m,
    async getSetting(k, d) { return m.has(k) ? structuredClone(m.get(k)) : d; },
    async setSetting(k, v) { m.set(k, structuredClone(v)); },
  };
}
// Fake server: records bodies, answers per `answer`.
function fakeSend(answer = true) {
  const bodies = [];
  const send = async (b) => { bodies.push(structuredClone(b)); if (answer instanceof Error) throw answer; return answer; };
  return { bodies, send, set: (a) => { answer = a; } };
}

const T = Date.UTC(2026, 11, 3, 8); // Thu 2026-W49

console.log('\nreporter — counting and sending:');
{
  const store = fakeStore(), srv = fakeSend();
  const r = createUsageReporter({ store, now: () => T, send: srv.send, debounceMs: 1e9 });
  await r.noteActive();
  await r.noteFetch('forecast'); await r.noteFetch('forecast'); await r.noteFetch('ensemble');
  await r.noteActive(); // second open the same week: not counted again
  ok('pending is saved to the store', store.m.get(USAGE_PENDING_KEY)?.['2026-W49']?.forecasts === 2);
  ok('active week remembered', store.m.get(USAGE_ACTIVE_WEEK_KEY) === '2026-W49');
  const sent = await r.flush();
  ok('flush sends one batch', sent === true && srv.bodies.length === 1);
  const e = srv.bodies[0].entries;
  ok('batch has the week and counts only', e.length === 1 && JSON.stringify(e[0]) === JSON.stringify({ week: '2026-W49', active: 1, visitors: 0, forecasts: 2, ensembles: 1 }), JSON.stringify(e));
  ok('pending cleared after success', Object.keys(store.m.get(USAGE_PENDING_KEY)).length === 0);
  await r.flush();
  ok('nothing pending → nothing sent', srv.bodies.length === 1);
  await r.noteFetch('forecast');
  await r.flush();
  ok('later fetch the same week: active not sent again', srv.bodies[1].entries[0].active === 0 && srv.bodies[1].entries[0].forecasts === 1);
}

console.log('\nreporter — failures keep counts:');
{
  const store = fakeStore(), srv = fakeSend(false);
  const r = createUsageReporter({ store, now: () => T, send: srv.send, debounceMs: 1e9 });
  await r.noteFetch('forecast');
  ok('failed send returns false', (await r.flush()) === false);
  srv.set(new Error('offline'));
  ok('thrown send returns false', (await r.flush()) === false);
  ok('counts still pending', store.m.get(USAGE_PENDING_KEY)['2026-W49'].forecasts === 1);
  // A fresh reporter (app reopened) picks them up and sends them.
  srv.set(true);
  const r2 = createUsageReporter({ store, now: () => T + DAY, send: srv.send, debounceMs: 1e9 });
  await r2.flush();
  const last = srv.bodies.at(-1).entries[0];
  ok('reopened app sends what was left', last.forecasts === 1 && last.active === 1);
}

console.log('\nreporter — counts arriving during a send stay pending:');
{
  const store = fakeStore();
  let release;
  const bodies = [];
  const send = (b) => { bodies.push(structuredClone(b)); return new Promise((res) => { release = res; }); };
  const r = createUsageReporter({ store, now: () => T, send, debounceMs: 1e9 });
  await r.noteFetch('forecast');
  const p = r.flush();
  await new Promise((res) => setTimeout(res, 0));
  await r.noteFetch('forecast');
  release(true);
  await p;
  ok('one left after the send', store.m.get(USAGE_PENDING_KEY)['2026-W49'].forecasts === 1);
}

console.log('\nreporter — weeks:');
{
  const store = fakeStore(), srv = fakeSend(false);
  let t = T;
  const r = createUsageReporter({ store, now: () => t, send: srv.send, debounceMs: 1e9 });
  await r.noteFetch('forecast');
  t += 7 * DAY;
  await r.noteFetch('forecast');
  srv.set(true);
  await r.flush();
  const e = srv.bodies.at(-1).entries;
  ok('two weeks, each active once', e.length === 2 && e[0].week === '2026-W49' && e[1].week === '2026-W50' && e[0].active === 1 && e[1].active === 1, JSON.stringify(e));
  // Pending counts too old for the server are dropped, not sent.
  const old = fakeStore({ [USAGE_PENDING_KEY]: { '2026-W30': { active: 1, forecasts: 3, ensembles: 0 } } });
  const srv2 = fakeSend();
  const r2 = createUsageReporter({ store: old, now: () => T, send: srv2.send, debounceMs: 1e9 });
  await r2.flush();
  ok('weeks older than the limit are dropped', srv2.bodies.length === 0 && Object.keys(old.m.get(USAGE_PENDING_KEY)).length === 0);
}

console.log('\nreporter — sharing off:');
{
  const store = fakeStore(), srv = fakeSend();
  const r = createUsageReporter({ store, now: () => T, send: srv.send, debounceMs: 1e9 });
  ok('on by default', await r.isEnabled());
  await r.noteFetch('forecast');
  await r.setEnabled(false);
  ok('off is saved', store.m.get(USAGE_OFF_KEY) === true);
  ok('off throws away unsent counts', Object.keys(store.m.get(USAGE_PENDING_KEY)).length === 0);
  await r.noteActive(); await r.noteFetch('forecast'); await r.flush();
  ok('nothing counted or sent while off', srv.bodies.length === 0 && Object.keys(store.m.get(USAGE_PENDING_KEY)).length === 0);
  const r2 = createUsageReporter({ store, now: () => T, send: srv.send, debounceMs: 1e9 });
  ok('off survives a restart', !(await r2.isEnabled()));
  await r2.setEnabled(true);
  await r2.noteFetch('forecast'); await r2.flush();
  ok('back on counts again', srv.bodies.length === 1);
}

console.log('\nreporter — before the first saved route, only a visitor:');
{
  const store = fakeStore(), srv = fakeSend();
  let hasRoute = false;
  const r = createUsageReporter({ store, now: () => T, send: srv.send, debounceMs: 1e9, shouldCount: async () => hasRoute });
  await r.noteActive(); await r.noteFetch('forecast'); await r.noteFetch('ensemble');
  await r.noteActive(); // opened again the same week
  await r.flush();
  const v = srv.bodies[0]?.entries;
  ok('example-route use: one visitor, nothing else', srv.bodies.length === 1 && v.length === 1 &&
    JSON.stringify(v[0]) === JSON.stringify({ week: '2026-W49', active: 0, visitors: 1, forecasts: 0, ensembles: 0 }), JSON.stringify(srv.bodies));
  ok('…not a user', store.m.get(USAGE_ACTIVE_WEEK_KEY) == null);
  ok('…visitor week remembered', store.m.get(USAGE_VISITOR_WEEK_KEY) === '2026-W49');
  ok('…pending empty after sending', Object.keys(store.m.get(USAGE_PENDING_KEY) || {}).length === 0);
  await r.noteActive(); await r.flush();
  ok('…no second visitor the same week', srv.bodies.length === 1);
  hasRoute = true;
  await r.noteFetch('forecast');
  await r.flush();
  const e = srv.bodies[1]?.entries[0];
  ok('first saved route the same week: counted as a user once, only later fetches', e && e.active === 1 && e.visitors === 0 && e.forecasts === 1 && e.ensembles === 0, JSON.stringify(e));
  await r.noteActive(); await r.flush();
  ok('user opening again: no visitor, no second active', srv.bodies.length === 2);
  // Next week with routes: a user, not a visitor.
  const rNext = createUsageReporter({ store, now: () => T + 7 * DAY, send: srv.send, debounceMs: 1e9, shouldCount: async () => true });
  await rNext.noteActive(); await rNext.flush();
  const n = srv.bodies[2]?.entries[0];
  ok('next week with a route: user only', n && n.week === '2026-W50' && n.active === 1 && n.visitors === 0, JSON.stringify(n));
  // A visitor each week while there's still no route.
  const sNone = fakeStore(), srvNone = fakeSend();
  let tNone = T;
  const rNone = createUsageReporter({ store: sNone, now: () => tNone, send: srvNone.send, debounceMs: 1e9, shouldCount: async () => false });
  await rNone.noteActive(); tNone += 7 * DAY; await rNone.noteActive(); await rNone.flush();
  ok('no route for two weeks: a visitor in each', srvNone.bodies[0].entries.length === 2 && srvNone.bodies[0].entries.every((x) => x.visitors === 1 && !x.active));
  // Pending saved by the previous version (no visitors field) still loads.
  const sLegacy = fakeStore({ [USAGE_PENDING_KEY]: { '2026-W49': { active: 1, forecasts: 2, ensembles: 1 } } }), srvLegacy = fakeSend();
  const rLegacy = createUsageReporter({ store: sLegacy, now: () => T, send: srvLegacy.send, debounceMs: 1e9 });
  await rLegacy.flush();
  ok('old pending entry sent with visitors 0', srvLegacy.bodies[0]?.entries[0].visitors === 0 && srvLegacy.bodies[0].entries[0].forecasts === 2);

  // Counts left by an older version on a device with no routes are discarded.
  const old = fakeStore({ [USAGE_PENDING_KEY]: { '2026-W49': { active: 1, forecasts: 6, ensembles: 6 } }, [USAGE_ACTIVE_WEEK_KEY]: '2026-W49' });
  const srv2 = fakeSend();
  const r2 = createUsageReporter({ store: old, now: () => T, send: srv2.send, debounceMs: 1e9, shouldCount: async () => false });
  await r2.flush();
  ok('old user counts without a route are thrown away', srv2.bodies.length === 0 && Object.keys(old.m.get(USAGE_PENDING_KEY)).length === 0 && old.m.get(USAGE_ACTIVE_WEEK_KEY) == null);
  const r3 = createUsageReporter({ store: fakeStore(), now: () => T, send: srv2.send, debounceMs: 1e9, shouldCount: async () => { throw new Error('db'); } });
  await r3.noteFetch('forecast'); await r3.flush();
  ok('a failing route check counts no fetches', srv2.bodies.length === 0);
}

console.log('\nreporter — debounce sends by itself:');
{
  const store = fakeStore(), srv = fakeSend();
  const r = createUsageReporter({ store, now: () => T, send: srv.send, debounceMs: 20 });
  await r.noteActive();
  await new Promise((res) => setTimeout(res, 60));
  ok('sent after the quiet period', srv.bodies.length === 1 && srv.bodies[0].entries[0].active === 1);
}

// ---- server ----
// A fake D1 with a schema: 'none' (no table), 'old' (the first live table,
// without visitors) or 'current'.
function fakeD1({ schema = 'current' } = {}) {
  const rows = new Map();
  const db = {
    rows, ran: [], schema,
    prepare(sql) {
      return {
        bind: (...args) => ({ sql, args }),
        run: async () => {
          db.ran.push(sql);
          if (/CREATE TABLE/.test(sql) && db.schema === 'none') db.schema = 'current';
          else if (/ADD COLUMN visitors/.test(sql)) {
            if (db.schema !== 'old') throw new Error('duplicate column name: visitors');
            db.schema = 'current';
          }
        },
      };
    },
    async batch(stmts) {
      if (db.schema === 'none') throw new Error('no such table: usage_weekly');
      if (db.schema === 'old') throw new Error('table usage_weekly has no column named visitors');
      for (const { args: [week, cc, a, v, f, e] } of stmts) {
        const k = week + '|' + cc;
        const r = rows.get(k) || { active: 0, visitors: 0, forecasts: 0, ensembles: 0 };
        rows.set(k, { active: r.active + a, visitors: r.visitors + v, forecasts: r.forecasts + f, ensembles: r.ensembles + e });
      }
    },
  };
  return db;
}
const post = (body, method = 'POST') => new Request('https://ridethewind.nz/api/usage', {
  method, headers: { 'content-type': 'application/json' },
  body: method === 'GET' ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
});
const good = { entries: [{ week: '2026-W49', active: 1, forecasts: 4, ensembles: 2 }] }; // as the previous app version sends it
const visitor = { entries: [{ week: '2026-W49', active: 0, visitors: 1, forecasts: 0, ensembles: 0 }] };

console.log('\nhandleUsageRequest:');
{
  const db = fakeD1();
  let res = await handleUsageRequest(post(good), { db, country: 'NZ', now: T });
  ok('204 on a good batch', res.status === 204);
  await handleUsageRequest(post(good), { db, country: 'NZ', now: T });
  await handleUsageRequest(post(good), { db, country: 'AU', now: T });
  ok('adds up per week and country', JSON.stringify(db.rows.get('2026-W49|NZ')) === JSON.stringify({ active: 2, visitors: 0, forecasts: 8, ensembles: 4 }));
  await handleUsageRequest(post(visitor), { db, country: 'NZ', now: T });
  ok('a visitor adds to visitors only', JSON.stringify(db.rows.get('2026-W49|NZ')) === JSON.stringify({ active: 2, visitors: 1, forecasts: 8, ensembles: 4 }));
  ok('separate row per country', db.rows.get('2026-W49|AU')?.active === 1);
  await handleUsageRequest(post(good), { db, country: undefined, now: T });
  ok('missing country → XX', db.rows.get('2026-W49|XX')?.active === 1);
  ok('only week+country+counts kept', db.rows.size === 3 && Object.keys(db.rows.get('2026-W49|NZ')).length === 4);

  const old = fakeD1({ schema: 'old' });
  res = await handleUsageRequest(post(visitor), { db: old, country: 'NZ', now: T });
  ok('first live table (no visitors column) is upgraded, then added to', res.status === 204 && old.schema === 'current' && old.rows.get('2026-W49|NZ')?.visitors === 1);

  const fresh = fakeD1({ schema: 'none' });
  res = await handleUsageRequest(post(good), { db: fresh, country: 'NZ', now: T });
  ok('creates the table if missing, then adds', res.status === 204 && fresh.ran.some((s) => /CREATE TABLE/.test(s)) && fresh.rows.get('2026-W49|NZ')?.forecasts === 4);

  res = await handleUsageRequest(post(good), { db: undefined, country: 'NZ', now: T });
  ok('no database bound → 204, dropped', res.status === 204);

  res = await handleUsageRequest(post(null, 'GET'), { db, now: T });
  ok('GET → 405', res.status === 405);
  res = await handleUsageRequest(post('{nope'), { db, now: T });
  ok('bad JSON → 400', res.status === 400);
  res = await handleUsageRequest(post('x'.repeat(5000)), { db, now: T });
  ok('oversize → 413', res.status === 413);
}

console.log('\nparseUsageBody — refuses junk:');
{
  const bad = (b, name) => ok(name, !!parseUsageBody(b, T).error, JSON.stringify(parseUsageBody(b, T)));
  bad({}, 'no entries');
  bad({ entries: [] }, 'empty entries');
  bad({ entries: [{ week: 'nope', active: 1 }] }, 'bad week');
  bad({ entries: [{ week: '2026-W20', active: 1 }] }, 'week too old');
  bad({ entries: [{ week: '2026-W52', active: 1 }] }, 'week too far ahead');
  bad({ entries: [{ week: '2026-W49', active: 2 }] }, 'active above 1');
  bad({ entries: [{ week: '2026-W49', visitors: 2 }] }, 'visitors above 1');
  bad({ entries: [{ week: '2026-W49', forecasts: -1 }] }, 'negative count');
  bad({ entries: [{ week: '2026-W49', forecasts: 1.5 }] }, 'fractional count');
  bad({ entries: [{ week: '2026-W49', forecasts: 5000 }] }, 'count over ceiling');
  bad({ entries: [{ week: '2026-W49', active: 1 }, { week: '2026-W49', active: 1 }] }, 'same week twice');
  bad({ entries: Array.from({ length: 20 }, (_, i) => ({ week: '2026-W49' })) }, 'too many entries');
  const p = parseUsageBody({ entries: [{ week: '2026-W50', active: 1 }, { week: `2026-W${49 - MAX_WEEKS_BACK}`, forecasts: 1 }, { week: '2026-W48' }] }, T);
  ok('next week and oldest week accepted; all-zero entry skipped', !p.error && p.entries.length === 2, JSON.stringify(p));
  ok('extra fields are not passed on', parseUsageBody({ entries: [{ week: '2026-W49', active: 1, id: 'abc' }] }, T).entries[0].id === undefined);
  ok('country check', normaliseCountry('NZ') === 'NZ' && normaliseCountry('T1') === 'T1' && normaliseCountry('nz') === 'XX' && normaliseCountry('NZL') === 'XX');
}

console.log('\nstats:');
{
  const rows = [
    { week: '2026-W48', country: 'NZ', active: 5, forecasts: 40, ensembles: 30 },
    { week: '2026-W49', country: 'AU', active: 2, forecasts: 9, ensembles: 6 },
    { week: '2026-W49', country: 'NZ', active: 7, visitors: 3, forecasts: 50, ensembles: 41 },
  ];
  const s = summariseUsage(rows);
  ok('newest week first', s[0].week === '2026-W49' && s[1].week === '2026-W48');
  ok('week totals add up', s[0].active === 9 && s[0].forecasts === 59 && s[0].ensembles === 47);
  ok('visitors add up; missing visitors read as 0', s[0].visitors === 3 && s[1].visitors === 0 && s[0].countries[1].visitors === 0);
  ok('countries by users', s[0].countries[0].country === 'NZ' && s[0].countries[1].country === 'AU');
  ok('week start included', s[0].start === Date.UTC(2026, 10, 30));

  let bound;
  const db = { prepare: (sql) => ({ bind: (...a) => { bound = { sql, a }; return { all: async () => ({ results: rows }) }; } }) };
  const get = (q = '', method = 'GET') => new Request('https://ridethewind.nz/api/stats' + q, { method });
  let res = await handleStatsRequest(get(), { db, now: T });
  let b = await res.json();
  ok('200 JSON, short public cache', res.status === 200 && /max-age=60/.test(res.headers.get('cache-control')));
  ok('default 12 weeks back from this week', bound.a[0] === '2026-W38' && b.weeksRequested === 12, bound.a[0]);
  ok('returns grouped weeks', b.weeks.length === 2 && b.currentWeek === '2026-W49' && b.configured === true);
  await handleStatsRequest(get('?weeks=1'), { db, now: T });
  ok('weeks=1 is just this week', bound.a[0] === '2026-W49');
  await handleStatsRequest(get('?weeks=500'), { db, now: T });
  ok('capped at 52 weeks', bound.a[0] === isoWeek(weekStartMs('2026-W49') - 51 * 7 * DAY));
  await handleStatsRequest(get('?weeks=abc'), { db, now: T });
  ok('junk weeks → default', bound.a[0] === '2026-W38');
  res = await handleStatsRequest(get(), { db: undefined, now: T });
  b = await res.json();
  ok('no database → empty, not configured', b.weeks.length === 0 && b.configured === false);
  // An old table: the first read fails on the visitors column, the upgrade runs, the second read works.
  let upgraded = false;
  const oldDb = { prepare: (sql) => ({
    run: async () => { if (/ADD COLUMN visitors/.test(sql)) upgraded = true; },
    bind: () => ({ all: async () => { if (!upgraded) throw new Error('no such column: visitors'); return { results: rows }; } }),
  }) };
  b = await (await handleStatsRequest(get(), { db: oldDb, now: T })).json();
  ok('stats upgrade an old table and still answer', upgraded && b.weeks.length === 2);
  const broken = { prepare: () => ({ bind: () => ({ all: async () => { throw new Error('no such table'); } }) }) };
  b = await (await handleStatsRequest(get(), { db: broken, now: T })).json();
  ok('no table yet → empty list', res.status === 200 && b.weeks.length === 0);
  res = await handleStatsRequest(get('', 'POST'), { db, now: T });
  ok('POST → 405', res.status === 405);
}

console.log('\ncontroller — the example route never counts:');
{
  const { createAppController } = await import('./src/lib/app.js');
  const { MemoryBackend } = await import('./src/lib/storage.js');
  const { parseForecast } = await import('./src/lib/windModel.js');
  const { DOMParser } = await import('./domshim.mjs');
  const base = Math.floor(Date.now() / 3600000) * 3600;
  const det = async () => {
    const t = [], ws = [], wd = [], tc = [], pr = [], pp = [];
    for (let i = -24; i < 48; i++) { t.push(base + i * 3600); ws.push(12); wd.push(200); tc.push(11); pr.push(0); pp.push(0); }
    return parseForecast({ hourly: { time: t, wind_speed_10m: ws, wind_direction_10m: wd, temperature_2m: tc, precipitation: pr, precipitation_probability: pp } });
  };
  // The real reporter and its default send, with fetch caught here.
  const posts = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => { posts.push({ url, body: JSON.parse(init.body) }); return new Response(null, { status: 204 }); };
  try {
    const app = createAppController({ backend: new MemoryBackend(), fetchForecastFor: det, fetchEnsembleFor: () => { throw 0; },
      now: () => Date.now(), domParser: new DOMParser(), usageReporting: true });
    await app.start();
    const list = await app.listRoutesWithVerdict();
    ok('example route shown and forecast fetched', list.length === 1 && list[0].route.isExample === true);
    await app.usage.flush();
    const v = posts[0]?.body.entries[0];
    ok('example route: only a visitor sent', posts.length === 1 && v.visitors === 1 && v.active === 0 && v.forecasts === 0 && v.ensembles === 0, JSON.stringify(posts));
    ok('nothing pending', Object.keys((await app.store.getSetting(USAGE_PENDING_KEY, {})) || {}).length === 0);

    let pts = ''; for (let i = 0; i <= 30; i++) pts += `<trkpt lat="${(-45.8 + i * 0.001).toFixed(5)}" lon="${(170.5 + i * 0.001).toFixed(5)}"><ele>10</ele></trkpt>`;
    await app.createRoute(`<?xml version="1.0"?><gpx><trk><trkseg>${pts}</trkseg></trk></gpx>`, { name: 'Real', seedStillAirSec: 1500, targetArrival: '08:30', activeDays: ['MO'] });
    await app.listRoutesWithVerdict();
    await app.usage.flush();
    const e = posts[1]?.body.entries[0];
    ok('after the first saved route: sent to /api/usage as a user with forecasts', posts.length === 2 && posts[1].url === '/api/usage' && e.active === 1 && e.visitors === 0 && e.forecasts > 0, JSON.stringify(posts));
  } finally {
    globalThis.fetch = realFetch;
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
