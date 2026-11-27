-- The first migration. Apply it locally with `npm run migrate:local`. Money is stored as integer cents; ids stay below 2^53.
CREATE TABLE greetings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
