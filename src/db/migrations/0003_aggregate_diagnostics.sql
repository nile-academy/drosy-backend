-- Only counters. The service never persists a diagnostic payload or device ID.
CREATE TABLE IF NOT EXISTS diagnostic_counts (
  app_id TEXT NOT NULL,
  environment TEXT NOT NULL,
  day TEXT NOT NULL,
  platform TEXT NOT NULL,
  version TEXT NOT NULL,
  operation TEXT NOT NULL,
  outcome TEXT NOT NULL,
  elapsed_bucket TEXT NOT NULL,
  observations INTEGER NOT NULL CHECK(observations > 0),
  PRIMARY KEY(app_id, environment, day, platform, version, operation, outcome, elapsed_bucket)
) WITHOUT ROWID;
