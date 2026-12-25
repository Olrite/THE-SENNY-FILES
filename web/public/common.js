export const CHANNEL = "sennyk4";

const THEME_KEY = "sk4-theme";
const THEME_VERSION_KEY = "sk4-theme-v";
const THEME_VERSION = "2";

export function currentTheme() {
  return document.documentElement.dataset.theme === "light" ? "light" : "dark";
}

export function preferredTheme() {
  try {
    if (localStorage.getItem(THEME_VERSION_KEY) !== THEME_VERSION) {
      localStorage.setItem(THEME_KEY, "dark");
      localStorage.setItem(THEME_VERSION_KEY, THEME_VERSION);
    }
    return localStorage.getItem(THEME_KEY) === "light" ? "light" : "dark";
  } catch {
    return "dark";
  }
}

export function themeColors() {
  const styles = getComputedStyle(document.documentElement);
  return {
    text: styles.getPropertyValue("--text").trim(),
    muted: styles.getPropertyValue("--muted").trim(),
    line: styles.getPropertyValue("--line").trim(),
    accent: styles.getPropertyValue("--accent").trim(),
    bg: styles.getPropertyValue("--bg").trim(),
  };
}

export function initTheme() {
  const button = document.querySelector(".theme-toggle");
  const apply = (theme) => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem(THEME_KEY, theme);
    if (button) button.textContent = theme === "dark" ? "Light" : "Dark";
  };
  apply(preferredTheme());
  button?.addEventListener("click", () => {
    apply(currentTheme() === "dark" ? "light" : "dark");
    location.reload();
  });
}

export function formatDuration(totalSeconds) {
  const s = Math.max(0, Math.floor(totalSeconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}` : `${m}:${String(sec).padStart(2, "0")}`;
}

export function formatHours(seconds) {
  return `${(seconds / 3600).toLocaleString(undefined, { maximumFractionDigits: 1 })}h`;
}

export function formatDate(iso, opts = { month: "short", day: "numeric", year: "numeric" }) {
  return new Date(iso).toLocaleDateString(undefined, opts);
}

export function formatNumber(n) {
  return Number(n || 0).toLocaleString();
}

export function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === "class") node.className = v;
    else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v === true ? "" : v);
  }
  for (const child of children.flat()) {
    if (child == null || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

export function mediaUrl(key) {
  return key ? `/media/${key}` : null;
}

// Emote refs are a Twitch emote id, "7tv:<id>", or "bttv:<id>"
export function emoteUrl(ref) {
  const [provider, id] = ref.includes(":") ? ref.split(":", 2) : ["twitch", ref];
  if (provider === "7tv") return `https://cdn.7tv.app/emote/${encodeURIComponent(id)}/2x.webp`;
  if (provider === "bttv") return `https://cdn.betterttv.net/emote/${encodeURIComponent(id)}/2x`;
  const tone = document.documentElement.dataset.theme === "light" ? "light" : "dark";
  return `https://static-cdn.jtvnw.net/emoticons/v2/${encodeURIComponent(id)}/default/${tone}/2.0`;
}

export async function api(path) {
  const res = await fetch(path);
  if (!res.ok) throw new Error(`${path} returned ${res.status}`);
  return res.json();
}

export async function initLivePill() {
  initTheme();
  const pill = document.querySelector(".live-pill");
  if (!pill) return;
  pill.href = `https://twitch.tv/${CHANNEL}`;
  const refresh = async () => {
    try {
      const res = await fetch("/api/live", { cache: "no-store" });
      if (!res.ok) throw new Error(`/api/live returned ${res.status}`);
      const { live, stream } = await res.json();
      pill.classList.toggle("show", !!live);
      pill.textContent = "LIVE";
      pill.title = live ? stream?.title || "" : "";
    } catch {
      // live status is optional
    }
  };
  await refresh();
  // Twitch is only polled every 2 minutes, so a faster recheck cannot learn anything new.
  setInterval(() => {
    if (document.visibilityState === "visible") refresh();
  }, 120000);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") refresh();
  });
}
