import { api, el, formatDate, formatHours, formatNumber, initLivePill, emoteUrl, themeColors } from "./common.js";

const theme = themeColors();
const COLORS = [theme.accent, theme.muted, theme.text, "#6b6b6b", "#9a9a9a", "#3d3d3d"];
const axis = { ticks: { color: theme.muted }, grid: { color: theme.line } };

if (window.Chart) {
  Chart.defaults.color = theme.muted;
  Chart.defaults.font.family = getComputedStyle(document.body).fontFamily;
}

function card(label, value) {
  return el("div", { class: "stat-card" }, el("div", { class: "value" }, value), el("div", { class: "label" }, label));
}

function rankTable(table, headers, rows) {
  table.replaceChildren(
    el("thead", {}, el("tr", {}, headers.map((h) => el("th", {}, h)))),
    el("tbody", {}, rows.length ? rows : el("tr", {}, el("td", { class: "muted", colspan: headers.length }, "No data yet."))),
  );
}

function renderCards(stats) {
  const t = stats.totals;
  const streams = stats.streams;
  const avgViewers = streams.length ? Math.round(streams.reduce((s, x) => s + x.avg_viewers, 0) / streams.length) : null;
  const peak = streams.length ? Math.max(...streams.map((s) => s.peak_viewers)) : null;
  const cards = [
    card("Streams archived", formatNumber(t.vod_count)),
    card("Hours archived", formatHours(t.seconds_archived)),
    card("Chat messages", formatNumber(t.messages)),
    card("Unique chatters", formatNumber(t.unique_chatters)),
    avgViewers != null && card("Average viewers", formatNumber(avgViewers)),
    peak != null && card("Peak viewers", formatNumber(peak)),
    t.bits > 0 && card("Bits cheered", formatNumber(t.bits)),
  ];
  document.getElementById("cards").replaceChildren(...cards.filter(Boolean));
}

function renderCharts(stats) {
  if (!window.Chart) return;

  const streams = [...stats.streams].reverse().slice(-50);
  new Chart(document.getElementById("viewers"), {
    type: "line",
    data: {
      labels: streams.map((s) => formatDate(s.started_at, { month: "short", day: "numeric" })),
      datasets: [
        { label: "Peak", data: streams.map((s) => s.peak_viewers), borderColor: theme.accent, backgroundColor: theme.accent, tension: 0.3 },
        { label: "Average", data: streams.map((s) => s.avg_viewers), borderColor: theme.muted, backgroundColor: theme.muted, tension: 0.3 },
      ],
    },
    options: { maintainAspectRatio: false, scales: { x: axis, y: { ...axis, beginAtZero: true } } },
  });

  const vods = stats.vods.filter((v) => v.message_count != null).reverse().slice(-50);
  new Chart(document.getElementById("messages"), {
    type: "bar",
    data: {
      labels: vods.map((v) => formatDate(v.created_at, { month: "short", day: "numeric" })),
      datasets: [{ label: "Messages", data: vods.map((v) => v.message_count), backgroundColor: theme.accent }],
    },
    options: {
      maintainAspectRatio: false,
      plugins: { legend: { display: false }, tooltip: { callbacks: { title: (items) => vods[items[0].dataIndex].title } } },
      scales: { x: axis, y: { ...axis, beginAtZero: true } },
      onClick: (_e, elements) => { if (elements.length) location.href = `/vod?id=${vods[elements[0].index].id}`; },
    },
  });

  new Chart(document.getElementById("categories"), {
    type: "bar",
    data: {
      labels: stats.categories.map((c) => c.game),
      datasets: [{ label: "Hours", data: stats.categories.map((c) => +(c.seconds / 3600).toFixed(1)), backgroundColor: COLORS }],
    },
    options: { indexAxis: "y", maintainAspectRatio: false, plugins: { legend: { display: false } }, scales: { x: axis, y: { ...axis, grid: { display: false } } } },
  });
}

function renderHeatmap(stats) {
  const hours = Array.from({ length: 7 }, () => new Array(24).fill(0));
  for (const vod of stats.vods) {
    const start = Date.parse(vod.created_at);
    const end = start + vod.duration_seconds * 1000;
    for (let t = start; t < end; t += 15 * 60 * 1000) {
      const d = new Date(t);
      hours[d.getDay()][d.getHours()] += 0.25;
    }
  }
  const max = Math.max(1, ...hours.flat());
  const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const cells = [el("div", {})];
  for (let h = 0; h < 24; h++) cells.push(el("div", { class: "hour" }, h % 3 === 0 ? h : ""));
  days.forEach((day, d) => {
    cells.push(el("div", { class: "lbl" }, day));
    for (let h = 0; h < 24; h++) {
      const v = hours[d][h];
      cells.push(el("div", {
        class: "cell",
        title: `${day} ${h}:00 · ${v.toFixed(1)}h live`,
        style: v ? `background: color-mix(in srgb, var(--accent) ${Math.round(18 + 82 * (v / max))}%, transparent)` : null,
      }));
    }
  });
  document.getElementById("heatmap").replaceChildren(...cells);
}

function renderTables(stats) {
  rankTable(
    document.getElementById("chatters"),
    ["#", "Chatter", "Messages", "Streams"],
    stats.top_chatters.map((c, i) =>
      el("tr", {}, el("td", { class: "rank-n" }, i + 1), el("td", {}, c.display_name),
        el("td", { class: "num" }, formatNumber(c.message_count)), el("td", { class: "num" }, formatNumber(c.streams_attended))),
    ),
  );
  rankTable(
    document.getElementById("emotes"),
    ["#", "Emote", "Uses"],
    stats.top_emotes.map((e, i) =>
      el("tr", {}, el("td", { class: "rank-n" }, i + 1),
        el("td", {}, e.emote_id ? el("img", { class: "emote", src: emoteUrl(e.emote_id), alt: e.emote, title: e.emote }) : null, " ", e.emote),
        el("td", { class: "num" }, formatNumber(e.use_count))),
    ),
  );
}

try {
  const stats = await api("/api/stats");
  renderCards(stats);
  renderCharts(stats);
  renderHeatmap(stats);
  renderTables(stats);
} catch (err) {
  console.error(err);
  document.getElementById("cards").replaceChildren(el("div", { class: "muted" }, "Couldn't load stats. Try again in a moment."));
}
initLivePill();
