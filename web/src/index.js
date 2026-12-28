import { fetchB2Object } from "./b2.js";
import { handleAdmin, isAdminPath, storeArchiverStatus } from "./admin.js";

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
  if (!vod.video_key || !vod.created_at || vod.downscaled_at || !(vod.height > policy.height)) return null;
  return new Date(Date.parse(vod.created_at) + policy.afterDays * 86400000).toISOString();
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
      if (isAdminPath(url.pathname)) return await handleAdmin(request, env, url);
      if (url.pathname.startsWith("/api/")) return await cachedApi(request, env, url);
      if (url.pathname === "/vod" || url.pathname === "/vod.html") return await handleVodPage(request, env, url);
      if (isSharePage(url.pathname)) return await handleSharePage(request, env, url);
      return env.ASSETS.fetch(request);
    } catch (err) {
      console.error(JSON.stringify({ message: "request failed", path: url.pathname, error: String(err?.stack || err) }));
      if (String(err?.message || err).includes("exceeded D1's free tier daily row read limit")) {
        return json({ error: "The archive database hit today's free read limit. It resets at midnight UTC." }, 503);
      }
      return json({ error: "Internal error" }, 500);
    }
  },
};

const SHARE_DESCRIPTION = "Watch past broadcasts and view chat statistics. The archive of sennyk4's Twitch streams.";

class ShareAttr {
  constructor(value) {
    this.value = value;
  }
  element(element) {
    element.setAttribute("content", this.value);
  }
}

class ShareTitle {
  constructor(value) {
    this.value = value;
  }
  element(element) {
    element.setInnerContent(this.value);
  }
}

function isSharePage(pathname) {
  return pathname === "/" || pathname === "/index.html" || pathname === "/stats" || pathname === "/stats.html";
}

function sharePageUrl(url) {
  if (url.pathname === "/index.html") return `${url.origin}/`;
  if (url.pathname === "/stats.html") return `${url.origin}/stats`;
  return `${url.origin}${url.pathname}`;
}

function rewriteShareUrls(response, pageUrl, imageUrl) {
  return new HTMLRewriter()
    .on('meta[property="og:url"]', new ShareAttr(pageUrl))
    .on('meta[property="og:image"]', new ShareAttr(imageUrl))
    .on('meta[name="twitter:image"]', new ShareAttr(imageUrl))
    .transform(response);
}

function htmlResponse(request, rewritten) {
  const headers = new Headers(rewritten.headers);
  headers.set("content-type", "text/html; charset=utf-8");
  headers.set("cache-control", "public, max-age=60");
  return new Response(request.method === "HEAD" ? null : rewritten.body, { status: rewritten.status, headers });
}

/** Social crawlers read these tags from the HTML, so point them at the host that was requested. */
async function handleSharePage(request, env, url) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Method not allowed", { status: 405 });
  }
  const asset = await env.ASSETS.fetch(request);
  const type = asset.headers.get("content-type") || "";
  if (!type.includes("text/html")) return asset;
  return htmlResponse(request, rewriteShareUrls(asset, sharePageUrl(url), `${url.origin}/og.jpg`));
}

/** Social crawlers do not run the VOD page script, so the share title is written into the HTML here. */
async function handleVodPage(request, env, url) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Method not allowed", { status: 405 });
  }
  const id = url.searchParams.get("id") || "";
  let title = "THE SENNY FILES";
  if (/^\d+$/.test(id)) {
    const row = await env.DB.prepare("SELECT title FROM vods WHERE id = ?").bind(id).first();
    if (row?.title) title = row.title;
  }
  const pageUrl = `${url.origin}/vod${id ? `?id=${encodeURIComponent(id)}` : ""}`;
  const imageUrl = `${url.origin}/og.jpg`;
  const asset = await env.ASSETS.fetch(new URL("/vod.html", url.origin));
  const rewritten = new HTMLRewriter()
    .on("title", new ShareTitle(title))
    .on('meta[name="description"]', new ShareAttr(SHARE_DESCRIPTION))
    .on('meta[property="og:title"]', new ShareAttr(title))
    .on('meta[property="og:description"]', new ShareAttr(SHARE_DESCRIPTION))
    .on('meta[property="og:url"]', new ShareAttr(pageUrl))
    .on('meta[property="og:image"]', new ShareAttr(imageUrl))
    .on('meta[name="twitter:title"]', new ShareAttr(title))
    .on('meta[name="twitter:description"]', new ShareAttr(SHARE_DESCRIPTION))
    .on('meta[name="twitter:image"]', new ShareAttr(imageUrl))
    .transform(asset);
  return htmlResponse(request, rewritten);
}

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

function apiCacheTtl(pathname) {
  if (pathname === "/api/stats") return 300;
  if (pathname === "/api/vods" || pathname === "/api/categories" || /^\/api\/vods\/\d+$/.test(pathname)) return 60;
  return 0;
}

function apiCacheKey(url) {
  return new Request(`https://sk4.lol${url.pathname}${url.search}`, { method: "GET" });
}

async function cachedApi(request, env, url) {
  const ttl = request.method === "GET" ? apiCacheTtl(url.pathname) : 0;
  if (ttl) {
    const hit = await caches.default.match(apiCacheKey(url));
    if (hit) return hit;
  }
  const response = await handleApi(request, env, url);
  if (!ttl || !response.ok) return response;
  const headers = new Headers(response.headers);
  headers.set("cache-control", `public, max-age=${ttl}`);
  const stored = new Response(response.body, { status: response.status, headers });
  await caches.default.put(apiCacheKey(url), stored.clone());
  return stored;
}

async function handleApi(request, env, url) {
  if (request.method !== "GET") return json({ error: "Method not allowed" }, 405);
  const cache = { "cache-control": "public, max-age=60" };

  if (url.pathname === "/api/vods") {
    await backfillVodCategories(env);
    const page = Math.max(1, Number.parseInt(url.searchParams.get("page") || "1", 10) || 1);
    const q = (url.searchParams.get("q") || "").trim();
    const title = (url.searchParams.get("title") || "").trim();
    const category = (url.searchParams.get("category") || "").trim();
    const status = url.searchParams.get("status") || "";
    const sort = url.searchParams.get("sort") || "new";
    const date = url.searchParams.get("date") || "";
    const tz = Number.parseInt(url.searchParams.get("tz") || "0", 10);
    if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) return json({ error: "Date must be YYYY-MM-DD" }, 400);
    if (!Number.isInteger(tz) || tz < -840 || tz > 840) return json({ error: "Invalid timezone" }, 400);
    if (status && status !== "archived" && status !== "twitch") return json({ error: "Invalid status" }, 400);
    const orderBy = {
      new: "v.created_at DESC",
      old: "v.created_at ASC",
      archived: "(v.video_key IS NOT NULL) DESC, v.created_at DESC",
      twitch: "(v.video_key IS NOT NULL) ASC, v.created_at DESC",
    }[sort];
    if (!orderBy) return json({ error: "Invalid sort" }, 400);
    const clauses = [];
    const binds = [];
    if (q) {
      binds.push(`%${q}%`);
      clauses.push(`(v.title LIKE ?${binds.length} OR v.game LIKE ?${binds.length} OR EXISTS (
           SELECT 1 FROM json_each(CASE WHEN json_valid(v.chapters) THEN v.chapters ELSE '[]' END)
           WHERE json_extract(value, '$.game') LIKE ?${binds.length}
         ))`);
    }
    if (title) {
      binds.push(`%${title}%`);
      clauses.push(`v.title LIKE ?${binds.length}`);
    }
    if (category) {
      binds.push(`%${category}%`);
      clauses.push(`(v.game LIKE ?${binds.length} OR EXISTS (
           SELECT 1 FROM json_each(CASE WHEN json_valid(v.chapters) THEN v.chapters ELSE '[]' END)
           WHERE json_extract(value, '$.game') LIKE ?${binds.length}
         ))`);
    }
    if (status === "archived") clauses.push("v.video_key IS NOT NULL");
    if (status === "twitch") clauses.push("v.video_key IS NULL");
    if (date) {
      const [year, month, day] = date.split("-").map(Number);
      const start = new Date(Date.UTC(year, month - 1, day) + tz * 60000).toISOString();
      const end = new Date(Date.UTC(year, month - 1, day + 1) + tz * 60000).toISOString();
      binds.push(start, end);
      clauses.push(`v.created_at >= ?${binds.length - 1} AND v.created_at < ?${binds.length}`);
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const total = await env.DB.prepare(`SELECT COUNT(*) AS n FROM vods v ${where}`).bind(...binds).first("n");
    const { results } = await env.DB.prepare(
      `SELECT v.id, v.title, v.game, v.chapters, v.created_at, v.duration_seconds, v.thumbnail_key, v.thumbnail_url, v.height,
              v.video_key, v.archived_at, v.downscaled_at,
              v.video_key IS NOT NULL AS archived, s.message_count
       FROM vods v LEFT JOIN vod_chat_stats s ON s.vod_id = v.id
       ${where}
       ORDER BY ${orderBy}
       LIMIT ${PAGE_SIZE} OFFSET ${(page - 1) * PAGE_SIZE}`,
    )
      .bind(...binds)
      .all();
    const policy = downscalePolicy(env);
    return json({
      page,
      page_size: PAGE_SIZE,
      total,
      vods: results.map((v) => {
        const categories = categoriesFromVod(v);
        delete v.chapters;
        return withDownscale({ ...v, categories }, policy);
      }),
    }, 200, cache);
  }

  if (url.pathname === "/api/categories") {
    await backfillVodCategories(env);
    const { results } = await env.DB.prepare(
      `SELECT DISTINCT game FROM (
         SELECT v.game AS game FROM vods v WHERE v.game IS NOT NULL AND v.game != ''
         UNION
         SELECT json_extract(value, '$.game') AS game
         FROM vods v, json_each(CASE WHEN json_valid(v.chapters) THEN v.chapters ELSE '[]' END)
       )
       WHERE game IS NOT NULL AND game != ''
       ORDER BY game COLLATE NOCASE`,
    ).all();
    return json({ categories: results.map((row) => row.game) }, 200, cache);
  }

  const chatMatch = /^\/api\/vods\/(\d+)\/chat$/.exec(url.pathname);
  if (chatMatch) return await twitchVodChat(chatMatch[1], url);

  const storyboardMatch = /^\/api\/vods\/(\d+)\/storyboard$/.exec(url.pathname);
  if (storyboardMatch) return await vodStoryboard(storyboardMatch[1], env);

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
    const liveHeaders = {
      "cache-control": "no-store",
      "cdn-cache-control": "no-store",
      "cloudflare-cdn-cache-control": "no-store",
    };
    const statusRow = await env.DB.prepare(`SELECT updated_at, payload FROM archiver_status WHERE id = 1`).first();
    const statusAge = statusRow ? Date.now() - Date.parse(statusRow.updated_at) : Infinity;
    // The archiver reports live/offline about every 15s, so a fresh report beats waiting out the last viewer sample.
    if (statusRow && Number.isFinite(statusAge) && statusAge < 3 * 60 * 1000) {
      let live = false;
      try {
        live = !!JSON.parse(statusRow.payload || "{}")?.archiver?.live;
      } catch {
        live = false;
      }
      if (!live) return json({ live: false, stream: null }, 200, liveHeaders);
      const sample = await env.DB.prepare(`SELECT * FROM stream_samples ORDER BY sampled_at DESC LIMIT 1`).first();
      return json({ live: true, stream: sample }, 200, liveHeaders);
    }
    const sample = await env.DB.prepare(`SELECT * FROM stream_samples ORDER BY sampled_at DESC LIMIT 1`).first();
    const live = !!sample && Date.now() - Date.parse(sample.sampled_at) < LIVE_WINDOW_MS;
    return json({ live, stream: live ? sample : null }, 200, liveHeaders);
  }

  if (url.pathname === "/api/stats") {
    const range = statsDateWindow(url);
    if (range.error) return json({ error: range.error }, 400);
    return json(await buildStats(env, range), 200, { "cache-control": "public, max-age=300" });
  }

  return json({ error: "Not found" }, 404);
}

/** Inclusive local-date window. `tz` is `Date#getTimezoneOffset()` minutes. */
function statsDateWindow(url) {
  const from = url.searchParams.get("from") || "";
  const to = url.searchParams.get("to") || "";
  const tz = Number.parseInt(url.searchParams.get("tz") || "0", 10);
  const dateRe = /^\d{4}-\d{2}-\d{2}$/;
  if ((from && !dateRe.test(from)) || (to && !dateRe.test(to))) return { error: "Dates must be YYYY-MM-DD" };
  if (!Number.isInteger(tz) || tz < -840 || tz > 840) return { error: "Invalid timezone" };
  if (from && to && from > to) return { error: "From date must be on or before to date" };

  const bound = (date, addDays) => {
    const [year, month, day] = date.split("-").map(Number);
    return new Date(Date.UTC(year, month - 1, day + addDays) + tz * 60000).toISOString();
  };
  return {
    from: from || null,
    to: to || null,
    start: from ? bound(from, 0) : null,
    end: to ? bound(to, 1) : null,
  };
}

function dateClause(column, range, binds) {
  const parts = [];
  if (range.start) {
    binds.push(range.start);
    parts.push(`${column} >= ?`);
  }
  if (range.end) {
    binds.push(range.end);
    parts.push(`${column} < ?`);
  }
  return parts.length ? ` AND ${parts.join(" AND ")}` : "";
}

function bound(statement, binds) {
  return binds.length ? statement.bind(...binds) : statement;
}

async function buildStats(env, range) {
  const ignored = ignoredChatters(env);
  const archivedBinds = [];
  const archivedDates = dateClause("created_at", range, archivedBinds);
  const chatBinds = [ignored];
  const chatDates = dateClause("v.created_at", range, chatBinds);
  const chatterBinds = [ignored];
  const chatterDates = dateClause("v.created_at", range, chatterBinds);
  const linkBinds = [ignored];
  const linkDates = dateClause("v.created_at", range, linkBinds);
  const mentionBinds = [ignored];
  const mentionDates = dateClause("v.created_at", range, mentionBinds);
  const emoterBinds = [ignored];
  const emoterDates = dateClause("v.created_at", range, emoterBinds);
  const emoteBinds = [];
  const emoteDates = dateClause("v.created_at", range, emoteBinds);
  const vodBinds = [];
  const vodDates = dateClause("v.created_at", range, vodBinds);
  const streamBinds = [];
  const streamDates = dateClause("started_at", range, streamBinds);

  const [totals, chatTotals, topChatters, topEmotes, topLinkChatters, topMentionChatters, topEmoteChatters, vods, streams, available] = await env.DB.batch([
    bound(env.DB.prepare(
      `SELECT COUNT(*) AS vod_count, COALESCE(SUM(duration_seconds), 0) AS seconds_archived
       FROM vods WHERE video_key IS NOT NULL${archivedDates}`,
    ), archivedBinds),
    env.DB.prepare(
      `SELECT COALESCE(SUM(s.message_count), 0) AS messages, COALESCE(SUM(s.bits), 0) AS bits,
              (SELECT COUNT(DISTINCT c.user_login) FROM chatter_counts c
               JOIN vods cv ON cv.id = c.vod_id
               WHERE c.user_login NOT IN (SELECT value FROM json_each(?1))${chatDates.replaceAll("v.created_at", "cv.created_at")}) AS unique_chatters
       FROM vod_chat_stats s JOIN vods v ON v.id = s.vod_id
       WHERE 1=1${chatDates}`,
    ).bind(...chatBinds, ...chatBinds.slice(1)),
    env.DB.prepare(
      `SELECT c.user_login, MAX(c.display_name) AS display_name, SUM(c.message_count) AS message_count,
              COUNT(*) AS streams_attended
       FROM chatter_counts c JOIN vods v ON v.id = c.vod_id
       WHERE c.user_login NOT IN (SELECT value FROM json_each(?1))${chatterDates}
       GROUP BY c.user_login ORDER BY message_count DESC LIMIT 10`,
    ).bind(...chatterBinds),
    bound(env.DB.prepare(
      `SELECT e.emote, MAX(e.emote_id) AS emote_id, SUM(e.use_count) AS use_count
       FROM emote_counts e JOIN vods v ON v.id = e.vod_id
       WHERE 1=1${emoteDates}
       GROUP BY e.emote ORDER BY use_count DESC LIMIT 10`,
    ), emoteBinds),
    env.DB.prepare(
      `SELECT c.user_login, MAX(c.display_name) AS display_name, SUM(c.link_count) AS link_count,
              COUNT(*) AS streams_attended
       FROM chatter_counts c JOIN vods v ON v.id = c.vod_id
       WHERE c.link_count > 0 AND c.user_login NOT IN (SELECT value FROM json_each(?1))${linkDates}
       GROUP BY c.user_login ORDER BY link_count DESC LIMIT 10`,
    ).bind(...linkBinds),
    env.DB.prepare(
      `SELECT c.user_login, MAX(c.display_name) AS display_name, SUM(c.mention_count) AS mention_count,
              COUNT(*) AS streams_attended
       FROM chatter_counts c JOIN vods v ON v.id = c.vod_id
       WHERE c.mention_count > 0 AND c.user_login NOT IN (SELECT value FROM json_each(?1))${mentionDates}
       GROUP BY c.user_login ORDER BY mention_count DESC LIMIT 10`,
    ).bind(...mentionBinds),
    env.DB.prepare(
      `SELECT c.user_login, MAX(c.display_name) AS display_name, SUM(c.emote_count) AS emote_count,
              COUNT(*) AS streams_attended
       FROM chatter_counts c JOIN vods v ON v.id = c.vod_id
       WHERE c.emote_count > 0 AND c.user_login NOT IN (SELECT value FROM json_each(?1))${emoterDates}
       GROUP BY c.user_login ORDER BY emote_count DESC LIMIT 10`,
    ).bind(...emoterBinds),
    bound(env.DB.prepare(
      `SELECT v.id, v.title, v.game, v.chapters, v.created_at, v.duration_seconds,
              s.message_count, s.unique_chatters
       FROM vods v LEFT JOIN vod_chat_stats s ON s.vod_id = v.id
       WHERE 1=1${vodDates}
       ORDER BY v.created_at DESC LIMIT 500`,
    ), vodBinds),
    bound(env.DB.prepare(
      `SELECT stream_id, MIN(started_at) AS started_at, MAX(sampled_at) AS last_seen,
              MAX(viewer_count) AS peak_viewers, CAST(ROUND(AVG(viewer_count)) AS INTEGER) AS avg_viewers
       FROM stream_samples WHERE 1=1${streamDates}
       GROUP BY stream_id ORDER BY started_at DESC LIMIT 500`,
    ), streamBinds),
    env.DB.prepare(`SELECT MIN(created_at) AS first, MAX(created_at) AS last FROM vods`),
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
    .slice(0, 10);

  return {
    totals: { ...totals.results[0], ...chatTotals.results[0] },
    top_chatters: topChatters.results,
    top_emotes: topEmotes.results,
    top_link_chatters: topLinkChatters.results,
    top_mention_chatters: topMentionChatters.results,
    top_emote_chatters: topEmoteChatters.results,
    categories,
    vods: vods.results,
    streams: streams.results,
    range: { from: range.from, to: range.to },
    available: available.results[0] || { first: null, last: null },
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

  if (url.pathname === "/api/ingest/status" && request.method === "POST") {
    const body = await request.json();
    await storeArchiverStatus(env, body);
    return json({ ok: true });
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

  if (url.pathname === "/api/ingest/chat-backfill" && request.method === "GET") {
    const { results } = await env.DB.prepare(
      `SELECT id, duration_seconds, chat_key
       FROM vods
       WHERE video_key IS NOT NULL AND COALESCE(chat_stats_version, 0) < 2
       ORDER BY created_at ASC`,
    ).all();
    return json({ vods: results });
  }

  const chatStatsMatch = /^\/api\/ingest\/vod\/(\d+)\/chat$/.exec(url.pathname);
  if (chatStatsMatch && request.method === "POST") {
    const body = await request.json();
    const updated = await replaceChatStats(env, chatStatsMatch[1], body.chat, body.chat_key ?? null);
    if (!updated) return json({ error: "VOD not archived" }, 404);
    return json({ ok: true });
  }

  if (url.pathname === "/api/ingest/downscale-candidates" && request.method === "GET") {
    const policy = downscalePolicy(env);
    const cutoff = new Date(Date.now() - policy.afterDays * 86400000).toISOString();
    const { results } = await env.DB.prepare(
      `SELECT id, video_key, height, width, size_bytes, created_at
       FROM vods
       WHERE video_key IS NOT NULL AND downscaled_at IS NULL AND height > ?1 AND created_at <= ?2
       ORDER BY created_at ASC`,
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

function categoriesFromVod(vod) {
  let chapters = [];
  try {
    chapters = JSON.parse(vod.chapters || "[]");
  } catch {
    chapters = [];
  }
  const secondsByGame = new Map();
  for (const chapter of chapters) {
    if (!chapter?.game) continue;
    secondsByGame.set(chapter.game, (secondsByGame.get(chapter.game) || 0) + (chapter.length_seconds || 0));
  }
  if (!secondsByGame.size && vod.game) secondsByGame.set(vod.game, vod.duration_seconds || 0);
  return [...secondsByGame.entries()]
    .map(([game, seconds]) => ({ game, seconds }))
    .sort((a, b) => b.seconds - a.seconds || a.game.localeCompare(b.game));
}

function chaptersFromTwitchVideo(video) {
  const chapters = [];
  for (const edge of video?.moments?.edges || []) {
    const node = edge?.node;
    const game = node?.details?.game?.displayName || node?.description;
    if (!game) continue;
    chapters.push({
      game,
      start_seconds: Math.round((node.positionMilliseconds || 0) / 1000),
      length_seconds: Math.round((node.durationMilliseconds || 0) / 1000),
    });
  }
  return chapters;
}

function primaryGame(video, chapters) {
  if (chapters.length) {
    return [...chapters].sort((a, b) => (b.length_seconds || 0) - (a.length_seconds || 0))[0].game;
  }
  return video?.game?.displayName || video?.game?.name || null;
}

/** Fill missing Twitch categories so the VOD search can match a stream by any category it used. */
async function backfillVodCategories(env) {
  const { results } = await env.DB.prepare(
    `SELECT id FROM vods WHERE game IS NULL OR chapters IS NULL OR chapters = '[]'`,
  ).all();
  const ids = results.map((row) => String(row.id)).filter((id) => /^\d+$/.test(id));
  for (let i = 0; i < ids.length; i += 8) {
    const slice = ids.slice(i, i + 8);
    const fields = slice.map((id, n) => `v${n}: video(id: "${id}") {
      id
      game { name displayName }
      moments(first: 100, momentRequestType: VIDEO_CHAPTER_MARKERS) {
        edges { node { description durationMilliseconds positionMilliseconds details { ... on GameChangeMomentDetails { game { displayName } } } } }
      }
    }`).join("\n");
    try {
      const upstream = await fetch("https://gql.twitch.tv/gql", {
        method: "POST",
        headers: { "Client-ID": TWITCH_WEB_CLIENT_ID, "Content-Type": "application/json" },
        body: JSON.stringify({ query: `query { ${fields} }` }),
      });
      if (!upstream.ok) continue;
      const payload = await upstream.json();
      const statements = [];
      for (let n = 0; n < slice.length; n++) {
        const video = payload?.data?.[`v${n}`];
        if (!video) continue;
        const chapters = chaptersFromTwitchVideo(video);
        const game = primaryGame(video, chapters);
        if (!game && !chapters.length) continue;
        const chaptersJson = JSON.stringify(chapters);
        statements.push(
          env.DB.prepare(
            `UPDATE vods SET
               game = COALESCE(?, game),
               chapters = CASE WHEN chapters IS NULL OR chapters = '[]' THEN ? ELSE chapters END
             WHERE id = ?
               AND (
                 (game IS NULL AND ? IS NOT NULL)
                 OR ((chapters IS NULL OR chapters = '[]') AND ? != '[]')
               )`,
          ).bind(game, chaptersJson, slice[n], game, chaptersJson),
        );
      }
      if (statements.length) await env.DB.batch(statements);
    } catch (err) {
      console.error("vod category backfill failed", err);
    }
  }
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
         twitch_view_count, width, height, size_bytes, video_key, thumbnail_key, thumbnail_url, chat_key, archived_at,
         chat_stats_version)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%SZ', 'now'), ?)`,
    ).bind(
      String(vod.id), vod.stream_id ? String(vod.stream_id) : null, vod.title, game ?? null, JSON.stringify(chapters),
      vod.created_at, vod.duration_seconds | 0, vod.twitch_view_count ?? null, vod.width ?? null, vod.height ?? null,
      vod.size_bytes ?? null, vod.video_key, vod.thumbnail_key ?? null, vod.thumbnail_url ?? null, vod.chat_key ?? null,
      chatStatsVersion(chat),
    ),
  ];
  statements.push(...chatStatStatements(env, String(vod.id), chat));

  for (let i = 0; i < statements.length; i += D1_BATCH_SIZE) {
    await env.DB.batch(statements.slice(i, i + D1_BATCH_SIZE));
  }
}

/** Version 2 means chatter rows include link, mention, and emote counts. Older archivers omit those fields. */
function chatStatsVersion(chat) {
  if (!chat) return 0;
  const chatters = chat.chatters;
  if (!Array.isArray(chatters)) return 0;
  if ((chat.message_count | 0) > 0 && chatters.length === 0) return 0;
  for (const c of chatters) {
    if (!("links" in c) || !("mentions" in c) || !("emotes" in c)) return 0;
  }
  return 2;
}

function chatStatStatements(env, vodId, chat) {
  const statements = [
    env.DB.prepare(`DELETE FROM chatter_counts WHERE vod_id = ?`).bind(vodId),
    env.DB.prepare(`DELETE FROM emote_counts WHERE vod_id = ?`).bind(vodId),
  ];
  if (!chat) return statements;
  statements.push(
    env.DB.prepare(
      `INSERT OR REPLACE INTO vod_chat_stats (vod_id, message_count, unique_chatters, bits, timeline) VALUES (?, ?, ?, ?, ?)`,
    ).bind(vodId, chat.message_count | 0, chat.unique_chatters | 0, chat.bits | 0, JSON.stringify(chat.timeline || [])),
  );
  for (const c of chat.chatters || []) {
    statements.push(
      env.DB.prepare(
        `INSERT OR REPLACE INTO chatter_counts (vod_id, user_login, display_name, message_count, link_count, mention_count, emote_count)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        vodId, String(c.login).toLowerCase(), c.display_name || c.login, c.count | 0,
        c.links | 0, c.mentions | 0, c.emotes | 0,
      ),
    );
  }
  for (const e of chat.emotes || []) {
    statements.push(
      env.DB.prepare(`INSERT OR REPLACE INTO emote_counts (vod_id, emote, emote_id, use_count) VALUES (?, ?, ?, ?)`).bind(
        vodId, e.name, e.id ?? null, e.count | 0,
      ),
    );
  }
  return statements;
}

async function replaceChatStats(env, vodId, chat, chatKey) {
  const vod = await env.DB.prepare(`SELECT id FROM vods WHERE id = ? AND video_key IS NOT NULL`).bind(vodId).first();
  if (!vod || !chat) return false;
  const statements = chatStatStatements(env, vodId, chat);
  statements.push(
    env.DB.prepare(
      `UPDATE vods SET chat_key = COALESCE(?, chat_key), chat_stats_version = 2 WHERE id = ?`,
    ).bind(chatKey, vodId),
  );
  for (let i = 0; i < statements.length; i += D1_BATCH_SIZE) {
    await env.DB.batch(statements.slice(i, i + D1_BATCH_SIZE));
  }
  return true;
}

function twitchStoryboard(thumbnailUrl, vodId) {
  const match = /\/cf_vods\/([a-z0-9]+)\/([^/?#]+)/i.exec(thumbnailUrl || "");
  if (!match || !/^\d+$/.test(String(vodId))) return null;
  const host = match[1];
  const path = match[2];
  if (!/^[a-z0-9]+$/i.test(host) || !/^[\w-]+$/.test(path)) return null;
  const base = `https://${host}.cloudfront.net/${path}/storyboards/`;
  return { base, info: `${base}${vodId}-info.json` };
}

async function vodStoryboard(id, env) {
  const vod = await env.DB.prepare(`SELECT id, thumbnail_url FROM vods WHERE id = ?`).bind(id).first();
  if (!vod) return json({ error: "VOD not found" }, 404);
  const source = twitchStoryboard(vod.thumbnail_url, vod.id);
  if (!source) return json({ error: "Storyboard unavailable" }, 404);
  const upstream = await fetch(source.info, { headers: { accept: "application/json" } });
  if (!upstream.ok) return json({ error: "Storyboard unavailable" }, 404);
  let specs;
  try {
    specs = await upstream.json();
  } catch {
    return json({ error: "Storyboard unavailable" }, 502);
  }
  if (!Array.isArray(specs)) return json({ error: "Storyboard unavailable" }, 502);
  const clean = specs
    .map((spec) => ({
      width: Number(spec.width) || 0,
      height: Number(spec.height) || 0,
      rows: Number(spec.rows) || 0,
      cols: Number(spec.cols) || 0,
      count: Number(spec.count) || 0,
      interval: Number(spec.interval) || 0,
      quality: String(spec.quality || ""),
      images: Array.isArray(spec.images)
        ? spec.images.filter((name) => typeof name === "string" && /^[\w.-]+\.jpg$/i.test(name))
        : [],
    }))
    .filter((spec) => spec.width && spec.height && spec.rows && spec.cols && spec.count && spec.images.length);
  if (!clean.length) return json({ error: "Storyboard unavailable" }, 404);
  return json({ base: source.base, specs: clean }, 200, { "cache-control": "public, max-age=86400" });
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
  if (url.searchParams.get("download") === "1" && key.endsWith(".mp4")) {
    const vodId = key.split("/")[1];
    headers.set("content-disposition", `attachment; filename="sennyk4-${vodId}.mp4"`);
  }

  const response = new Response(upstream.body, { status: upstream.status, headers });
  if (cacheable && upstream.status === 200) ctx.waitUntil(cache.put(cacheKey, response.clone()));
  return response;
}
