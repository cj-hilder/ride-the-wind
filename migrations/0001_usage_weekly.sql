-- Anonymous weekly usage counts (src/lib/usageReport.js). One row per ISO week
-- and Cloudflare country code; only totals, nothing per user or per request.
-- The Worker also creates this table itself if it's missing.
CREATE TABLE IF NOT EXISTS usage_weekly (
  week TEXT NOT NULL,
  country TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 0,
  forecasts INTEGER NOT NULL DEFAULT 0,
  ensembles INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (week, country)
);
