import { api, el, formatDate, formatDuration, formatNumber, initLivePill, mediaUrl, emoteUrl } from "./common.js";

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
  player.addEventListener(Twitch.Player.SEEK, () => emit("seek"));
  setInterval(() => emit("tick"), 500);
  playback = {
    time: () => player.getCurrentTime() || 0,
    seek: (sec) => { player.seek(sec); player.play(); },
  };
}

function setSourceNote(text) {
  document.getElementById("source-note").textContent = text;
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

  document.title = `${vod.title} · sennyk4 VODs`;
  document.getElementById("title").textContent = vod.title;

  const startAt = Number.parseFloat(params.get("t")) || 0;
  if (vod.video_key) {
    useNativePlayer(vod, startAt, () => {
      setSourceNote("The archived copy couldn't be loaded, so this is playing from Twitch.");
      useTwitchPlayer(vod, playback.time() || startAt);
    });
  } else {
    setSourceNote("This broadcast hasn't been archived yet, so it's playing from Twitch.");
    useTwitchPlayer(vod, startAt);
    document.querySelector(".grid-2").hidden = true;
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
  else if (!vod.video_key) chatLog.replaceChildren(el("div", { class: "chat-empty" }, "Chat replay will appear here once this broadcast is archived."));
  else chatLog.replaceChildren(el("div", { class: "chat-empty" }, "No chat replay for this VOD."));
}

function drawActivity(timeline) {
  if (!window.Chart || !timeline.length) return;
  new Chart(document.getElementById("activity"), {
    type: "bar",
    data: {
      labels: timeline.map((_, i) => formatDuration(i * 60)),
      datasets: [{ data: timeline, backgroundColor: "#a970ff", borderWidth: 0, barPercentage: 1, categoryPercentage: 1 }],
    },
    options: {
      maintainAspectRatio: false,
      plugins: { legend: { display: false } },
      scales: { x: { ticks: { color: "#adadb8", maxTicksLimit: 12 }, grid: { display: false } }, y: { ticks: { color: "#adadb8" }, grid: { color: "#2f2f35" } } },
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

loadVod();
initLivePill();
