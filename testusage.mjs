// Anonymous weekly usage counts (src/lib/usageReport.js): the app-side
// reporter with a fake store and fake server, and the /api/usage handler with
// a fake D1.
import {
  isoWeek, weekStartMs, createUsageReporter, handleUsageRequest, parseUsageBody, normaliseCountry,
  USAGE_PENDING_KEY, USAGE_ACTIVE_WEEK_KEY, USAGE_OFF_KEY, MAX_WEEKS_BACK,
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
  ok('batch has the week and counts only', e.length === 1 && JSON.stringify(e[0]) === JSON.stringify({ week: '2026-W49', active: 1, forecasts: 2, ensembles: 1 }), JSON.stringify(e));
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

console.log('\nreporter — debounce sends by itself:');
{
  const store = fakeStore(), srv = fakeSend();
  const r = createUsageReporter({ store, now: () => T, send: srv.send, debounceMs: 20 });
  await r.noteActive();
  await new Promise((res) => setTimeout(res, 60));
  ok('sent after the quiet period', srv.bodies.length === 1 && srv.bodies[0].entries[0].active === 1);
}

// ---- server ----
function fakeD1({ failFirst = false } = {}) {
  const rows = new Map();
  let created = !failFirst;
  const db = {
    rows, ran: [],
    prepare(sql) {
      return {
        bind: (...args) => ({ sql, args }),
        run: async () => { db.ran.push(sql); if (/CREATE TABLE/.test(sql)) created = true; },
      };
    },
    async batch(stmts) {
      if (!created) throw new Error('no such table: usage_weekly');
      for (const { args: [week, cc, a, f, e] } of stmts) {
        const k = week + '|' + cc;
        const r = rows.get(k) || { active: 0, forecasts: 0, ensembles: 0 };
        rows.set(k, { active: r.active + a, forecasts: r.forecasts + f, ensembles: r.ensembles + e });
      }
    },
  };
  return db;
}
const post = (body, method = 'POST') => new Request('https://ridethewind.nz/api/usage', {
  method, headers: { 'content-type': 'application/json' },
  body: method === 'GET' ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
});
const good = { entries: [{ week: '2026-W49', active: 1, forecasts: 4, ensembles: 2 }] };

console.log('\nhandleUsageRequest:');
{
  const db = fakeD1();
  let res = await handleUsageRequest(post(good), { db, country: 'NZ', now: T });
  ok('204 on a good batch', res.status === 204);
  await handleUsageRequest(post(good), { db, country: 'NZ', now: T });
  await handleUsageRequest(post(good), { db, country: 'AU', now: T });
  ok('adds up per week and country', JSON.stringify(db.rows.get('2026-W49|NZ')) === JSON.stringify({ active: 2, forecasts: 8, ensembles: 4 }));
  ok('separate row per country', db.rows.get('2026-W49|AU')?.active === 1);
  await handleUsageRequest(post(good), { db, country: undefined, now: T });
  ok('missing country → XX', db.rows.get('2026-W49|XX')?.active === 1);
  ok('only week+country+counts kept', db.rows.size === 3 && Object.keys(db.rows.get('2026-W49|NZ')).length === 3);

  const fresh = fakeD1({ failFirst: true });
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

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
