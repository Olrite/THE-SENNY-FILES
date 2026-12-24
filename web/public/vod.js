import { api, el, formatDate, formatDuration, formatNumber, initLivePill, mediaUrl, emoteUrl, themeColors } from "./common.js";

const MAX_CHAT_LINES = 150;

const TWITCH_EMBED_SCRIPT = "https://player.twitch.tv/js/embed/v1.js";

const playerWrap = document.querySelector(".player-wrap");
const chatLog = document.getElementById("chat");
const params = new URLSearchParams(location.search);
const id = params.get("id");

// Playback is either our archived MP4 in a <video> element or Twitch's embedded player.
const listeners = { tick: new Set(), seek: new Set() };
const emit = (type) => listeners[type].forEach((fn) => fn());
let playback = { time: () => 0, seek: () => {} };

function seek(seconds) {
  playback.seek(seconds);
}

function useNativePlayer(vod, startAt, onError) {
  const video = el("video", { controls: true, preload: "metadata", playsinline: true, poster: mediaUrl(vod.thumbnail_key) || vod.thumbnail_url });
  video.addEventListener("timeupdate", () => emit("tick"));
  video.addEventListener("seeked", () => emit("seek"));
  video.addEventListener("error", onError, { once: true });
  if (startAt > 0) video.addEventListener("loadedmetadata", () => { video.currentTime = startAt; }, { once: true });
  video.src = mediaUrl(vod.video_key);
  playerWrap.replaceChildren(video);
  playback = {
    time: () => video.currentTime,
    seek: (s) => { video.currentTime = s; video.play().catch(() => {}); },
  };
}

function loadTwitchEmbed() {
  if (window.Twitch?.Player) return Promise.resolve();
  return new Promise((resolve, reject) => {
    document.head.append(el("script", { src: TWITCH_EMBED_SCRIPT, onload: resolve, onerror: reject }));
  });
}

async function useTwitchPlayer(vod, startAt) {
  const mount = el("div", { id: "twitch-player" });
  playerWrap.replaceChildren(mount);
  try {
    await loadTwitchEmbed();
  } catch {
    playerWrap.replaceChildren(el("div", { class: "chat-empty" }, "Couldn't load Twitch's player."));
    return;
  }
  const s = Math.floor(startAt);
  const player = new Twitch.Player("twitch-player", {
    width: "100%",
    height: "100%",
    video: `v${vod.id}`,
    parent: [location.hostname],
    autoplay: false,
    time: `${Math.floor(s / 3600)}h${Math.floor((s % 3600) / 60)}m${s % 60}s`,
  });
  // getCurrentTime() stays 0 until playback starts, even after the player seeks to ?t=.
  let current = s;
  const readTime = () => {
    const t = player.getCurrentTime();
    if (typeof t === "number" && t > 0) current = t;
    return current;
  };
  player.addEventListener(Twitch.Player.READY, () => { readTime(); emit("seek"); });
  player.addEventListener(Twitch.Player.SEEK, () => {
    const t = player.getCurrentTime();
    if (typeof t === "number") current = t;
    emit("seek");
  });
  setInterval(() => { readTime(); emit("tick"); }, 500);
  playback = {
    time: () => readTime(),
    seek: (sec) => { current = sec; player.seek(sec); player.play(); },
  };
}

function setSourceNote(text) {
  document.getElementById("source-note").textContent = text;
}

function showUnavailableStats() {
  const message = "This data isn't available because this broadcast hasn't been archived yet.";
  for (const panel of document.querySelectorAll(".grid-2 .panel")) {
    panel.querySelector(".muted")?.remove();
    panel.querySelector(".chart-box")?.remove();
    panel.querySelector("table")?.remove();
    panel.append(el("div", { class: "notice" }, message));
  }
}

function showDownscaleNotice(vod) {
  const box = document.getElementById("downscale-notice");
  if (!vod.downscale_notice || !vod.downscale_due_at) {
    box.hidden = true;
    box.textContent = "";
    return;
  }
  box.hidden = false;
  box.textContent = "Downgrading resolution soon";
}

function rankTable(table, headers, rows) {
  table.replaceChildren(
    el("thead", {}, el("tr", {}, headers.map((h) => el("th", {}, h)))),
    el("tbody", {}, rows),
  );
  if (!rows.length) table.replaceChildren(el("tbody", {}, el("tr", {}, el("td", { class: "muted" }, "No data yet."))));
}

async function loadVod() {
  if (!id) {
    document.getElementById("title").textContent = "VOD not found";
    return;
  }
  let vod;
  try {
    vod = await api(`/api/vods/${encodeURIComponent(id)}`);
  } catch {
    document.getElementById("title").textContent = "VOD not found";
    chatLog.replaceChildren(el("div", { class: "chat-empty" }, "No chat available."));
    return;
  }

  document.title = `${vod.title} · sk4.lol`;
  document.getElementById("title").textContent = vod.title;
  showDownscaleNotice(vod);

  const startAt = Number.parseFloat(params.get("t")) || 0;
  if (vod.video_key) {
    useNativePlayer(vod, startAt, () => {
      setSourceNote("The archived copy couldn't be loaded, so this is playing from Twitch.");
      useTwitchPlayer(vod, playback.time() || startAt);
    });
  } else {
    setSourceNote("This broadcast hasn't been archived yet, so it's playing from Twitch.");
    useTwitchPlayer(vod, startAt);
    showUnavailableStats();
  }

  const meta = [
    el("span", {}, formatDate(vod.created_at, { weekday: "short", month: "long", day: "numeric", year: "numeric" })),
    el("span", {}, formatDuration(vod.duration_seconds)),
    vod.game && el("span", {}, vod.game),
    vod.message_count != null && el("span", {}, `${formatNumber(vod.message_count)} messages from ${formatNumber(vod.unique_chatters)} chatters`),
    el("a", { href: `https://www.twitch.tv/videos/${vod.id}`, target: "_blank", rel: "noopener" }, "Original on Twitch"),
  ];
  document.getElementById("meta").replaceChildren(...meta.filter(Boolean));

  document.getElementById("chapters").replaceChildren(
    ...(vod.chapters.length > 1 ? vod.chapters : []).map((ch) =>
      el("button", { class: "chapter", onclick: () => seek(ch.start_seconds) }, `${formatDuration(ch.start_seconds)} · ${ch.game}`),
    ),
  );

  if (!vod.video_key) {
    loadTwitchChat(vod.id, startAt);
    return;
  }

  rankTable(
    document.getElementById("chatters"),
    ["#", "Chatter", "Messages"],
    vod.top_chatters.map((c, i) =>
      el("tr", {}, el("td", { class: "rank-n" }, i + 1), el("td", {}, c.display_name), el("td", { class: "num" }, formatNumber(c.message_count))),
    ),
  );
  rankTable(
    document.getElementById("emotes"),
    ["#", "Emote", "Uses"],
    vod.top_emotes.map((e, i) =>
      el(
        "tr",
        {},
        el("td", { class: "rank-n" }, i + 1),
        el("td", {}, e.emote_id ? el("img", { class: "emote", src: emoteUrl(e.emote_id), alt: e.emote, title: e.emote }) : null, " ", e.emote),
        el("td", { class: "num" }, formatNumber(e.use_count)),
      ),
    ),
  );

  drawActivity(vod.timeline);
  if (vod.chat_key) loadChat(mediaUrl(vod.chat_key));
  else chatLog.replaceChildren(el("div", { class: "chat-empty" }, "No chat replay for this VOD."));
}

function drawActivity(timeline) {
  if (!window.Chart || !timeline.length) return;
  const theme = themeColors();
  new Chart(document.getElementById("activity"), {
    type: "bar",
    data: {
      labels: timeline.map((_, i) => formatDuration(i * 60)),
      datasets: [{ data: timeline, backgroundColor: theme.accent, borderWidth: 0, barPercentage: 1, categoryPercentage: 1 }],
    },
    options: {
      maintainAspectRatio: false,
      plugins: { legend: { display: false } },
      scales: { x: { ticks: { color: theme.muted, maxTicksLimit: 12 }, grid: { display: false } }, y: { ticks: { color: theme.muted }, grid: { color: theme.line } } },
      onClick: (_evt, elements) => { if (elements.length) seek(elements[0].index * 60); },
    },
  });
}

// Chat file format written by the archiver:
// { comments: [[offsetSeconds, displayName, color, fragments]] }, fragment = "text" | [emoteId, "text"]
async function loadChat(url) {
  let comments;
  try {
    comments = (await api(url)).comments;
  } catch {
    chatLog.replaceChildren(el("div", { class: "chat-empty" }, "Chat replay unavailable."));
    return;
  }
  if (!comments.length) {
    chatLog.replaceChildren(el("div", { class: "chat-empty" }, "Nobody chatted during this stream."));
    return;
  }

  let rendered = 0;

  const line = ([offset, name, color, fragments]) =>
    el(
      "div",
      { class: "chat-line" },
      el("span", { class: "name", style: `color:${color || "#a970ff"}`, title: formatDuration(offset) }, name),
      ": ",
      fragments.map((f) =>
        typeof f === "string" ? f : el("img", { class: "emote", src: emoteUrl(f[0]), alt: f[1], title: f[1] }),
      ),
    );

  const indexAt = (time) => {
    let lo = 0;
    let hi = comments.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (comments[mid][0] <= time) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };

  const sync = (reset = false) => {
    const target = indexAt(playback.time());
    if (!reset && target === rendered) return;
    const nearBottom = reset || chatLog.scrollHeight - chatLog.scrollTop - chatLog.clientHeight < 80;
    if (reset || target < rendered || target - rendered > MAX_CHAT_LINES) {
      chatLog.replaceChildren(...comments.slice(Math.max(0, target - MAX_CHAT_LINES), target).map(line));
    } else {
      chatLog.append(...comments.slice(rendered, target).map(line));
      while (chatLog.childElementCount > MAX_CHAT_LINES) chatLog.firstElementChild.remove();
    }
    rendered = target;
    if (nearBottom) chatLog.scrollTop = chatLog.scrollHeight;
  };

  listeners.tick.add(() => sync());
  listeners.seek.add(() => sync(true));
  sync(true);
}

// Loads that broadcast's chat from Twitch and keeps it in sync with the embedded player.
async function loadTwitchChat(vodId, startAt) {
  const panel = document.querySelector(".chat-panel");
  panel.classList.remove("twitch-chat");
  panel.querySelector("header").textContent = "Chat replay";
  if (!document.getElementById("chat")) {
    panel.append(el("div", { class: "chat-log", id: "chat" }));
  }
  const log = document.getElementById("chat");
  log.replaceChildren(el("div", { class: "chat-empty" }, "Loading chat from this broadcast…"));

  let comments = [];
  let cursor = null;
  let hasNext = true;
  let loading = false;
  let loadedFrom = 0;
  let loadedUntil = 0;

  const fetchPage = async (offset) => {
    if (loading) return false;
    loading = true;
    const reset = offset != null;
    const qs = new URLSearchParams();
    if (reset) qs.set("offset", String(Math.max(0, Math.floor(offset))));
    else if (cursor) qs.set("cursor", cursor);
    else {
      loading = false;
      return false;
    }
    try {
      const page = await api(`/api/vods/${encodeURIComponent(vodId)}/chat?${qs}`);
      comments = reset ? page.comments : comments.concat(page.comments);
      cursor = page.cursor;
      hasNext = page.has_next;
      if (reset) loadedFrom = Math.max(0, Math.floor(offset));
      loadedUntil = comments.length ? comments[comments.length - 1][0] : loadedFrom;
      return true;
    } catch {
      if (!comments.length) log.replaceChildren(el("div", { class: "chat-empty" }, "Chat for this broadcast isn't available from Twitch."));
      hasNext = false;
      return false;
    } finally {
      loading = false;
    }
  };

  await fetchPage(startAt);
  if (!comments.length && !hasNext) {
    if (!log.querySelector(".chat-empty")) log.replaceChildren(el("div", { class: "chat-empty" }, "Nobody chatted during this part of the stream."));
    return;
  }
  bindChat(() => comments, async () => {
    const time = playback.time();
    // A seek outside the loaded window has to start a new download at that timestamp.
    // Ignore the player's initial 0 before it has applied the start time.
    if (time === 0 && loadedFrom > 2) return false;
    if (time < loadedFrom - 2 || time > loadedUntil + 45) {
      log.replaceChildren(el("div", { class: "chat-empty" }, "Loading chat from this broadcast…"));
      await fetchPage(time);
      return true;
    }
    if (hasNext && time > loadedUntil - 20) await fetchPage(null);
    return false;
  });
}

function bindChat(getComments, beforeSync) {
  const commentsOf = () => getComments();
  let rendered = 0;
  let syncing = false;
  const line = ([offset, name, color, fragments]) =>
    el(
      "div",
      { class: "chat-line" },
      el("span", { class: "name", style: `color:${color || "#a970ff"}`, title: formatDuration(offset) }, name),
      ": ",
      fragments.map((f) =>
        typeof f === "string" ? f : el("img", { class: "emote", src: emoteUrl(f[0]), alt: f[1], title: f[1] }),
      ),
    );
  const indexAt = (time) => {
    const comments = commentsOf();
    let lo = 0;
    let hi = comments.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (comments[mid][0] <= time) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  const sync = async (reset = false) => {
    if (syncing) return;
    syncing = true;
    try {
      if (beforeSync && (await beforeSync())) reset = true;
      const comments = commentsOf();
      const log = document.getElementById("chat");
      if (!log) return;
      const target = indexAt(playback.time());
      if (!reset && target === rendered) return;
      const nearBottom = reset || log.scrollHeight - log.scrollTop - log.clientHeight < 80;
      if (reset || target < rendered || target - rendered > MAX_CHAT_LINES) {
        log.replaceChildren(...comments.slice(Math.max(0, target - MAX_CHAT_LINES), target).map(line));
      } else {
        log.append(...comments.slice(rendered, target).map(line));
        while (log.childElementCount > MAX_CHAT_LINES) log.firstElementChild.remove();
      }
      rendered = target;
      if (nearBottom) log.scrollTop = log.scrollHeight;
    } finally {
      syncing = false;
    }
  };
  listeners.tick.add(() => { sync(); });
  listeners.seek.add(() => { sync(true); });
  sync(true);
}

loadVod();
initLivePill();
