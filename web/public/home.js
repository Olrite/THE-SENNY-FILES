import { api, el, formatDate, formatDuration, formatNumber, initLivePill, mediaUrl } from "./common.js";

const grid = document.getElementById("grid");
const search = document.getElementById("search");
const pagination = document.getElementById("pagination");
const prev = document.getElementById("prev");
const next = document.getElementById("next");

const params = new URLSearchParams(location.search);
let page = Number.parseInt(params.get("page") || "1", 10) || 1;
let query = params.get("q") || "";
search.value = query;

function vodCard(vod) {
  const thumb = mediaUrl(vod.thumbnail_key) || vod.thumbnail_url;
  return el(
    "a",
    { class: "vod-card", href: `/vod?id=${encodeURIComponent(vod.id)}` },
    el(
      "div",
      { class: "thumb" },
      thumb ? el("img", { src: thumb, alt: "", loading: "lazy", onerror: (e) => e.target.remove() }) : null,
      !vod.archived && el("span", { class: "badge twitch", title: "Not archived yet; plays from Twitch" }, "On Twitch"),
      vod.downscale_notice && el("span", { class: "badge downscale" }, "Downgrading resolution soon"),
      el("span", { class: "badge duration" }, formatDuration(vod.duration_seconds)),
      el("span", { class: "badge date" }, formatDate(vod.created_at)),
    ),
    el("div", { class: "vod-title", title: vod.title }, vod.title),
    el(
      "div",
      { class: "vod-meta" },
      vod.game ? el("span", {}, vod.game) : null,
      vod.message_count != null ? el("span", {}, `${formatNumber(vod.message_count)} chat messages`) : null,
      vod.height ? el("span", {}, `${vod.height}p`) : null,
    ),
  );
}

async function load() {
  const qs = new URLSearchParams();
  if (page > 1) qs.set("page", page);
  if (query) qs.set("q", query);
  history.replaceState(null, "", qs.toString() ? `?${qs}` : location.pathname);

  try {
    const data = await api(`/api/vods?${qs}`);
    const pages = Math.max(1, Math.ceil(data.total / data.page_size));
    document.getElementById("vod-count").textContent = `${formatNumber(data.total)} ${data.total === 1 ? "broadcast" : "broadcasts"}`;
    grid.replaceChildren(...data.vods.map(vodCard));
    if (!data.vods.length) {
      grid.replaceChildren(el("div", { class: "empty" }, query ? "No VODs match that search." : "No VODs archived yet."));
    }
    pagination.hidden = pages <= 1;
    prev.disabled = page <= 1;
    next.disabled = page >= pages;
    document.getElementById("page-label").textContent = `Page ${page} of ${pages}`;
  } catch (err) {
    console.error(err);
    grid.replaceChildren(el("div", { class: "empty" }, "Couldn't load VODs. Try again in a moment."));
  }
}

let debounce;
search.addEventListener("input", () => {
  clearTimeout(debounce);
  debounce = setTimeout(() => {
    query = search.value.trim();
    page = 1;
    load();
  }, 250);
});
prev.addEventListener("click", () => { page--; load(); scrollTo({ top: 0, behavior: "smooth" }); });
next.addEventListener("click", () => { page++; load(); scrollTo({ top: 0, behavior: "smooth" }); });

load();
initLivePill();
