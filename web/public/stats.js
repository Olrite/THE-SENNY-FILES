import { api, el, formatDate, formatHours, formatNumber, initLivePill, emoteUrl, themeColors } from "./common.js";

const allTimeNote = document.getElementById("all-time-note");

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
    el("thead", {}, el("tr", {}, headers.map((h, i) => el("th", { class: i === headers.length - 1 ? "num" : "" }, h)))),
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

const charts = {};

function renderCharts(stats) {
  if (!window.Chart) return;
  for (const chart of Object.values(charts)) chart.destroy();

  const streams = [...stats.streams].reverse().slice(-50);
  charts.viewers = new Chart(document.getElementById("viewers"), {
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
  charts.messages = new Chart(document.getElementById("messages"), {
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

}

function renderCategories(categories) {
  const box = document.getElementById("categories");
  const top = (categories || []).slice(0, 10);
  if (!top.length) {
    box.replaceChildren(el("div", { class: "muted" }, "No data yet."));
    return;
  }
  const max = Math.max(...top.map((c) => c.seconds), 1);
  box.replaceChildren(...top.map((category) => {
    const hours = category.seconds / 3600;
    const label = hours >= 10 ? hours.toFixed(0) : hours.toFixed(1);
    return el(
      "div",
      { class: "category-row", title: `${category.game} · ${label}h` },
      el("div", { class: "category-name" }, category.game),
      el("div", { class: "category-track" }, el("div", { class: "category-fill", style: `width:${(category.seconds / max) * 100}%` })),
      el("div", { class: "category-hours" }, `${label}h`),
    );
  }));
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

function chatterRows(rows, countKey) {
  return (rows || []).slice(0, 10).map((c, i) =>
    el("tr", {}, el("td", { class: "rank-n" }, i + 1), el("td", { class: "rank-name" }, c.display_name),
      el("td", { class: "num" }, formatNumber(c[countKey]))),
  );
}

function renderTables(stats) {
  rankTable(
    document.getElementById("chatters"),
    ["#", "Chatter", "Messages"],
    chatterRows(stats.top_chatters, "message_count"),
  );
  rankTable(
    document.getElementById("emotes"),
    ["#", "Emote", "Uses"],
    stats.top_emotes.slice(0, 10).map((e, i) =>
      el("tr", {}, el("td", { class: "rank-n" }, i + 1),
        el("td", { class: "rank-name" }, e.emote_id ? el("img", { class: "emote", src: emoteUrl(e.emote_id), alt: e.emote, title: e.emote }) : null, " ", e.emote),
        el("td", { class: "num" }, formatNumber(e.use_count))),
    ),
  );
  rankTable(
    document.getElementById("link-chatters"),
    ["#", "Chatter", "Links"],
    chatterRows(stats.top_link_chatters, "link_count"),
  );
  rankTable(
    document.getElementById("mention-chatters"),
    ["#", "Chatter", "Mentions"],
    chatterRows(stats.top_mention_chatters, "mention_count"),
  );
  rankTable(
    document.getElementById("emote-chatters"),
    ["#", "Chatter", "Emotes"],
    chatterRows(stats.top_emote_chatters, "emote_count"),
  );
}

function localDate(iso) {
  const date = new Date(iso);
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

function shiftDate(date, days) {
  const next = new Date(`${date}T12:00:00`);
  next.setDate(next.getDate() + days);
  return localDate(next.toISOString());
}

const rangeForm = document.getElementById("range");
const fromInput = document.getElementById("from");
const toInput = document.getElementById("to");
const rangeStatus = document.getElementById("range-status");
const initial = new URLSearchParams(location.search);
fromInput.value = initial.get("from") || "";
toInput.value = initial.get("to") || "";

function last30Range() {
  const today = localDate(new Date().toISOString());
  return { from: shiftDate(today, -29), to: today };
}

function setRangeStatus(text) {
  rangeStatus.textContent = text || "";
  rangeStatus.hidden = !text;
}

function highlightRangeButtons() {
  const allTime = !fromInput.value && !toInput.value;
  const last30 = last30Range();
  const isLast30 = fromInput.value === last30.from && toInput.value === last30.to;
  document.getElementById("range-all").classList.toggle("active", allTime);
  document.getElementById("range-30").classList.toggle("active", isLast30);
  document.getElementById("range-all").setAttribute("aria-pressed", allTime ? "true" : "false");
  document.getElementById("range-30").setAttribute("aria-pressed", isLast30 ? "true" : "false");
  allTimeNote.hidden = !allTime;
}

function setAllTimeNote() {
  allTimeNote.textContent = "All time only includes streams that were still public on Twitch when this archive started on December 24, 2026.";
}

function renderStats(stats) {
  renderCards(stats);
  renderCharts(stats);
  renderCategories(stats.categories);
  renderHeatmap(stats);
  renderTables(stats);
  if (stats.available?.first) fromInput.min = toInput.min = localDate(stats.available.first);
  if (stats.available?.last) fromInput.max = toInput.max = localDate(stats.available.last);
  setAllTimeNote();
  highlightRangeButtons();
  const last30 = last30Range();
  const preset = (!stats.range?.from && !stats.range?.to)
    || (stats.range?.from === last30.from && stats.range?.to === last30.to);
  setRangeStatus(preset ? "" : `${stats.range.from || "Start"} to ${stats.range.to || "today"}`);
}

async function loadStats() {
  if (fromInput.value && toInput.value && fromInput.value > toInput.value) {
    setRangeStatus("From date must be on or before to date.");
    return;
  }
  const params = new URLSearchParams();
  if (fromInput.value) params.set("from", fromInput.value);
  if (toInput.value) params.set("to", toInput.value);
  if (fromInput.value || toInput.value) params.set("tz", String(new Date().getTimezoneOffset()));
  history.replaceState(null, "", params.toString() ? `?${params}` : location.pathname);
  highlightRangeButtons();
  setRangeStatus("Loading…");
  try {
    renderStats(await api(`/api/stats?${params}`));
  } catch (err) {
    console.error(err);
    document.getElementById("cards").replaceChildren(el("div", { class: "muted" }, "Couldn't load stats. Try again in a moment."));
  }
}

rangeForm.addEventListener("submit", (event) => {
  event.preventDefault();
  loadStats();
});
fromInput.addEventListener("change", loadStats);
toInput.addEventListener("change", loadStats);
document.getElementById("range-all").addEventListener("click", () => {
  fromInput.value = "";
  toInput.value = "";
  loadStats();
});
document.getElementById("range-30").addEventListener("click", () => {
  const range = last30Range();
  toInput.value = range.to;
  fromInput.value = range.from;
  loadStats();
});

loadStats();
initLivePill();
