import { api, el, formatDate, formatDuration, formatNumber, initLivePill, mediaUrl, emoteUrl, themeColors } from "./common.js";
import { canTranscode, startTranscode } from "./vod-transcode.js";

const MAX_CHAT_LINES = 150;
const SEEK_STEP = 5;

const TWITCH_EMBED_SCRIPT = "https://player.twitch.tv/js/embed/v1.js";

const playerWrap = document.querySelector(".player-wrap");
const chatLog = document.getElementById("chat");
const watchLayout = document.querySelector(".watch");
const chatPanel = document.querySelector(".chat-panel");
const params = new URLSearchParams(location.search);
const id = params.get("id");

// Playback is either our archived MP4 in a <video> element or Twitch's embedded player.
const listeners = { tick: new Set(), seek: new Set() };
const emit = (type) => listeners[type].forEach((fn) => fn());
let playback = { time: () => 0, seek: () => {} };

function seek(seconds) {
  playback.seek(seconds);
}

function isTypingTarget(target) {
  if (!(target instanceof Element)) return false;
  if (target.isContentEditable) return true;
  return Boolean(target.closest("input, textarea, select, [contenteditable], .chat-panel, .chat-log"));
}

function theaterActive() {
  return document.body.classList.contains("theater-mode");
}

function syncTheaterChatHeight() {
  if (!chatPanel) return;
  chatPanel.style.height = "";
  chatPanel.style.minHeight = "";
  chatPanel.style.maxHeight = "";
}

function syncTheaterButton() {
  const button = document.querySelector(".player-theater");
  if (!button) return;
  const on = theaterActive();
  button.setAttribute("aria-pressed", on ? "true" : "false");
  button.setAttribute("aria-label", on ? "Exit theater mode" : "Theater mode");
  button.textContent = on ? "Exit theater" : "Theater";
}

function setTheater(on) {
  document.body.classList.toggle("theater-mode", Boolean(on));
  watchLayout?.classList.toggle("theater", Boolean(on));
  syncTheaterButton();
  requestAnimationFrame(syncTheaterChatHeight);
  document.dispatchEvent(new Event("sk4-theaterchange"));
}

window.addEventListener("resize", syncTheaterChatHeight);

const SPEEDS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];
const QUALITY_HEIGHTS = [720, 480, 360];

function savedSpeed() {
  const value = Number(localStorage.getItem("sk4-vod-speed"));
  return SPEEDS.includes(value) ? value : 1;
}

function savedVolume() {
  const raw = localStorage.getItem("sk4-vod-volume");
  if (raw == null || raw === "") return 1;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 && value <= 1 ? value : 1;
}

function qualityOptions(sourceHeight) {
  const options = [{ id: "source", label: sourceHeight ? `${sourceHeight}p` : "Source", height: null }];
  if (!canTranscode()) return options;
  for (const height of QUALITY_HEIGHTS) {
    if (!sourceHeight || height < sourceHeight) options.push({ id: String(height), label: `${height}p`, height });
  }
  return options;
}

function chapterAt(chapters, time) {
  let current = null;
  for (const chapter of chapters || []) {
    if (chapter.start_seconds <= time) current = chapter;
    else break;
  }
  return current;
}

function useNativePlayer(vod, startAt, onError) {
  const shell = el("div", { class: "player-shell" });
  const video = el("video", { preload: "metadata", playsinline: true, poster: mediaUrl(vod.thumbnail_key) || vod.thumbnail_url });
  const freeze = el("canvas", { class: "player-freeze", hidden: true });
  const status = el("div", { class: "player-status", hidden: true });
  const timeline = el("div", { class: "player-timeline", role: "slider", tabindex: "0", "aria-label": "Seek" });
  const bands = el("div", { class: "player-bands" });
  const played = el("div", { class: "player-played" });
  const scrub = el("div", { class: "player-scrub", hidden: true });
  const thumb = el("div", { class: "player-preview-thumb" });
  const tipTime = el("div", { class: "player-preview-time" });
  const tipGame = el("div", { class: "player-preview-game" });
  const tip = el("div", { class: "player-tip", hidden: true }, thumb, tipTime, tipGame);
  const marks = el("div", { class: "player-marks", hidden: true });
  const markTip = el("div", { class: "player-mark-tip", hidden: true, role: "tooltip" });
  marks.append(markTip);
  timeline.append(bands, played, scrub, tip);

  const playButton = el("button", { type: "button", class: "player-btn", "aria-label": "Play" }, "Play");
  const timeLabel = el("span", { class: "player-time" }, "0:00 / 0:00");
  const categoryLabel = el("span", { class: "player-category" });
  const volumeButton = el("button", { type: "button", class: "player-btn", "aria-label": "Mute" }, "Mute");
  const volumeSlider = el("input", {
    type: "range",
    class: "player-volume",
    min: "0",
    max: "1",
    step: "0.05",
    "aria-label": "Volume",
  });
  const speedSelect = el("select", { class: "player-select", "aria-label": "Playback speed" });
  for (const speed of SPEEDS) speedSelect.append(el("option", { value: String(speed) }, `${speed}x`));
  speedSelect.value = String(savedSpeed());
  const qualitySelect = el("select", { class: "player-select", "aria-label": "Video quality" });
  const qualities = qualityOptions(vod.height);
  for (const quality of qualities) qualitySelect.append(el("option", { value: quality.id }, quality.label));
  const savedQuality = localStorage.getItem("sk4-vod-quality");
  if (qualities.some((quality) => quality.id === savedQuality)) qualitySelect.value = savedQuality;
  const theaterButton = el("button", {
    type: "button",
    class: "player-btn player-theater",
    "aria-label": theaterActive() ? "Exit theater mode" : "Theater mode",
    "aria-pressed": theaterActive() ? "true" : "false",
  }, theaterActive() ? "Exit theater" : "Theater");
  const fullscreenButton = el("button", { type: "button", class: "player-btn", "aria-label": "Maximize" }, "Maximize");
  const controls = el("div", { class: "player-controls" }, playButton, timeLabel, volumeButton, volumeSlider, categoryLabel, speedSelect, qualitySelect, theaterButton, fullscreenButton);

  const parent = playerWrap.parentElement;
  const next = playerWrap.nextSibling;
  playerWrap.replaceChildren(video, freeze, status);
  const chrome = el("div", { class: "player-chrome" }, timeline, marks, controls);
  shell.append(playerWrap, chrome);
  parent.insertBefore(shell, next);

  const chapters = vod.chapters || [];
  const duration = () => vod.duration_seconds || video.duration || 0;
  let timelineOffset = 0;
  let transcode = null;
  let transcodeAbort = null;
  let switching = false;
  let failed = false;
  let heldTime = null;
  let storyboard = null;
  const poster = mediaUrl(vod.thumbnail_key) || vod.thumbnail_url || "";

  const currentTime = () => heldTime ?? timelineOffset + (video.currentTime || 0);
  const showFreeze = () => {
    if (!video.videoWidth || !video.videoHeight) return;
    freeze.width = video.videoWidth;
    freeze.height = video.videoHeight;
    freeze.getContext("2d").drawImage(video, 0, 0, freeze.width, freeze.height);
    freeze.hidden = false;
  };
  const hideFreeze = () => {
    freeze.hidden = true;
  };
  const setStatus = (text) => {
    status.hidden = !text;
    status.textContent = text || "";
  };

  const renderTimeline = () => {
    const total = duration();
    bands.replaceChildren(...chapters.map((chapter, index) => {
      const next = chapters[index + 1]?.start_seconds ?? total;
      const left = total ? (chapter.start_seconds / total) * 100 : 0;
      const width = total ? (Math.max(0, next - chapter.start_seconds) / total) * 100 : 0;
      return el("span", {
        class: `player-band${index % 2 ? " alt" : ""}`,
        style: `left:${left}%;width:${width}%`,
        title: `${formatDuration(chapter.start_seconds)} · ${chapter.game}`,
      });
    }));
    const changes = chapters.filter((chapter, index) => index > 0 && chapter.start_seconds > 0);
    marks.hidden = !changes.length || !total;
    markTip.hidden = true;
    marks.replaceChildren(...changes.map((chapter) => {
      const left = Math.max(0, Math.min(100, (chapter.start_seconds / total) * 100));
      const mark = el("button", {
        type: "button",
        class: "player-mark",
        style: `left:${left}%`,
        "aria-label": `Changes to ${chapter.game} at ${formatDuration(chapter.start_seconds)}`,
        onclick: (event) => {
          event.stopPropagation();
          hideMarkTip();
          seekTo(chapter.start_seconds);
        },
      });
      const reveal = () => showMarkTip(mark, chapter);
      mark.addEventListener("mouseenter", reveal);
      mark.addEventListener("focus", reveal);
      mark.addEventListener("mouseleave", hideMarkTip);
      mark.addEventListener("blur", hideMarkTip);
      return mark;
    }), markTip);
  };

  const hideMarkTip = () => {
    markTip.hidden = true;
  };

  const showMarkTip = (mark, chapter) => {
    markTip.hidden = false;
    markTip.replaceChildren(
      el("div", { class: "player-mark-tip-game" }, chapter.game || "Unknown category"),
      el("div", { class: "player-mark-tip-time" }, formatDuration(chapter.start_seconds)),
    );
    const marksRect = marks.getBoundingClientRect();
    const markRect = mark.getBoundingClientRect();
    const center = markRect.left - marksRect.left + markRect.width / 2;
    const half = Math.max(markTip.offsetWidth / 2, 1);
    const x = Math.max(half, Math.min(Math.max(half, marksRect.width - half), center));
    markTip.style.left = `${x}px`;
  };

  const showThumb = (time) => {
    if (!storyboard) {
      thumb.hidden = !poster;
      thumb.style.width = "";
      thumb.style.height = "";
      thumb.style.backgroundImage = poster ? `url("${poster}")` : "";
      thumb.style.backgroundSize = "cover";
      thumb.style.backgroundPosition = "center";
      return;
    }
    const interval = storyboard.interval || (duration() / storyboard.count) || 1;
    const frame = Math.max(0, Math.min(storyboard.count - 1, Math.floor(time / interval)));
    const perImage = storyboard.rows * storyboard.cols;
    const image = storyboard.images[Math.min(storyboard.images.length - 1, Math.floor(frame / perImage))];
    const local = frame % perImage;
    const col = local % storyboard.cols;
    const row = Math.floor(local / storyboard.cols);
    thumb.hidden = false;
    thumb.style.width = `${storyboard.width}px`;
    thumb.style.height = `${storyboard.height}px`;
    thumb.style.backgroundImage = `url("${storyboard.base}${image}")`;
    thumb.style.backgroundSize = `${storyboard.cols * storyboard.width}px ${storyboard.rows * storyboard.height}px`;
    thumb.style.backgroundPosition = `${-col * storyboard.width}px ${-row * storyboard.height}px`;
  };

  const showHover = (event) => {
    const rect = timeline.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
    const time = ratio * duration();
    const chapter = chapterAt(chapters, time);
    scrub.hidden = false;
    scrub.style.left = `${ratio * 100}%`;
    tip.hidden = false;
    tipTime.textContent = formatDuration(time);
    tipGame.textContent = chapter ? chapter.game : "";
    tipGame.hidden = !chapter;
    showThumb(time);
    const half = tip.offsetWidth / 2;
    const x = Math.max(half, Math.min(rect.width - half, ratio * rect.width));
    tip.style.left = `${x}px`;
  };

  const hideHover = () => {
    scrub.hidden = true;
    tip.hidden = true;
  };

  const syncControls = () => {
    const time = currentTime();
    const total = duration();
    playButton.textContent = video.paused ? "Play" : "Pause";
    timeLabel.textContent = `${formatDuration(time)} / ${formatDuration(total)}`;
    played.style.width = `${total ? Math.min(100, (time / total) * 100) : 0}%`;
    const chapter = chapterAt(chapters, time);
    categoryLabel.textContent = chapter ? chapter.game : "";
    document.querySelectorAll("#chapters .chapter").forEach((button) => {
      button.classList.toggle("active", chapter && button.dataset.start === String(chapter.start_seconds));
    });
  };

  const seekTo = (seconds, resume = true) => {
    const target = Math.max(0, Math.min(duration() || seconds, seconds));
    if (transcode || qualitySelect.value !== "source") {
      switchQuality(qualitySelect.value, target, resume || !video.paused);
      return;
    }
    video.currentTime = target;
    if (resume) video.play().catch(() => {});
    emit("seek");
  };

  const stopTranscode = () => {
    transcodeAbort?.abort();
    transcodeAbort = null;
    transcode?.stop();
    transcode = null;
    timelineOffset = 0;
  };

  const playSource = (at, resume) => {
    stopTranscode();
    video.src = mediaUrl(vod.video_key);
    const apply = () => {
      video.playbackRate = Number(speedSelect.value) || 1;
      if (at > 0) video.currentTime = at;
      if (resume) video.play().catch(() => {});
      syncControls();
      emit("seek");
    };
    if (video.readyState >= 1) apply();
    else video.addEventListener("loadedmetadata", apply, { once: true });
  };

  const switchQuality = async (qualityId, at, resume) => {
    const quality = qualities.find((item) => item.id === qualityId) || qualities[0];
    localStorage.setItem("sk4-vod-quality", quality.id);
    if (!quality.height) {
      heldTime = null;
      hideFreeze();
      playSource(at, resume);
      return;
    }
    switching = true;
    heldTime = at;
    showFreeze();
    video.pause();
    stopTranscode();
    setStatus(`Transcoding ${quality.label} in your browser…`);
    syncControls();
    const abort = new AbortController();
    transcodeAbort = abort;
    try {
      const session = await startTranscode({
        url: mediaUrl(vod.video_key),
        video,
        targetHeight: quality.height,
        startAt: at,
        duration: duration(),
        signal: abort.signal,
        onStatus: setStatus,
      });
      if (abort.signal.aborted) {
        session.stop();
        return;
      }
      transcode = session;
      timelineOffset = session.timelineOffset;
      heldTime = null;
      hideFreeze();
      video.playbackRate = Number(speedSelect.value) || 1;
      if (resume) video.play().catch(() => {});
      syncControls();
      emit("seek");
    } catch (err) {
      if (abort.signal.aborted) return;
      heldTime = null;
      hideFreeze();
      setStatus("Couldn't transcode that quality, so the archived copy is playing instead.");
      qualitySelect.value = "source";
      playSource(at, resume);
    } finally {
      switching = false;
    }
  };

  video.addEventListener("timeupdate", () => { syncControls(); emit("tick"); });
  video.addEventListener("seeked", () => { syncControls(); emit("seek"); });
  video.addEventListener("play", syncControls);
  video.addEventListener("pause", syncControls);
  video.addEventListener("error", () => {
    if (failed || switching) return;
    if (qualitySelect.value !== "source") {
      setStatus("The lower-quality stream failed, so the archived copy is playing instead.");
      qualitySelect.value = "source";
      playSource(currentTime(), !video.paused);
      return;
    }
    failed = true;
    onError();
  });

  const togglePlayback = () => {
    if (video.paused) video.play().catch(() => {});
    else video.pause();
  };
  playButton.addEventListener("click", togglePlayback);
  video.addEventListener("click", togglePlayback);
  let lastVolume = savedVolume() || 1;
  video.volume = savedVolume();
  video.muted = localStorage.getItem("sk4-vod-muted") === "1";
  const syncVolume = () => {
    const silent = video.muted || video.volume === 0;
    volumeSlider.value = String(silent ? 0 : video.volume);
    volumeButton.textContent = silent ? "Unmute" : "Mute";
    volumeButton.setAttribute("aria-label", silent ? "Unmute" : "Mute");
  };
  const storeVolume = () => {
    localStorage.setItem("sk4-vod-volume", String(video.volume));
    localStorage.setItem("sk4-vod-muted", video.muted ? "1" : "0");
  };
  volumeButton.addEventListener("click", () => {
    if (video.muted || video.volume === 0) {
      video.muted = false;
      video.volume = lastVolume || 1;
    } else {
      lastVolume = video.volume || lastVolume;
      video.muted = true;
    }
    storeVolume();
    syncVolume();
  });
  volumeSlider.addEventListener("input", () => {
    const next = Number(volumeSlider.value);
    video.volume = next;
    video.muted = next === 0;
    if (next > 0) lastVolume = next;
    storeVolume();
    syncVolume();
  });
  syncVolume();
  speedSelect.addEventListener("change", () => {
    const speed = Number(speedSelect.value) || 1;
    video.playbackRate = speed;
    localStorage.setItem("sk4-vod-speed", String(speed));
  });
  qualitySelect.addEventListener("change", () => {
    switchQuality(qualitySelect.value, currentTime(), !video.paused);
  });
  const syncFullscreenButton = () => {
    const maximized = document.fullscreenElement === shell;
    fullscreenButton.textContent = maximized ? "Minimize" : "Maximize";
    fullscreenButton.setAttribute("aria-label", maximized ? "Minimize" : "Maximize");
  };
  theaterButton.addEventListener("click", () => {
    setTheater(!theaterActive());
  });
  fullscreenButton.addEventListener("click", () => {
    if (document.fullscreenElement) document.exitFullscreen();
    else shell.requestFullscreen?.();
  });
  const theaterObserver = new ResizeObserver(() => syncTheaterChatHeight());
  theaterObserver.observe(shell);
  syncTheaterChatHeight();

  const CONTROLS_HIDE_MS = 2500;
  let hideControlsTimer = 0;
  let pointerHeld = false;
  const maximized = () => document.fullscreenElement === shell;
  const immersive = () => maximized() || theaterActive();
  const controlsBusy = () => {
    if (pointerHeld || timeline === document.activeElement) return true;
    const active = document.activeElement;
    return Boolean(active && controls.contains(active) && active.matches("select, input"));
  };
  const showControls = () => shell.classList.remove("controls-hidden");
  const scheduleHideControls = () => {
    clearTimeout(hideControlsTimer);
    if (!immersive() || video.paused || controlsBusy()) {
      showControls();
      return;
    }
    hideControlsTimer = setTimeout(() => {
      if (!immersive() || video.paused || controlsBusy()) return;
      shell.classList.add("controls-hidden");
    }, CONTROLS_HIDE_MS);
  };
  const revealControls = () => {
    showControls();
    scheduleHideControls();
  };
  shell.addEventListener("pointermove", revealControls);
  shell.addEventListener("pointerdown", () => {
    pointerHeld = true;
    revealControls();
  });
  window.addEventListener("pointerup", () => {
    if (!pointerHeld) return;
    pointerHeld = false;
    scheduleHideControls();
  });
  shell.addEventListener("keydown", revealControls);
  controls.addEventListener("focusin", revealControls);
  controls.addEventListener("focusout", scheduleHideControls);
  video.addEventListener("play", scheduleHideControls);
  video.addEventListener("pause", () => {
    clearTimeout(hideControlsTimer);
    showControls();
  });
  document.addEventListener("fullscreenchange", () => {
    syncFullscreenButton();
    syncTheaterChatHeight();
    if (!immersive()) {
      clearTimeout(hideControlsTimer);
      showControls();
      return;
    }
    revealControls();
  });
  document.addEventListener("sk4-theaterchange", () => {
    if (!immersive()) {
      clearTimeout(hideControlsTimer);
      showControls();
      return;
    }
    revealControls();
  });

  const seekFromPointer = (event) => {
    const rect = timeline.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
    seekTo(ratio * duration());
  };
  timeline.addEventListener("click", seekFromPointer);
  timeline.addEventListener("mousemove", showHover);
  timeline.addEventListener("mouseleave", hideHover);
  timeline.addEventListener("keydown", (event) => {
    if (event.key === "ArrowRight") seekTo(currentTime() + SEEK_STEP);
    if (event.key === "ArrowLeft") seekTo(currentTime() - SEEK_STEP);
  });
  shell.addEventListener("keydown", (event) => {
    if (event.target.closest("select, button, input, .player-timeline")) return;
    if (event.key === " " || event.key === "k") {
      event.preventDefault();
      playButton.click();
    }
  });
  document.addEventListener("keydown", (event) => {
    if (!maximized()) return;
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
    if (isTypingTarget(event.target) || event.target === timeline) return;
    event.preventDefault();
    seekTo(currentTime() + (event.key === "ArrowRight" ? SEEK_STEP : -SEEK_STEP));
    revealControls();
  });
  shell.tabIndex = 0;

  renderTimeline();
  video.addEventListener("loadedmetadata", renderTimeline);
  api(`/api/vods/${encodeURIComponent(vod.id)}/storyboard`).then((data) => {
    const spec = [...(data.specs || [])].sort((a, b) => b.width - a.width)[0];
    if (!spec || !data.base) return;
    storyboard = { ...spec, base: data.base };
    for (const image of spec.images) {
      const preload = new Image();
      preload.src = `${data.base}${image}`;
    }
  }).catch(() => {});
  playback = { time: currentTime, seek: (seconds) => seekTo(seconds) };
  const initialQuality = qualitySelect.value;
  if (initialQuality !== "source") switchQuality(initialQuality, startAt, false);
  else playSource(startAt, false);
  video.playbackRate = Number(speedSelect.value) || 1;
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

  document.title = `${vod.title} · THE SENNY FILES`;
  document.getElementById("title").textContent = vod.title;
  showDownscaleNotice(vod);

  const startAt = Number.parseFloat(params.get("t")) || 0;
  if (vod.video_key) {
    useNativePlayer(vod, startAt, () => {
      setSourceNote("The archived copy couldn't be loaded, so this is playing from Twitch.");
      const shell = playerWrap.parentElement;
      if (shell?.classList.contains("player-shell")) shell.replaceWith(playerWrap);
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
    ...(vod.chapters || []).map((ch) =>
      el("button", { class: "chapter", "data-start": String(ch.start_seconds), onclick: () => seek(ch.start_seconds) }, `${formatDuration(ch.start_seconds)} · ${ch.game}`),
    ),
  );

  const downloadRow = document.getElementById("download");
  if (vod.video_key) {
    downloadRow.hidden = false;
    downloadRow.replaceChildren(el("a", {
      class: "vod-download",
      href: `${mediaUrl(vod.video_key)}?download=1`,
      download: `sennyk4-${vod.id}.mp4`,
    }, "Download"));
  } else {
    downloadRow.hidden = true;
    downloadRow.replaceChildren();
  }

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
