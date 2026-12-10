// Wish book for abrathinavel.com
// Static files in /public are served by Workers Static Assets.
// This Worker only answers /api/wishes and stores wishes in one SQLite-backed Durable Object.

import { DurableObject } from "cloudflare:workers";

const MAX_NAME = 40;
const MAX_TEXT = 400;
const PENS = 4;
const INKS = 6;
const PER_HOUR_LIMIT = 5;   // wishes per connection per hour
const MAX_WISHES = 2000;
const LIKES_PER_HOUR = 300; // likes per connection per hour
const VISITOR = /^[0-9a-f-]{36}$/;

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });

async function sha256(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export class WishBook extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS wishes (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      text TEXT NOT NULL,
      pen INTEGER NOT NULL,
      ink INTEGER NOT NULL,
      at INTEGER NOT NULL,
      key TEXT NOT NULL,
      who TEXT NOT NULL
    )`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS likes (
      wish_id TEXT NOT NULL,
      v TEXT NOT NULL,
      who TEXT NOT NULL,
      at INTEGER NOT NULL,
      PRIMARY KEY (wish_id, v)
    )`);
  }

  list(v) {
    return this.sql.exec(
      `SELECT w.id, w.name, w.text, w.pen, w.ink, w.at,
        (SELECT COUNT(*) FROM likes l WHERE l.wish_id = w.id) AS likes,
        EXISTS (SELECT 1 FROM likes l WHERE l.wish_id = w.id AND l.v = ?) AS liked
       FROM wishes w ORDER BY w.at`, v || ""
    ).toArray().map((r) => ({ ...r, liked: Boolean(r.liked) }));
  }

  like(id, v, on, who) {
    const exists = this.sql.exec("SELECT COUNT(*) AS c FROM wishes WHERE id = ?", id).one().c;
    if (!exists) return { error: "That wish is no longer on the card." };
    if (on) {
      const since = Date.now() - 3600 * 1000;
      const recent = this.sql.exec("SELECT COUNT(*) AS c FROM likes WHERE who = ? AND at > ?", who, since).one().c;
      if (recent >= LIKES_PER_HOUR) return { error: "Too many likes from this connection. Try again later." };
      this.sql.exec("INSERT OR IGNORE INTO likes (wish_id, v, who, at) VALUES (?, ?, ?, ?)", id, v, who, Date.now());
    } else {
      this.sql.exec("DELETE FROM likes WHERE wish_id = ? AND v = ?", id, v);
    }
    const likes = this.sql.exec("SELECT COUNT(*) AS c FROM likes WHERE wish_id = ?", id).one().c;
    const liked = this.sql.exec("SELECT COUNT(*) AS c FROM likes WHERE wish_id = ? AND v = ?", id, v).one().c > 0;
    return { likes, liked };
  }

  add(w, who) {
    const since = Date.now() - 3600 * 1000;
    const recent = this.sql.exec("SELECT COUNT(*) AS c FROM wishes WHERE who = ? AND at > ?", who, since).one().c;
    if (recent >= PER_HOUR_LIMIT) return { error: "You've sent a few wishes already. Please try again a little later." };
    const total = this.sql.exec("SELECT COUNT(*) AS c FROM wishes").one().c;
    if (total >= MAX_WISHES) return { error: "The card is full. Please send your wish on WhatsApp." };
    const id = crypto.randomUUID();
    const key = crypto.randomUUID();
    this.sql.exec(
      "INSERT INTO wishes (id, name, text, pen, ink, at, key, who) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      id, w.name, w.text, w.pen, w.ink, Date.now(), key, who
    );
    return { id, key };
  }

  remove(id, key, isAdmin) {
    const before = this.sql.exec("SELECT COUNT(*) AS c FROM wishes WHERE id = ?", id).one().c;
    if (!before) return false;
    if (isAdmin) this.sql.exec("DELETE FROM wishes WHERE id = ?", id);
    else this.sql.exec("DELETE FROM wishes WHERE id = ? AND key = ?", id, key);
    const gone = this.sql.exec("SELECT COUNT(*) AS c FROM wishes WHERE id = ?", id).one().c === 0;
    if (gone) this.sql.exec("DELETE FROM likes WHERE wish_id = ?", id);
    return gone;
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/wishes")) return new Response("Not found", { status: 404 });

    // Only accept writes from this site's own pages.
    if (request.method !== "GET") {
      const origin = request.headers.get("origin");
      if (origin && new URL(origin).host !== url.host) return json({ error: "Not allowed" }, 403);
    }

    const book = env.WISHES.get(env.WISHES.idFromName("card"));

    if (url.pathname === "/api/wishes" && request.method === "GET") {
      const v = url.searchParams.get("v") || "";
      return json({ wishes: await book.list(VISITOR.test(v) ? v : "") });
    }

    if (url.pathname === "/api/wishes" && request.method === "POST") {
      const raw = await request.text();
      if (raw.length > 4000) return json({ error: "That wish is too long." }, 413);
      let body;
      try { body = JSON.parse(raw); } catch { return json({ error: "Something went wrong. Please try again." }, 400); }
      if (body.hp) return json({ id: crypto.randomUUID(), key: "" }, 201); // honeypot: quietly drop bots
      const name = String(body.name ?? "").trim().slice(0, MAX_NAME);
      const text = String(body.text ?? "").trim().slice(0, MAX_TEXT);
      const pen = Number.isInteger(body.pen) && body.pen >= 0 && body.pen < PENS ? body.pen : 0;
      const ink = Number.isInteger(body.ink) && body.ink >= 0 && body.ink < INKS ? body.ink : 0;
      if (!name || !text) return json({ error: "Please add your wish and your name." }, 400);
      const who = await sha256((request.headers.get("cf-connecting-ip") || "unknown") + "|abrathinavel");
      const result = await book.add({ name, text, pen, ink }, who);
      return result.error ? json(result, 429) : json(result, 201);
    }

    const lm = url.pathname.match(/^\/api\/wishes\/([0-9a-f-]{36})\/like$/);
    if (lm && request.method === "POST") {
      let body;
      try { body = JSON.parse(await request.text()); } catch { return json({ error: "Something went wrong." }, 400); }
      const v = String(body.v || "");
      if (!VISITOR.test(v)) return json({ error: "Something went wrong." }, 400);
      const who = await sha256((request.headers.get("cf-connecting-ip") || "unknown") + "|abrathinavel");
      const result = await book.like(lm[1], v, body.on !== false, who);
      return result.error ? json(result, 429) : json(result);
    }

    const m = url.pathname.match(/^\/api\/wishes\/([0-9a-f-]{36})$/);
    if (m && request.method === "DELETE") {
      // No moderation: only the person who wrote a wish (holding its key) can remove it.
      const key = request.headers.get("x-wish-key") || "";
      if (!key) return json({ error: "Not allowed" }, 403);
      const ok = await book.remove(m[1], key, false);
      return ok ? json({ ok: true }) : json({ error: "Not allowed" }, 403);
    }

    return json({ error: "Not found" }, 404);
  },
};
