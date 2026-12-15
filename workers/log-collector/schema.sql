-- D1 schema for the storysprout-logs database
CREATE TABLE IF NOT EXISTS logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  received_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  ts TEXT,
  app TEXT,
  version TEXT,
  device_id TEXT,
  session_id TEXT,
  level TEXT,
  event TEXT,
  message TEXT,
  stack TEXT,
  url TEXT,
  ua TEXT,
  ip_country TEXT,
  ctx TEXT
);
CREATE INDEX IF NOT EXISTS idx_logs_received ON logs(received_at);
CREATE INDEX IF NOT EXISTS idx_logs_level ON logs(level, received_at);
CREATE INDEX IF NOT EXISTS idx_logs_device ON logs(device_id, received_at);
CREATE INDEX IF NOT EXISTS idx_logs_event ON logs(event, received_at);
