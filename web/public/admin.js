import { el, formatDate, formatDuration, formatNumber, initTheme } from "./common.js";

initTheme();

const updated = document.getElementById("admin-updated");

function formatBytes(bytes) {
  if (bytes == null || bytes === "") return "—";
  const n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return "—";
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = n / 1024;
  let unit = units[0];
  for (let i = 1; i < units.length && value >= 1024; i++) {
    value /= 1024;
    unit = units[i];
  }
  return `${value.toLocaleString(undefined, { maximumFractionDigits: 1 })} ${unit}`;
}

function formatGigabytes(bytes) {
  if (bytes == null || bytes === "") return "—";
  const n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return "—";
  return `${(n / 1024 ** 3).toLocaleString(undefined, { maximumFractionDigits: 1 })} GB`;
}

function formatWhen(iso) {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString();
}

function formatUptime(seconds) {
  const n = Number(seconds);
  if (!Number.isFinite(n)) return "—";
  const days = Math.floor(n / 86400);
  const hours = Math.floor((n % 86400) / 3600);
  const minutes = Math.floor((n % 3600) / 60);
  return `${days}d ${hours}h ${minutes}m`;
}

function kv(rows) {
  return el(
    "dl",
    { class: "admin-kv-list" },
    ...rows.map(([label, value]) => el("div", {}, el("dt", {}, label), el("dd", {}, value ?? "—"))),
  );
}

const LIST_LIMIT = 5;

function table(headers, rows) {
  if (!rows.length) return el("p", { class: "muted" }, "None.");
  return el(
    "table",
    { class: "rank" },
    el("thead", {}, el("tr", {}, ...headers.map((header) => el("th", {}, header)))),
    el("tbody", {}, ...rows.map((row) => el("tr", {}, ...row.map((cell) => el("td", {}, cell ?? "—"))))),
  );
}

function card(value, label) {
  return el("div", { class: "stat-card" }, el("div", { class: "value" }, value), el("div", { class: "label" }, label));
}

function render(data) {
  const host = data.vps?.host || {};
  const archive = data.archive || {};
  document.getElementById("admin-cards").replaceChildren(
    card(data.vps?.online ? "Online" : "Offline", "Archiver"),
    card(formatNumber(archive.archived), "Archived VODs"),
    card(formatNumber(archive.on_twitch), "Still on Twitch"),
    card(formatGigabytes(archive.bytes), "Archive storage"),
  );

  document.getElementById("admin-vps").replaceChildren(kv([
    ["Heartbeat", formatWhen(data.vps?.heartbeat_at)],
    ["Host", host.hostname],
    ["Uptime", formatUptime(host.uptime_seconds)],
    ["Load", [host.load_1, host.load_5, host.load_15].every((n) => n != null) ? `${host.load_1} / ${host.load_5} / ${host.load_15}` : "—"],
    ["CPU", host.cpu_percent == null ? "—" : `${host.cpu_percent}% of ${host.cpu_count || "?"} cores`],
    ["Memory", host.memory_total_bytes == null ? "—" : `${formatBytes((host.memory_total_bytes || 0) - (host.memory_available_bytes || 0))} used of ${formatBytes(host.memory_total_bytes)}`],
    ["Disk", host.disk_total_bytes == null ? "—" : `${formatBytes(host.disk_free_bytes)} free of ${formatBytes(host.disk_total_bytes)}`],
    ["Archive disk", host.data_total_bytes == null ? "—" : `${formatBytes(host.data_free_bytes)} free of ${formatBytes(host.data_total_bytes)}`],
    ["Archiver started", formatWhen(data.vps?.archiver?.started_at)],
    ["Live sample", data.live_sample ? `${formatWhen(data.live_sample.sampled_at)} · ${formatNumber(data.live_sample.viewer_count)} viewers` : "—"],
  ]));

  const b2 = data.b2 || {};
  document.getElementById("admin-b2").replaceChildren(kv([
    ["Bucket", b2.bucket],
    ["Endpoint", b2.endpoint],
    ["Region", b2.region],
    ["Status", b2.ok ? (b2.truncated ? "Reachable, listing incomplete" : "Reachable") : (b2.reachable ? "Reachable, listing unavailable" : (b2.error || "Unavailable"))],
    ["Objects", b2.ok ? formatNumber(b2.objects) : "—"],
    ["Stored size", b2.ok ? formatBytes(b2.bytes) : "—"],
    ["Videos", b2.ok ? formatNumber(b2.videos) : "—"],
    ["Chat replays", b2.ok ? formatNumber(b2.chats) : "—"],
    ["Raw chat archives", b2.ok ? formatNumber(b2.raw_chats) : "—"],
    ["Thumbnails", b2.ok ? formatNumber(b2.thumbnails) : "—"],
    ["Other objects", b2.ok ? formatNumber(b2.other) : "—"],
    ["Checked", formatWhen(b2.checked_at)],
  ]));

  const tables = data.d1?.tables || {};
  document.getElementById("admin-d1").replaceChildren(kv([
    ["Name", data.d1?.name],
    ["Size", formatBytes(data.d1?.size_bytes)],
    ["VODs", formatNumber(tables.vods)],
    ["# of streams with chat", formatNumber(tables.vod_chat_stats)],
    ["# of chatters", formatNumber(tables.chatter_counts)],
    ["Emote rows", formatNumber(tables.emote_counts)],
    ["Stream samples stored", formatNumber(tables.stream_samples)],
  ]));

  document.getElementById("admin-archive").replaceChildren(
    kv([
      ["Broadcasts", formatNumber(archive.total)],
      ["With chat", formatNumber(archive.with_chat)],
      ["Downscaled", formatNumber(archive.downscaled)],
      ["Last archive", formatWhen(archive.last_archived_at)],
      ["First stream", archive.first_created_at ? formatDate(archive.first_created_at) : "—"],
      ["Latest stream", archive.last_created_at ? formatDate(archive.last_created_at) : "—"],
      ["Downscale policy", `${archive.downscale_height}p after ${archive.downscale_after_days} days`],
    ]),
    el("h3", {}, "Waiting to archive"),
    table(
      ["VOD", "Stream date", "Duration"],
      (archive.pending || []).slice(0, LIST_LIMIT).map((vod) => [vod.title, formatWhen(vod.created_at), formatDuration(vod.duration_seconds)]),
    ),
    el("h3", {}, "Due for downscale"),
    table(
      ["VOD", "Stream date", "Height", "Size"],
      (archive.downscale_due || []).slice(0, LIST_LIMIT).map((vod) => [vod.title, formatWhen(vod.created_at), vod.height ? `${vod.height}p` : "—", formatBytes(vod.size_bytes)]),
    ),
  );

  const task = data.task || {};
  const progress = task.bytes_total ? `${formatBytes(task.bytes_done)} of ${formatBytes(task.bytes_total)}` : formatBytes(task.bytes_done);
  document.getElementById("admin-tasks").replaceChildren(
    kv([
      ["Task", task.kind || "idle"],
      ["Detail", task.detail || "—"],
      ["VOD", task.title || task.vod_id || "—"],
      ["Progress", task.bytes_done == null && task.bytes_total == null ? "—" : progress],
      ["Started", formatWhen(task.started_at)],
    ]),
    el("h3", {}, "Queue"),
    table(
      ["VOD", "Stream date"],
      (data.queue || []).slice(0, LIST_LIMIT).map((vod) => [vod.title || vod.id, formatWhen(vod.created_at)]),
    ),
  );

  document.getElementById("admin-transfers").replaceChildren(
    table(
      ["When", "Kind", "VOD", "Detail", "Size"],
      (data.transfers || []).map((item) => [formatWhen(item.at), item.kind, item.vod_id, item.detail, formatBytes(item.bytes)]),
    ),
  );

  document.getElementById("admin-errors").replaceChildren(
    table(
      ["Level", "When", "Message"],
      (data.errors || []).map((item) => [item.level || "error", formatWhen(item.at), item.message]),
    ),
  );

  document.getElementById("admin-recent").replaceChildren(
    table(
      ["VOD", "Archived", "Duration", "Height", "Size", "Chat"],
      (archive.recent || []).slice(0, LIST_LIMIT).map((vod) => [
        vod.title,
        formatWhen(vod.archived_at),
        formatDuration(vod.duration_seconds),
        vod.height ? `${vod.height}p` : "—",
        formatBytes(vod.size_bytes),
        vod.has_chat ? "Yes" : "No",
      ]),
    ),
  );

  updated.textContent = `Updated ${formatWhen(data.generated_at)}`;
}

async function load() {
  const res = await fetch("/api/admin/dashboard", { cache: "no-store" });
  if (res.status === 401) {
    location.replace("/admin");
    return;
  }
  if (!res.ok) throw new Error("Dashboard unavailable");
  render(await res.json());
}

document.getElementById("admin-logout").addEventListener("click", async () => {
  await fetch("/api/admin/logout", { method: "POST" });
  location.replace("/admin");
});

load().catch((err) => {
  updated.textContent = err.message;
});
setInterval(() => {
  load().catch(() => {});
}, 30000);
