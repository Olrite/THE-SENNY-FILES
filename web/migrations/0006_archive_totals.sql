-- Cached table sizes for the dashboard, so polling does not recount large tables.
CREATE TABLE IF NOT EXISTS archive_totals (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  updated_at TEXT NOT NULL,
  payload TEXT NOT NULL
);
