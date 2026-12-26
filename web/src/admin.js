import { fetchB2Object, regionFromEndpoint, summarizeB2Bucket } from "./b2.js";

const COOKIE = "sk4_admin";
const SESSION_MS = 12 * 60 * 60 * 1000;
const LOGIN_LIMIT = 8;
const LOGIN_LOCK_MS = 15 * 60 * 1000;
const HEARTBEAT_STALE_MS = 3 * 60 * 1000;
const TABLE_COUNT_TTL_MS = 60 * 60 * 1000;
const DASHBOARD_TTL_MS = 30 * 1000;
const B2_TTL_MS = 5 * 60 * 1000;
const encoder = new TextEncoder();
let cachedTableCounts = null;
let cachedTableCountsAt = 0;
let cachedDashboard = null;
let cachedDashboardAt = 0;
let cachedB2 = null;
let cachedB2At = 0;

async function countTables(env) {
  return env.DB.prepare(
    `SELECT
       (SELECT COUNT(*) FROM vods) AS vods,
       (SELECT COUNT(*) FROM vod_chat_stats) AS vod_chat_stats,
       (SELECT COUNT(*) FROM chatter_counts) AS chatter_counts,
       (SELECT COUNT(*) FROM emote_counts) AS emote_counts,
       (SELECT COUNT(*) FROM stream_samples) AS stream_samples`,
  ).first();
}

async function readTableCounts(env) {
  if (cachedTableCounts && Date.now() - cachedTableCountsAt < TABLE_COUNT_TTL_MS) return cachedTableCounts;
  try {
    const stored = await env.DB.prepare(`SELECT updated_at, payload FROM archive_totals WHERE id = 1`).first();
    if (stored?.payload && Date.now() - Date.parse(stored.updated_at) < TABLE_COUNT_TTL_MS) {
      cachedTableCounts = JSON.parse(stored.payload);
      cachedTableCountsAt = Date.now();
      return cachedTableCounts;
    }
  } catch {
    // The totals table is created by migration. Until then, count at most once an hour per Worker instance.
  }
  // COUNT(*) on chatter_counts and emote_counts scans every row, so refresh these totals at most once an hour.
  cachedTableCounts = await countTables(env) || {};
  cachedTableCountsAt = Date.now();
  try {
    await env.DB.prepare(
      `INSERT INTO archive_totals (id, updated_at, payload) VALUES (1, ?, ?)
       ON CONFLICT(id) DO UPDATE SET updated_at = excluded.updated_at, payload = excluded.payload`,
    ).bind(new Date().toISOString(), JSON.stringify(cachedTableCounts)).run();
  } catch {
    // Keep serving the dashboard if the totals row cannot be saved yet.
  }
  return cachedTableCounts;
}

async function readB2Summary(env) {
  if (cachedB2 && Date.now() - cachedB2At < B2_TTL_MS) return cachedB2;
  try {
    cachedB2 = await summarizeB2Bucket(env);
  } catch {
    cachedB2 = {
      bucket: env.B2_BUCKET || "",
      endpoint: env.B2_ENDPOINT || "",
      region: regionFromEndpoint(env.B2_ENDPOINT || ""),
      ok: false,
      error: "B2 could not be reached.",
      checked_at: new Date().toISOString(),
    };
  }
  if (!cachedB2.ok) {
    try {
      const sample = await env.DB.prepare(`SELECT video_key FROM vods WHERE video_key IS NOT NULL LIMIT 1`).first();
      if (sample?.video_key) {
        const head = await fetchB2Object(env, sample.video_key, { method: "HEAD" });
        cachedB2.reachable = head.ok;
      }
    } catch {
      cachedB2.reachable = false;
    }
  } else {
    cachedB2.reachable = true;
  }
  cachedB2At = Date.now();
  return cachedB2;
}

async function cachedDashboardResponse(env) {
  if (cachedDashboard && Date.now() - cachedDashboardAt < DASHBOARD_TTL_MS) return cachedDashboard;
  cachedDashboard = await dashboard(env);
  cachedDashboardAt = Date.now();
  return cachedDashboard;
}

export function isAdminPath(pathname) {
  return pathname === "/admin" || pathname === "/admin/" || pathname === "/admin.html" || pathname.startsWith("/api/admin/");
}

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "private, no-store",
      "x-robots-tag": "noindex, nofollow",
      ...headers,
    },
  });
}

function privateHeaders(extra = {}) {
  return {
    "cache-control": "private, no-store",
    "x-robots-tag": "noindex, nofollow",
    ...extra,
  };
}

async function sha256(value) {
  return crypto.subtle.digest("SHA-256", encoder.encode(value));
}

async function timingSafeEqual(a, b) {
  const [ha, hb] = await Promise.all([sha256(a), sha256(b)]);
  return crypto.subtle.timingSafeEqual(ha, hb);
}

function b64url(buffer) {
  const bytes = new Uint8Array(buffer);
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function b64urlDecode(value) {
  const padded = value.replaceAll("-", "+").replaceAll("_", "/") + "===".slice((value.length + 3) % 4);
  return Uint8Array.from(atob(padded), (char) => char.charCodeAt(0));
}

async function hmac(secret, value) {
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64url(await crypto.subtle.sign("HMAC", key, encoder.encode(value)));
}

function cookieValue(request, name) {
  const header = request.headers.get("cookie") || "";
  for (const part of header.split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return rest.join("=");
  }
  return "";
}

function sessionCookie(value, maxAge) {
  return `${COOKIE}=${value}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${maxAge}`;
}

async function sessionValid(request, env) {
  if (!env.ADMIN_SESSION_SECRET) return false;
  const raw = cookieValue(request, COOKIE);
  const [exp, nonce, sig] = raw.split(".");
  if (!exp || !nonce || !sig || !/^\d+$/.test(exp)) return false;
  if (Number(exp) < Date.now()) return false;
  const expected = await hmac(env.ADMIN_SESSION_SECRET, `${exp}.${nonce}`);
  return timingSafeEqual(sig, expected);
}

async function accessValid(request, env) {
  if (!env.CF_ACCESS_TEAM_DOMAIN || !env.CF_ACCESS_AUD) return false;
  const token = request.headers.get("cf-access-jwt-assertion");
  if (!token) return false;
  const parts = token.split(".");
  if (parts.length !== 3) return false;
  try {
    const payload = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[1])));
    const team = env.CF_ACCESS_TEAM_DOMAIN.replace(/\/$/, "");
    if (payload.iss !== team || payload.exp * 1000 < Date.now()) return false;
    const audiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (!audiences.includes(env.CF_ACCESS_AUD)) return false;
    const certs = await fetch(`${team}/cdn-cgi/access/certs`).then((res) => res.json());
    const header = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[0])));
    const jwk = (certs.keys || []).find((key) => key.kid === header.kid);
    if (!jwk) return false;
    const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    return crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64urlDecode(parts[2]), encoder.encode(`${parts[0]}.${parts[1]}`));
  } catch {
    return false;
  }
}

async function authorized(request, env) {
  return (await sessionValid(request, env)) || (await accessValid(request, env));
}

function clientIp(request) {
  return request.headers.get("cf-connecting-ip") || "unknown";
}

async function loginLocked(env, ip) {
  const row = await env.DB.prepare("SELECT failures, locked_until FROM admin_login_attempts WHERE ip = ?").bind(ip).first();
  if (!row?.locked_until) return false;
  return Date.parse(row.locked_until) > Date.now();
}

async function recordLoginFailure(env, ip) {
  const row = await env.DB.prepare("SELECT failures FROM admin_login_attempts WHERE ip = ?").bind(ip).first();
  const failures = (row?.failures || 0) + 1;
  const lockedUntil = failures >= LOGIN_LIMIT ? new Date(Date.now() + LOGIN_LOCK_MS).toISOString() : null;
  await env.DB.prepare(
    `INSERT INTO admin_login_attempts (ip, failures, locked_until) VALUES (?, ?, ?)
     ON CONFLICT(ip) DO UPDATE SET failures = excluded.failures, locked_until = excluded.locked_until`,
  )
    .bind(ip, failures >= LOGIN_LIMIT ? 0 : failures, lockedUntil)
    .run();
}

async function clearLoginFailures(env, ip) {
  await env.DB.prepare("DELETE FROM admin_login_attempts WHERE ip = ?").bind(ip).run();
}

function loginPage() {
  const html = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="robots" content="noindex, nofollow" />
    <title>Admin · THE SENNY FILES</title>
    <script>
      try {
        if (localStorage.getItem("sk4-theme-v") !== "2") {
          localStorage.setItem("sk4-theme", "dark");
          localStorage.setItem("sk4-theme-v", "2");
        }
        document.documentElement.dataset.theme = localStorage.getItem("sk4-theme") === "light" ? "light" : "dark";
      } catch (e) {
        document.documentElement.dataset.theme = "dark";
      }
    </script>
    <link rel="preconnect" href="https://fonts.googleapis.com" />
    <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
    <link href="https://fonts.googleapis.com/css2?family=DM+Serif+Text:ital@0;1&display=swap" rel="stylesheet" />
    <link rel="icon" href="/favicon.ico" sizes="any" />
    <link rel="icon" href="/favicon-32.png" type="image/png" sizes="32x32" />
    <link rel="apple-touch-icon" href="/apple-touch-icon.png" />
    <link rel="stylesheet" href="/styles.css" />
  </head>
  <body>
    <header class="site-header">
      <nav>
        <a href="/">VODs</a>
        <a href="/stats">Stats</a>
      </nav>
      <a class="brand" href="/">THE SENNY FILES</a>
      <div class="header-actions">
        <button class="theme-toggle" type="button">Light</button>
      </div>
    </header>
    <main class="admin-login">
      <h1>Admin</h1>
      <p class="muted">This page is private.</p>
      <form id="admin-login" class="admin-login-form">
        <label>Password <input id="admin-password" type="password" autocomplete="current-password" required /></label>
        <button class="btn" type="submit">Sign in</button>
        <p class="admin-login-error" id="admin-login-error" hidden></p>
      </form>
    </main>
    <script type="module" src="/admin-login.js"></script>
  </body>
</html>`;
  return new Response(html, {
    headers: privateHeaders({ "content-type": "text/html; charset=utf-8" }),
  });
}

function clip(value, max) {
  return String(value ?? "").slice(0, max);
}

function archiveFailureResolved(message, archivedIds) {
  const text = String(message || "");
  if (!/failed to archive vod|failed \d+ time/i.test(text)) return false;
  const ids = text.match(/\b\d{6,}\b/g) || [];
  return ids.some((id) => archivedIds.has(id));
}

function num(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function sanitizeStatus(body) {
  const host = body?.host && typeof body.host === "object" ? body.host : {};
  const task = body?.task && typeof body.task === "object" ? body.task : {};
  const list = (value, map) => (Array.isArray(value) ? value.slice(0, 30).map(map) : []);
  return {
    reported_at: clip(body?.reported_at || new Date().toISOString(), 40),
    host: {
      hostname: clip(host.hostname, 120),
      uptime_seconds: num(host.uptime_seconds),
      load_1: num(host.load_1),
      load_5: num(host.load_5),
      load_15: num(host.load_15),
      cpu_count: num(host.cpu_count),
      cpu_percent: num(host.cpu_percent),
      memory_total_bytes: num(host.memory_total_bytes),
      memory_available_bytes: num(host.memory_available_bytes),
      disk_total_bytes: num(host.disk_total_bytes),
      disk_free_bytes: num(host.disk_free_bytes),
      data_total_bytes: num(host.data_total_bytes),
      data_free_bytes: num(host.data_free_bytes),
    },
    archiver: {
      started_at: clip(body?.archiver?.started_at, 40),
      channel: clip(body?.archiver?.channel, 80),
      live: !!body?.archiver?.live,
      live_viewers: num(body?.archiver?.live_viewers),
    },
    task: {
      kind: clip(task.kind || "idle", 40),
      detail: clip(task.detail, 240),
      vod_id: clip(task.vod_id, 32),
      title: clip(task.title, 240),
      bytes_done: num(task.bytes_done),
      bytes_total: num(task.bytes_total),
      started_at: clip(task.started_at, 40),
    },
    queue: list(body?.queue, (item) => ({
      id: clip(item?.id, 32),
      title: clip(item?.title, 240),
      created_at: clip(item?.created_at, 40),
    })),
    transfers: list(body?.transfers, (item) => ({
      kind: clip(item?.kind, 40),
      vod_id: clip(item?.vod_id, 32),
      detail: clip(item?.detail, 240),
      bytes: num(item?.bytes),
      at: clip(item?.at, 40),
    })),
    failures: list(body?.failures, (item) => ({
      id: clip(item?.id, 64),
      attempts: num(item?.attempts) || 0,
      error: clip(item?.error, 500),
      updated_at: clip(item?.updated_at, 40),
    })),
    errors: list(body?.errors, (item) => ({
      at: clip(item?.at, 40),
      message: clip(item?.message, 500),
    })),
  };
}

export async function storeArchiverStatus(env, body) {
  const payload = sanitizeStatus(body);
  const now = new Date().toISOString();
  const statements = [
    env.DB.prepare(
      `INSERT INTO archiver_status (id, updated_at, payload) VALUES (1, ?, ?)
       ON CONFLICT(id) DO UPDATE SET updated_at = excluded.updated_at, payload = excluded.payload`,
    ).bind(now, JSON.stringify(payload)),
  ];
  const recent = await env.DB.prepare(`SELECT message FROM archiver_events ORDER BY id DESC LIMIT 20`).all();
  const seen = new Set((recent.results || []).map((row) => row.message));
  for (const error of payload.errors.slice(0, 10)) {
    if (!error.message || seen.has(error.message)) continue;
    seen.add(error.message);
    statements.push(
      env.DB.prepare(`INSERT INTO archiver_events (created_at, level, message) VALUES (?, 'error', ?)`).bind(
        error.at || now,
        error.message,
      ),
    );
  }
  statements.push(env.DB.prepare(`DELETE FROM archiver_events WHERE id NOT IN (SELECT id FROM archiver_events ORDER BY id DESC LIMIT 200)`));
  await env.DB.batch(statements);
}

async function dashboard(env) {
  const policyDays = Number(env.DOWNSCALE_AFTER_DAYS || 90);
  const policyHeight = Number(env.DOWNSCALE_HEIGHT || 720);
  const cutoff = new Date(Date.now() - policyDays * 86400000).toISOString();
  const tableCounts = await readTableCounts(env);
  const b2 = await readB2Summary(env);
  const [
    totals,
    recent,
    pending,
    missingChat,
    downscaleDue,
    lastSample,
    statusRow,
    events,
    archived,
  ] = await env.DB.batch([
    env.DB.prepare(
      `SELECT COUNT(*) AS total,
              SUM(video_key IS NOT NULL) AS archived,
              SUM(video_key IS NULL) AS on_twitch,
              COALESCE(SUM(size_bytes), 0) AS bytes,
              SUM(chat_key IS NOT NULL) AS with_chat,
              SUM(downscaled_at IS NOT NULL) AS downscaled,
              MAX(archived_at) AS last_archived_at,
              MIN(created_at) AS first_created_at,
              MAX(created_at) AS last_created_at
       FROM vods`,
    ),
    env.DB.prepare(
      `SELECT id, title, created_at, archived_at, duration_seconds, height, size_bytes, chat_key IS NOT NULL AS has_chat
       FROM vods WHERE video_key IS NOT NULL ORDER BY archived_at DESC LIMIT 12`,
    ),
    env.DB.prepare(
      `SELECT id, title, created_at, duration_seconds FROM vods WHERE video_key IS NULL ORDER BY created_at ASC LIMIT 20`,
    ),
    env.DB.prepare(
      `SELECT id, title, archived_at FROM vods WHERE video_key IS NOT NULL AND chat_key IS NULL ORDER BY created_at DESC LIMIT 20`,
    ),
    env.DB.prepare(
      `SELECT id, title, created_at, height, size_bytes FROM vods
       WHERE video_key IS NOT NULL AND downscaled_at IS NULL AND height > ? AND created_at <= ?
       ORDER BY created_at ASC LIMIT 20`,
    ).bind(policyHeight, cutoff),
    env.DB.prepare(`SELECT sampled_at, viewer_count, title FROM stream_samples ORDER BY sampled_at DESC LIMIT 1`),
    env.DB.prepare(`SELECT updated_at, payload FROM archiver_status WHERE id = 1`),
    env.DB.prepare(`SELECT created_at, level, message FROM archiver_events ORDER BY id DESC LIMIT 30`),
    env.DB.prepare(`SELECT id FROM vods WHERE video_key IS NOT NULL`),
  ]);

  let status = null;
  try {
    status = statusRow.results[0] ? JSON.parse(statusRow.results[0].payload) : null;
  } catch {
    status = null;
  }
  const heartbeatAt = statusRow.results[0]?.updated_at || null;
  const heartbeatAge = heartbeatAt ? Date.now() - Date.parse(heartbeatAt) : null;
  const stale = heartbeatAge == null || heartbeatAge > HEARTBEAT_STALE_MS;
  const archive = totals.results[0] || {};
  const archivedIds = new Set((archived.results || []).map((row) => String(row.id)));
  const errors = [];
  if (!heartbeatAt) errors.push({ level: "error", message: "The archiver has not reported a heartbeat yet." });
  else if (stale) errors.push({ level: "error", message: `Archiver heartbeat is stale. Last report ${heartbeatAt}.` });
  for (const failure of status?.failures || []) {
    if (archivedIds.has(String(failure.id))) continue;
    errors.push({ level: "error", message: `${failure.id} failed ${failure.attempts} time(s): ${failure.error}` });
  }
  for (const event of events.results) {
    if (archiveFailureResolved(event.message, archivedIds)) continue;
    errors.push({ level: event.level, message: event.message, at: event.created_at });
  }
  for (const vod of missingChat.results) {
    errors.push({ level: "warning", message: `Archived VOD ${vod.id} has no chat file.` });
  }

  let d1Size = null;
  try {
    const pageCount = await env.DB.prepare("PRAGMA page_count").first("page_count");
    const pageSize = await env.DB.prepare("PRAGMA page_size").first("page_size");
    if (pageCount > 0 && pageSize > 0) d1Size = pageCount * pageSize;
  } catch {
    d1Size = null;
  }

  return {
    generated_at: new Date().toISOString(),
    vps: {
      online: !stale,
      heartbeat_at: heartbeatAt,
      host: status?.host || null,
      archiver: status?.archiver || null,
    },
    b2,
    d1: {
      name: "sennyk4-vods",
      size_bytes: d1Size,
      tables: tableCounts,
    },
    archive: {
      ...archive,
      downscale_after_days: policyDays,
      downscale_height: policyHeight,
      recent: recent.results,
      pending: pending.results,
      missing_chat: missingChat.results,
      downscale_due: downscaleDue.results,
    },
    live_sample: lastSample.results[0] || null,
    task: status?.task || { kind: stale ? "unknown" : "idle", detail: stale ? "No current archiver report" : "" },
    queue: status?.queue || [],
    transfers: status?.transfers || [],
    errors,
  };
}

export async function handleAdmin(request, env, url) {
  if (url.pathname === "/api/admin/login" && request.method === "POST") {
    if (!env.ADMIN_PASSWORD || !env.ADMIN_SESSION_SECRET) return json({ error: "Admin login is not configured" }, 503);
    const ip = clientIp(request);
    if (await loginLocked(env, ip)) return json({ error: "Too many attempts. Try again later." }, 429);
    let password = "";
    try {
      password = String((await request.json())?.password || "");
    } catch {
      return json({ error: "Invalid request" }, 400);
    }
    if (!(await timingSafeEqual(password, env.ADMIN_PASSWORD))) {
      await recordLoginFailure(env, ip);
      return json({ error: "Wrong password" }, 401);
    }
    await clearLoginFailures(env, ip);
    const exp = String(Date.now() + SESSION_MS);
    const nonce = b64url(crypto.getRandomValues(new Uint8Array(16)));
    const sig = await hmac(env.ADMIN_SESSION_SECRET, `${exp}.${nonce}`);
    return json({ ok: true }, 200, { "set-cookie": sessionCookie(`${exp}.${nonce}.${sig}`, Math.floor(SESSION_MS / 1000)) });
  }

  if (url.pathname === "/api/admin/logout" && request.method === "POST") {
    return json({ ok: true }, 200, { "set-cookie": sessionCookie("", 0) });
  }

  const authed = await authorized(request, env);
  if (url.pathname === "/api/admin/dashboard") {
    if (request.method !== "GET") return json({ error: "Method not allowed" }, 405);
    if (!authed) return json({ error: "Unauthorized" }, 401);
    return json(await cachedDashboardResponse(env));
  }

  if (url.pathname.startsWith("/api/admin/")) return json({ error: "Not found" }, 404);

  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Method not allowed", { status: 405, headers: privateHeaders() });
  }
  if (!authed) return loginPage();

  const asset = await env.ASSETS.fetch(new URL("/admin.html", url.origin));
  const headers = new Headers(asset.headers);
  headers.set("cache-control", "private, no-store");
  headers.set("x-robots-tag", "noindex, nofollow");
  return new Response(request.method === "HEAD" ? null : asset.body, { status: asset.status, headers });
}
