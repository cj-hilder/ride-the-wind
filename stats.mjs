// Prints the anonymous weekly usage counts from the live D1 database.
//   npm run stats            → weekly totals and the per-country breakdown
//   npm run stats -- 4       → only the last 4 weeks
// Needs wrangler signed in to the Cloudflare account (npx wrangler login).
import { execFileSync } from "node:child_process";

const DB = "ride-the-wind-usage";
const weeks = Math.max(1, Number(process.argv[2]) || 12);

function query(sql) {
  const out = execFileSync("npx", ["--yes", "wrangler", "d1", "execute", DB, "--remote", "--json", "--command", sql], {
    encoding: "utf8", stdio: ["ignore", "pipe", "inherit"],
  });
  return JSON.parse(out)[0].results;
}

const rows = query(
  `SELECT week, country, active, visitors, forecasts, ensembles FROM usage_weekly
   WHERE week IN (SELECT DISTINCT week FROM usage_weekly ORDER BY week DESC LIMIT ${weeks})
   ORDER BY week DESC, active DESC, forecasts DESC`);

if (!rows.length) { console.log("No usage counts yet."); process.exit(0); }

const pad = (v, n) => String(v).padStart(n);
const byWeek = new Map();
for (const r of rows) (byWeek.get(r.week) || byWeek.set(r.week, []).get(r.week)).push(r);

console.log("\nWeek       Users  Visitors  Forecasts  Ensembles  Countries");
for (const [week, rs] of byWeek) {
  const sum = (k) => rs.reduce((a, r) => a + r[k], 0);
  console.log(`${week}  ${pad(sum("active"), 5)}  ${pad(sum("visitors"), 8)}  ${pad(sum("forecasts"), 9)}  ${pad(sum("ensembles"), 9)}  ${pad(rs.length, 9)}`);
}
for (const [week, rs] of byWeek) {
  console.log(`\n${week}`);
  for (const r of rs) console.log(`  ${r.country}  users ${pad(r.active, 5)}  visitors ${pad(r.visitors, 5)}  forecasts ${pad(r.forecasts, 7)}  ensembles ${pad(r.ensembles, 7)}`);
}
console.log("\nUsers = installs with a saved route that opened the app that week. Visitors = installs that opened it with no saved route yet.\nForecasts = Open-Meteo forecast requests (one per station).");
