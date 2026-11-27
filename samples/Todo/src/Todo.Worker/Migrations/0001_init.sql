-- Todo: the reference schema.
-- Ids are INTEGER (rowid alias, never beyond 2^53: D1 numbers pass through JavaScript doubles). Timestamps are ISO 8601 text written by the Worker
-- (so tests can fix the clock); due_date is a plain calendar date (yyyy-MM-dd).
CREATE TABLE todos (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  notes TEXT,
  completed INTEGER NOT NULL DEFAULT 0 CHECK (completed IN (0, 1)),
  due_date TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- The list is "newest first, optionally filtered by completed, resumed after a cursor id":
--   WHERE completed = ?1 AND id < ?2 ORDER BY id DESC LIMIT ?3
-- Without the filter the primary key serves the query; with it, this index does (equality on completed, then a range scan down the ids).
CREATE INDEX todos_completed_id ON todos (completed, id);
