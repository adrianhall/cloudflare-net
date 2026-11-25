// Deterministic synthetic payloads (no D1 needed). The same generator runs in the Worker (to feed C#) and in Node
// (to compute expected checksums), so every strategy is checked against the same bytes.
function lcg(seed) {
  let s = seed >>> 0;
  return () => (s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296;
}

const NAMES = ["Ada Lovelace", "Grace Hopper", "Zoë Müller", "Søren Kierkegaard", "李雷", "Alan Turing", "Tux 🐧", "O'Brien"];

function makeRow(i, rnd) {
  const day = 1 + (i % 28);
  const hh = String(i % 24).padStart(2, "0");
  return {
    id: 100000 + i,
    name: `${NAMES[i % NAMES.length]} ${i}`,
    email: `user${i}@example.com`,
    score: Math.round(rnd() * 10000) / 100,
    active: rnd() < 0.7,
    created_at: `2026-11-${String(day).padStart(2, "0")}T${hh}:15:30Z`,
    note: rnd() < 0.25 ? null : i % 5 === 0 ? `said "hi" then left\n(line two) #${i}` : `regular note number ${i} lorem ipsum dolor sit`,
    qty: Math.floor(rnd() * 500),
  };
}

const meta = (n) => ({ duration: 0.31, rows_read: n, rows_written: 0, served_by: "WEUR" });

export function makeSmall() {
  return {
    id: 48151623,
    method: "POST",
    path: "/api/v2/orders/8841/items",
    user: { id: 1042, name: "Ada Lovelace" },
    tags: ["alpha", "beta", "gamma"],
    ratio: 0.8125,
    debug: false,
    note: "Quarterly report – résumé attached; please review the \"draft\" figures. The customer asked for a rebuilt estimate covering all three regions.",
  };
}

export function makeD1(rowCount) {
  const rnd = lcg(42);
  const results = Array.from({ length: rowCount }, (_, i) => makeRow(i, rnd));
  return { results, meta: meta(rowCount) };
}

/** Largest D1-shaped result whose UTF-8 JSON stays under 1 MiB (the Workflow step output limit). */
export function makeStep() {
  const limit = 1024 * 1024;
  const rnd = lcg(7);
  const enc = new TextEncoder();
  const results = [];
  let bytes = enc.encode(JSON.stringify({ results: [], meta: meta(99999) })).length;
  for (let i = 0; ; i++) {
    const row = makeRow(i, rnd);
    const add = enc.encode(JSON.stringify(row)).length + 1;
    if (bytes + add > limit) break;
    results.push(row);
    bytes += add;
  }
  return { results, meta: meta(results.length) };
}

export const COLUMNS = ["id", "name", "email", "score", "active", "created_at", "note", "qty"];

export function toRaw(d1) {
  return {
    columns: COLUMNS,
    rows: d1.results.map((r) => COLUMNS.map((c) => r[c])),
    meta: d1.meta,
  };
}

export const PAY = { small: 0, d1: 1, step: 2, raw: 3 };

/** name -> {object, text, bytes}. Built once per isolate on first use. */
export function buildPayload(name) {
  const object = name === "small" ? makeSmall() : name === "d1" ? makeD1(100) : name === "step" ? makeStep() : toRaw(makeD1(100));
  const text = JSON.stringify(object);
  return { object, text, bytes: new TextEncoder().encode(text) };
}

/** The checksum the C# `Check.Sum` computes, from the parsed JS object (independent of any .NET JSON code). */
export function expectedChecksum(name, o) {
  const len = (s) => (s == null ? 0 : s.length);
  if (name === "small") {
    return o.id + o.method.length + o.path.length + o.user.id + o.user.name.length + o.tags.length + Math.round(o.ratio * 1000) + (o.debug ? 1 : 0) + len(o.note);
  }
  const d = name === "raw" ? { results: o.rows.map((cells) => Object.fromEntries(o.columns.map((c, i) => [c, cells[i]]))), meta: o.meta } : o;
  let s = d.results.length + d.meta.rows_read + d.meta.rows_written + d.meta.served_by.length + Math.round(d.meta.duration * 1000);
  for (const r of d.results) s += r.id + r.name.length + r.email.length + Math.round(r.score * 100) + (r.active ? 1 : 0) + r.created_at.length + len(r.note) + r.qty;
  return s;
}
