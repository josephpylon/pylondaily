// Cloudflare Pages Function: /api/daily
// Counts how everyone did on each day's Daily Drive, so the game can say "you beat X% of players today".
//
// GET  /api/daily?date=YYYY-MM-DD                  -> {"counts":{"<score>":n,...},"store":"d1"|"kv"}
// POST /api/daily?date=YYYY-MM-DD  {"s":score,"id":device}  -> same, after counting this result once
// score: a touchdown in n plays = 200 - n, otherwise the yards reached (0-99). Higher is better.
//
// Storage (Cloudflare dashboard > this Pages project > Settings > Bindings):
//   HM_DB    a D1 database (preferred). Tables are created on first use. One row per device per day is enforced
//            by the database itself and each score's total goes up in a single step, so results that arrive at
//            the same moment are all counted, and there's no daily write cap that a busy day could hit.
//   HM_STATS the older KV namespace. Days before D1_FROM stay entirely on KV (so a day is never split between
//            the two stores); from D1_FROM on, KV is only read and its counts for the day are added in.
// Privacy (about.html): the device ID is kept 3 days, a day's score counts 60 days.

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { "content-type": "application/json", "cache-control": "no-store" },
});

const DAY = 24 * 60 * 60 * 1000;
const D1_FROM = "2026-12-12";   // first Daily counted in D1; earlier days keep using KV as before
let tablesReady = false;   // per running instance; CREATE TABLE IF NOT EXISTS is safe to repeat

async function ensureTables(db) {
  if (tablesReady) return;
  await db.batch([
    db.prepare("CREATE TABLE IF NOT EXISTS daily_seen (date TEXT NOT NULL, device TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (date, device))"),
    db.prepare("CREATE TABLE IF NOT EXISTS daily_counts (date TEXT NOT NULL, score INTEGER NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (date, score))"),
    db.prepare("CREATE INDEX IF NOT EXISTS daily_seen_at ON daily_seen (at)"),
  ]);
  tablesReady = true;
}

async function kvCounts(env, date) {
  if (!env.HM_STATS) return {};
  try { return JSON.parse((await env.HM_STATS.get("d:" + date)) || "{}"); } catch (e) { return {}; }
}

async function d1Counts(db, date) {
  const { results } = await db.prepare("SELECT score, n FROM daily_counts WHERE date = ?").bind(date).all();
  const out = {};
  for (const r of results || []) out[r.score] = r.n;
  return out;
}

function addCounts(a, b) {
  const out = { ...a };
  for (const k in b) out[k] = (out[k] || 0) + (+b[k] || 0);
  return out;
}

export async function onRequest({ request, env, waitUntil }) {
  if (!env.HM_DB && !env.HM_STATS) return json({ error: "no storage bound (HM_DB or HM_STATS)" }, 500);
  const url = new URL(request.url);
  const date = url.searchParams.get("date") || "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return json({ error: "bad date" }, 400);

  let post = null;
  if (request.method === "POST") {
    const b = await request.json().catch(() => null);
    const s = b && Number.isInteger(b.s) && b.s >= 0 && b.s <= 200 ? b.s : null;
    const id = b && typeof b.id === "string" && /^[a-z0-9]{8,40}$/.test(b.id) ? b.id : null;
    if (s === null || !id) return json({ error: "bad result" }, 400);
    post = { s, id };
  } else if (request.method !== "GET") {
    return json({ error: "method" }, 405);
  }

  // ---------- D1 (from D1_FROM on) ----------
  if (env.HM_DB && date >= D1_FROM) {
    const db = env.HM_DB;
    await ensureTables(db);
    if (post) {
      const now = Date.now();
      // one result per device per day: the primary key turns a second try into "nothing inserted"
      const first = await db.prepare("INSERT OR IGNORE INTO daily_seen (date, device, at) VALUES (?, ?, ?)")
        .bind(date, post.id, now).run();
      if (first.meta && first.meta.changes === 1) {
        await db.prepare("INSERT INTO daily_counts (date, score, n) VALUES (?, ?, 1) ON CONFLICT (date, score) DO UPDATE SET n = n + 1")
          .bind(date, post.s).run();
      }
      // now and then, forget device IDs older than 3 days and counts older than 60 days
      if (Math.random() < 0.05) {
        const cutoff = new Date(now - 60 * DAY).toISOString().slice(0, 10);
        const tidy = db.batch([
          db.prepare("DELETE FROM daily_seen WHERE at < ?").bind(now - 3 * DAY),
          db.prepare("DELETE FROM daily_counts WHERE date < ?").bind(cutoff),
        ]).catch(() => {});
        if (waitUntil) waitUntil(tidy); else await tidy;
      }
    }
    const counts = addCounts(await d1Counts(db, date), await kvCounts(env, date));
    return json({ counts, store: "d1" });
  }

  // ---------- KV (days before D1_FROM, or no HM_DB) ----------
  if (!env.HM_STATS) return json({ counts: {}, store: "kv" });
  const key = "d:" + date;
  if (post) {
    const seenKey = "p:" + date + ":" + post.id;
    if (!(await env.HM_STATS.get(seenKey))) {
      const cur = JSON.parse((await env.HM_STATS.get(key)) || "{}");
      cur[post.s] = (cur[post.s] || 0) + 1;
      await env.HM_STATS.put(key, JSON.stringify(cur), { expirationTtl: 60 * 60 * 24 * 60 });
      await env.HM_STATS.put(seenKey, String(post.s), { expirationTtl: 60 * 60 * 24 * 3 });
    }
  }
  return json({ counts: await kvCounts(env, date), store: "kv" });
}
