-- Visitors: installs that opened the app in a week with no saved route yet.
-- The Worker also adds this column itself the first time it's missing.
ALTER TABLE usage_weekly ADD COLUMN visitors INTEGER NOT NULL DEFAULT 0;
