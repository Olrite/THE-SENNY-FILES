import { fetchB2Object } from "./b2.js";

const PAGE_SIZE = 24;
const LIVE_WINDOW_MS = 10 * 60 * 1000;
const D1_BATCH_SIZE = 200;

function downscalePolicy(env) {
  return {
    afterDays: Number(env.DOWNSCALE_AFTER_DAYS || 90),
    noticeDays: Number(env.DOWNSCALE_NOTICE_DAYS || 7),
    height: Number(env.DOWNSCALE_HEIGHT || 720),
  };
}

/** Due date for a stored VOD that is still above the long-term resolution, or null if it won't be downscaled. */
function downscaleDueAt(vod, policy) {
  if (!vod.video_key || !vod.archived_at || vod.downscaled_at || !(vod.height > policy.height)) return null;
  return new Date(Date.parse(vod.archived_at) + policy.afterDays * 86400000).toISOString();
}

function withDownscale(vod, policy, now = Date.now()) {
  const due = downscaleDueAt(vod, policy);
  vod.downscale_due_at = due;
  vod.downscale_notice = !!due && now >= Date.parse(due) - policy.noticeDays * 86400000;
  vod.downscale_height = policy.height;
  return vod;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    try {
      if (url.pathname.startsWith("/media/")) return await handleMedia(request, env, ctx, url);
      if (url.pathname.startsWith("/api/ingest/")) return await handleIngest(request, env, url);
      if (url.pathname.startsWith("/api/")) return await handleApi(request, env, url);
      return env.ASSETS.fetch(request);
    } catch (err) {
      console.error(JSON.stringify({ message: "request failed", path: url.pathname, error: String(err?.stack || err) }));
      return json({ error: "Internal error" }, 500);
    }
  },
};

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  });
}

function ignoredChatters(env) {
  return JSON.stringify(
    (env.IGNORED_CHATTERS || "")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

async function handleApi(request, env, url) {
  if (request.method !== "GET") return json({ error: "Method not allowed" }, 405);
  const cache = { "cache-control": "public, max-age=60" };

  if (url.pathname === "/api/vods") {
    const page = Math.max(1, Number.parseInt(url.searchParams.get("page") || "1", 10) || 1);
    const q = (url.searchParams.get("q") || "").trim();
    const where = q ? "WHERE v.title LIKE ?1 OR v.game LIKE ?1" : "";
    const binds = q ? [`%${q}%`] : [];
    const total = await env.DB.prepare(`SELECT COUNT(*) AS n FROM vods v ${where}`).bind(...binds).first("n");
    const { results } = await env.DB.prepare(
      `SELECT v.id, v.title, v.game, v.created_at, v.duration_seconds, v.thumbnail_key, v.thumbnail_url, v.height,
              v.video_key, v.archived_at, v.downscaled_at,
              v.video_key IS NOT NULL AS archived, s.message_count
       FROM vods v LEFT JOIN vod_chat_stats s ON s.vod_id = v.id
       ${where}
       ORDER BY v.created_at DESC
       LIMIT ${PAGE_SIZE} OFFSET ${(page - 1) * PAGE_SIZE}`,
    )
      .bind(...binds)
      .all();
    const policy = downscalePolicy(env);
    return json({ page, page_size: PAGE_SIZE, total, vods: results.map((v) => withDownscale(v, policy)) }, 200, cache);
  }

  const chatMatch = /^\/api\/vods\/(\d+)\/chat$/.exec(url.pathname);
  if (chatMatch) return await twitchVodChat(chatMatch[1], url);

  const vodMatch = /^\/api\/vods\/(\d+)$/.exec(url.pathname);
  if (vodMatch) {
    const vod = await env.DB.prepare(
      `SELECT v.*, s.message_count, s.unique_chatters, s.bits, s.timeline
       FROM vods v LEFT JOIN vod_chat_stats s ON s.vod_id = v.id WHERE v.id = ?`,
    )
      .bind(vodMatch[1])
      .first();
    if (!vod) return json({ error: "VOD not found" }, 404);
    const { results: topChatters } = await env.DB.prepare(
      `SELECT display_name, message_count FROM chatter_counts
       WHERE vod_id = ? AND user_login NOT IN (SELECT value FROM json_each(?))
       ORDER BY message_count DESC LIMIT 10`,
    )
      .bind(vod.id, ignoredChatters(env))
      .all();
    const { results: topEmotes } = await env.DB.prepare(
      `SELECT emote, emote_id, use_count FROM emote_counts WHERE vod_id = ? ORDER BY use_count DESC LIMIT 10`,
    )
      .bind(vod.id)
      .all();
    vod.chapters = JSON.parse(vod.chapters || "[]");
    vod.timeline = JSON.parse(vod.timeline || "[]");
    return json({ ...withDownscale(vod, downscalePolicy(env)), top_chatters: topChatters, top_emotes: topEmotes }, 200, cache);
  }

  if (url.pathname === "/api/live") {
    const sample = await env.DB.prepare(`SELECT * FROM stream_samples ORDER BY sampled_at DESC LIMIT 1`).first();
    const live = !!sample && Date.now() - Date.parse(sample.sampled_at) < LIVE_WINDOW_MS;
    return json({ live, stream: live ? sample : null }, 200, { "cache-control": "public, max-age=30" });
  }

  if (url.pathname === "/api/stats") return json(await buildStats(env), 200, { "cache-control": "public, max-age=300" });

  return json({ error: "Not found" }, 404);
}

async function buildStats(env) {
  const ignored = ignoredChatters(env);
  const [totals, chatTotals, topChatters, topEmotes, vods, streams] = await env.DB.batch([
    env.DB.prepare(
      `SELECT COUNT(*) AS vod_count, COALESCE(SUM(duration_seconds), 0) AS seconds_archived
       FROM vods WHERE video_key IS NOT NULL`,
    ),
    env.DB.prepare(
      `SELECT COALESCE(SUM(message_count), 0) AS messages, COALESCE(SUM(bits), 0) AS bits,
              (SELECT COUNT(DISTINCT user_login) FROM chatter_counts
               WHERE user_login NOT IN (SELECT value FROM json_each(?1))) AS unique_chatters
       FROM vod_chat_stats`,
    ).bind(ignored),
    env.DB.prepare(
      `SELECT user_login, MAX(display_name) AS display_name, SUM(message_count) AS message_count,
              COUNT(*) AS streams_attended
       FROM chatter_counts
       WHERE user_login NOT IN (SELECT value FROM json_each(?1))
       GROUP BY user_login ORDER BY message_count DESC LIMIT 25`,
    ).bind(ignored),
    env.DB.prepare(
      `SELECT emote, MAX(emote_id) AS emote_id, SUM(use_count) AS use_count
       FROM emote_counts GROUP BY emote ORDER BY use_count DESC LIMIT 25`,
    ),
    env.DB.prepare(
      `SELECT v.id, v.title, v.game, v.chapters, v.created_at, v.duration_seconds,
              s.message_count, s.unique_chatters
       FROM vods v LEFT JOIN vod_chat_stats s ON s.vod_id = v.id
       ORDER BY v.created_at DESC LIMIT 500`,
    ),
    env.DB.prepare(
      `SELECT stream_id, MIN(started_at) AS started_at, MAX(sampled_at) AS last_seen,
              MAX(viewer_count) AS peak_viewers, CAST(ROUND(AVG(viewer_count)) AS INTEGER) AS avg_viewers
       FROM stream_samples GROUP BY stream_id ORDER BY started_at DESC LIMIT 100`,
    ),
  ]);

  const categorySeconds = new Map();
  for (const vod of vods.results) {
    const chapters = JSON.parse(vod.chapters || "[]");
    if (chapters.length) {
      for (const ch of chapters) {
        const game = ch.game || "Unknown";
        categorySeconds.set(game, (categorySeconds.get(game) || 0) + (ch.length_seconds || 0));
      }
    } else {
      const game = vod.game || "Unknown";
      categorySeconds.set(game, (categorySeconds.get(game) || 0) + vod.duration_seconds);
    }
    delete vod.chapters;
  }
  const categories = [...categorySeconds.entries()]
    .map(([game, seconds]) => ({ game, seconds }))
    .sort((a, b) => b.seconds - a.seconds)
    .slice(0, 15);

  return {
    totals: { ...totals.results[0], ...chatTotals.results[0] },
    top_chatters: topChatters.results,
    top_emotes: topEmotes.results,
    categories,
    vods: vods.results,
    streams: streams.results,
  };
}

// Twitch does not allow embedding chat replay. This public persisted query is what Twitch's own
// VOD page uses, so an unarchived broadcast can still show that stream's chat.
const TWITCH_WEB_CLIENT_ID = "kimne78kx3ncx6brgo4mv6wki5h1ko";
const VOD_COMMENTS_HASH = "b70a3591ff0f4e0313d126c6a1502d79a1c02baebb288227c582044aa76adf6a";

async function twitchVodChat(videoId, url) {
  const cursor = url.searchParams.get("cursor");
  const offset = Math.max(0, Number.parseInt(url.searchParams.get("offset") || "0", 10) || 0);
  const variables = cursor ? { videoID: videoId, cursor } : { videoID: videoId, contentOffsetSeconds: offset };
  const upstream = await fetch("https://gql.twitch.tv/gql", {
    method: "POST",
    headers: { "Client-ID": TWITCH_WEB_CLIENT_ID, "Content-Type": "application/json" },
    body: JSON.stringify({
      operationName: "VideoCommentsByOffsetOrCursor",
      variables,
      extensions: { persistedQuery: { version: 1, sha256Hash: VOD_COMMENTS_HASH } },
    }),
  });
  if (!upstream.ok) return json({ error: "Twitch chat unavailable" }, 502);
  const payload = await upstream.json();
  const comments = payload?.data?.video?.comments;
  if (!comments) return json({ error: "Twitch chat unavailable" }, 502);

  const normalized = [];
  for (const edge of comments.edges || []) {
    const node = edge?.node;
    const name = node?.commenter?.displayName;
    if (!name) continue;
    const fragments = (node.message?.fragments || []).map((frag) => {
      const emoteId = frag.emote?.emoteID || frag.emoticon?.emoticonID;
      return emoteId ? [emoteId, frag.text || ""] : frag.text || "";
    });
    normalized.push([node.contentOffsetSeconds || 0, name, node.message?.userColor || null, fragments]);
  }
  const last = comments.edges?.[comments.edges.length - 1];
  return json(
    { comments: normalized, cursor: last?.cursor || null, has_next: !!comments.pageInfo?.hasNextPage },
    200,
    { "cache-control": "public, max-age=60" },
  );
}

// ---------------------------------------------------------------------------
// Ingest API (called by the archiver, bearer-token protected)
// ---------------------------------------------------------------------------

async function timingSafeEqual(a, b) {
  const enc = new TextEncoder();
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(a)),
    crypto.subtle.digest("SHA-256", enc.encode(b)),
  ]);
  return crypto.subtle.timingSafeEqual(ha, hb);
}

async function handleIngest(request, env, url) {
  const token = (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  if (!env.INGEST_TOKEN || !token || !(await timingSafeEqual(token, env.INGEST_TOKEN))) {
    return json({ error: "Unauthorized" }, 401);
  }

  if (url.pathname === "/api/ingest/vod-ids" && request.method === "GET") {
    const { results } = await env.DB.prepare(`SELECT id FROM vods WHERE video_key IS NOT NULL`).all();
    return json({ ids: results.map((r) => r.id) });
  }

  if (url.pathname === "/api/ingest/twitch-vods" && request.method === "POST") {
    await syncTwitchVods(env, await request.json());
    return json({ ok: true });
  }

  if (url.pathname === "/api/ingest/sample" && request.method === "POST") {
    const s = await request.json();
    await env.DB.prepare(
      `INSERT OR REPLACE INTO stream_samples (stream_id, sampled_at, viewer_count, game, title, started_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
      .bind(String(s.stream_id), s.sampled_at || new Date().toISOString(), s.viewer_count | 0, s.game ?? null, s.title ?? null, s.started_at)
      .run();
    return json({ ok: true });
  }

  if (url.pathname === "/api/ingest/vod" && request.method === "POST") {
    await ingestVod(env, await request.json());
    return json({ ok: true });
  }

  if (url.pathname === "/api/ingest/downscale-candidates" && request.method === "GET") {
    const policy = downscalePolicy(env);
    const cutoff = new Date(Date.now() - policy.afterDays * 86400000).toISOString();
    const { results } = await env.DB.prepare(
      `SELECT id, video_key, height, width, size_bytes, archived_at
       FROM vods
       WHERE video_key IS NOT NULL AND downscaled_at IS NULL AND height > ?1 AND archived_at <= ?2
       ORDER BY archived_at ASC`,
    )
      .bind(policy.height, cutoff)
      .all();
    return json({ height: policy.height, vods: results });
  }

  const downscaleMatch = /^\/api\/ingest\/vod\/(\d+)\/downscaled$/.exec(url.pathname);
  if (downscaleMatch && request.method === "POST") {
    const body = await request.json();
    await env.DB.prepare(
      `UPDATE vods SET width = ?, height = ?, size_bytes = ?, downscaled_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
       WHERE id = ? AND video_key IS NOT NULL`,
    )
      .bind(body.width ?? null, body.height ?? null, body.size_bytes ?? null, downscaleMatch[1])
      .run();
    return json({ ok: true });
  }

  const deleteMatch = /^\/api\/ingest\/vod\/(\d+)$/.exec(url.pathname);
  if (deleteMatch && request.method === "DELETE") {
    await env.DB.batch(
      ["chatter_counts", "emote_counts", "vod_chat_stats"].map((t) =>
        env.DB.prepare(`DELETE FROM ${t} WHERE vod_id = ?`).bind(deleteMatch[1]),
      ).concat(env.DB.prepare(`DELETE FROM vods WHERE id = ?`).bind(deleteMatch[1])),
    );
    return json({ ok: true });
  }

  return json({ error: "Not found" }, 404);
}

function gameFromSamples(env, streamId) {
  if (!streamId) return null;
  return env.DB.prepare(
    `SELECT game FROM stream_samples WHERE stream_id = ? AND game IS NOT NULL
     GROUP BY game ORDER BY COUNT(*) DESC LIMIT 1`,
  )
    .bind(String(streamId))
    .first("game");
}

/**
 * Registers VODs that are on Twitch but not archived yet, so they show up on the site with Twitch's player.
 * When `complete` is true, `videos` is every VOD currently on Twitch, and unarchived rows for VODs Twitch
 * has since deleted are removed (archived VODs are always kept).
 */
async function syncTwitchVods(env, { videos, complete }) {
  const statements = [];
  for (const v of videos || []) {
    const game = await gameFromSamples(env, v.stream_id);
    statements.push(
      env.DB.prepare(
        `INSERT INTO vods (id, stream_id, title, game, created_at, duration_seconds, twitch_view_count, thumbnail_url)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
         ON CONFLICT (id) DO UPDATE SET
           title = excluded.title,
           game = COALESCE(vods.game, excluded.game),
           duration_seconds = CASE WHEN vods.video_key IS NULL THEN excluded.duration_seconds ELSE vods.duration_seconds END,
           twitch_view_count = excluded.twitch_view_count,
           thumbnail_url = COALESCE(excluded.thumbnail_url, vods.thumbnail_url)`,
      ).bind(
        String(v.id), v.stream_id ? String(v.stream_id) : null, v.title, game ?? null, v.created_at,
        v.duration_seconds | 0, v.view_count ?? null, v.thumbnail_url || null,
      ),
    );
  }
  if (complete) {
    statements.push(
      env.DB.prepare(`DELETE FROM vods WHERE video_key IS NULL AND id NOT IN (SELECT value FROM json_each(?))`).bind(
        JSON.stringify((videos || []).map((v) => String(v.id))),
      ),
    );
  }
  for (let i = 0; i < statements.length; i += D1_BATCH_SIZE) {
    await env.DB.batch(statements.slice(i, i + D1_BATCH_SIZE));
  }
}

async function ingestVod(env, { vod, chat }) {
  const chapters = vod.chapters || [];
  let game = vod.game;
  if (!game && chapters.length) {
    game = [...chapters].sort((a, b) => (b.length_seconds || 0) - (a.length_seconds || 0))[0].game;
  }
  if (!game) game = await gameFromSamples(env, vod.stream_id);

  const statements = [
    env.DB.prepare(
      `INSERT OR REPLACE INTO vods (id, stream_id, title, game, chapters, created_at, duration_seconds,
         twitch_view_count, width, height, size_bytes, video_key, thumbnail_key, thumbnail_url, chat_key, archived_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))`,
    ).bind(
      String(vod.id), vod.stream_id ? String(vod.stream_id) : null, vod.title, game ?? null, JSON.stringify(chapters),
      vod.created_at, vod.duration_seconds | 0, vod.twitch_view_count ?? null, vod.width ?? null, vod.height ?? null,
      vod.size_bytes ?? null, vod.video_key, vod.thumbnail_key ?? null, vod.thumbnail_url ?? null, vod.chat_key ?? null,
    ),
    env.DB.prepare(`DELETE FROM chatter_counts WHERE vod_id = ?`).bind(String(vod.id)),
    env.DB.prepare(`DELETE FROM emote_counts WHERE vod_id = ?`).bind(String(vod.id)),
  ];

  if (chat) {
    statements.push(
      env.DB.prepare(
        `INSERT OR REPLACE INTO vod_chat_stats (vod_id, message_count, unique_chatters, bits, timeline) VALUES (?, ?, ?, ?, ?)`,
      ).bind(String(vod.id), chat.message_count | 0, chat.unique_chatters | 0, chat.bits | 0, JSON.stringify(chat.timeline || [])),
    );
    for (const c of chat.chatters || []) {
      statements.push(
        env.DB.prepare(
          `INSERT OR REPLACE INTO chatter_counts (vod_id, user_login, display_name, message_count) VALUES (?, ?, ?, ?)`,
        ).bind(String(vod.id), String(c.login).toLowerCase(), c.display_name || c.login, c.count | 0),
      );
    }
    for (const e of chat.emotes || []) {
      statements.push(
        env.DB.prepare(`INSERT OR REPLACE INTO emote_counts (vod_id, emote, emote_id, use_count) VALUES (?, ?, ?, ?)`).bind(
          String(vod.id), e.name, e.id ?? null, e.count | 0,
        ),
      );
    }
  }

  for (let i = 0; i < statements.length; i += D1_BATCH_SIZE) {
    await env.DB.batch(statements.slice(i, i + D1_BATCH_SIZE));
  }
}

// ---------------------------------------------------------------------------
// Media proxy: streams private B2 objects through Cloudflare (B2 -> Cloudflare egress is free)
// ---------------------------------------------------------------------------

async function handleMedia(request, env, ctx, url) {
  if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method not allowed", { status: 405 });
  const key = decodeURIComponent(url.pathname.slice("/media/".length));
  if (!/^vods\/\d+\/[\w.-]+$/.test(key)) return new Response("Not found", { status: 404 });

  const range = request.headers.get("range");
  const cacheable = request.method === "GET" && !range && !key.endsWith(".mp4");
  const cache = caches.default;
  const cacheKey = new Request(url.toString(), { method: "GET" });
  if (cacheable) {
    const hit = await cache.match(cacheKey);
    if (hit) return hit;
  }

  const upstream = await fetchB2Object(env, key, { method: request.method, range });
  if (upstream.status === 404 || upstream.status === 403) return new Response("Not found", { status: 404 });
  if (!upstream.ok && upstream.status !== 206) {
    console.error(JSON.stringify({ message: "b2 fetch failed", key, status: upstream.status }));
    return new Response("Upstream error", { status: 502 });
  }

  const headers = new Headers();
  for (const h of ["content-type", "content-length", "content-range", "etag", "last-modified"]) {
    const v = upstream.headers.get(h);
    if (v) headers.set(h, v);
  }
  headers.set("accept-ranges", "bytes");
  headers.set("cache-control", "public, max-age=86400");

  const response = new Response(upstream.body, { status: upstream.status, headers });
  if (cacheable && upstream.status === 200) ctx.waitUntil(cache.put(cacheKey, response.clone()));
  return response;
}
