-- Fulfilment: the status the OrderWorkflow keeps per order and the events recorded for it (the queue consumer's "placed" and the workflow's status changes).
-- Separate tables: the orders table and its JSON stay as they were in 0001.
CREATE TABLE order_status (
  order_id INTEGER PRIMARY KEY,
  status TEXT NOT NULL,
  detail TEXT,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE order_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL,
  kind TEXT NOT NULL,
  body TEXT,
  recorded_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX order_events_order ON order_events (order_id, id);
