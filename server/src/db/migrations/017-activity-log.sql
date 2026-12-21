-- Who did what, when, on which device. Every staff action that matters gets one row,
-- stamped with the login the server itself verified (not a name the browser sent).
CREATE TABLE IF NOT EXISTS activity_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
  employee_id INTEGER,
  employee_name TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL DEFAULT '',
  device TEXT NOT NULL DEFAULT '',
  action TEXT NOT NULL,
  table_number TEXT NOT NULL DEFAULT '',
  order_id INTEGER,
  detail TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_activity_at ON activity_log(at);
CREATE INDEX IF NOT EXISTS idx_activity_table ON activity_log(table_number, at);
CREATE INDEX IF NOT EXISTS idx_activity_employee ON activity_log(employee_id, at);
