export const CHANNEL = "sennyk4";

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
  return `https://static-cdn.jtvnw.net/emoticons/v2/${encodeURIComponent(id)}/default/dark/2.0`;
}

export async function api(path) {
  const res = await fetch(path);
  if (!res.ok) throw new Error(`${path} returned ${res.status}`);
  return res.json();
}

export async function initLivePill() {
  const pill = document.querySelector(".live-pill");
  if (!pill) return;
  pill.href = `https://twitch.tv/${CHANNEL}`;
  try {
    const { live, stream } = await api("/api/live");
    if (live) {
      pill.classList.add("show");
      pill.textContent = `LIVE · ${formatNumber(stream.viewer_count)} viewers`;
      pill.title = stream.title || "";
    }
  } catch {
    // live status is optional
  }
}
