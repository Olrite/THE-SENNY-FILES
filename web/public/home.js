import { api, el, formatDate, formatDuration, formatNumber, initLivePill, mediaUrl } from "./common.js";

const grid = document.getElementById("grid");
const filterToggle = document.getElementById("filter-toggle");
const filterPanel = document.getElementById("filter-panel");
const titleInput = document.getElementById("filter-title");
const categoryInput = document.getElementById("filter-category");
const categorySuggestions = document.getElementById("category-suggestions");
const dateInput = document.getElementById("filter-date");
const statusSelect = document.getElementById("filter-status");
const sortSelect = document.getElementById("filter-sort");
const filterClear = document.getElementById("filter-clear");
const pagination = document.getElementById("pagination");
const prev = document.getElementById("prev");
const next = document.getElementById("next");

const params = new URLSearchParams(location.search);
const dateRe = /^\d{4}-\d{2}-\d{2}$/;
const statuses = new Set(["archived", "twitch"]);
const sorts = new Set(["new", "old", "archived", "twitch"]);
let page = Number.parseInt(params.get("page") || "1", 10) || 1;
let title = params.get("title") || params.get("q") || "";
let category = params.get("category") || "";
let day = dateRe.test(params.get("date") || "") ? params.get("date") : "";
let status = statuses.has(params.get("status")) ? params.get("status") : "";
let sort = sorts.has(params.get("sort")) ? params.get("sort") : "new";
let pages = 1;
let categories = [];
let suggestionIndex = -1;

titleInput.value = title;
categoryInput.value = category;
dateInput.value = day;
statusSelect.value = status;
sortSelect.value = sort;

function filtersActive() {
  return !!(title || category || day || status || sort !== "new");
}

function syncFilterButton() {
  const active = filtersActive();
  filterToggle.classList.toggle("active", active);
  filterToggle.textContent = active ? "Filters on" : "Filter";
  filterToggle.setAttribute("aria-label", active ? "Filters on" : "Filter");
}

function vodCategories(vod) {
  if (Array.isArray(vod.categories) && vod.categories.length) {
    return vod.categories.map((category) => (
      typeof category === "string" ? { game: category, seconds: 0 } : category
    )).filter((category) => category?.game);
  }
  return vod.game ? [{ game: vod.game, seconds: vod.duration_seconds || 0 }] : [];
}

function categoryShare(category, total) {
  if (!total) return "0%";
  return `${Math.round((category.seconds / total) * 100)}%`;
}

function categoryBreakdown(categories) {
  const total = categories.reduce((sum, category) => sum + (category.seconds || 0), 0);
  return el(
    "span",
    {
      class: "vod-more",
      tabindex: "0",
      "aria-label": "All categories",
    },
    el("span", { class: "vod-more-icon", "aria-hidden": "true" }, "i"),
    el(
      "span",
      { class: "vod-breakdown", role: "tooltip" },
      ...categories.map((category) => el(
        "span",
        { class: "vod-breakdown-row" },
        el("span", {}, category.game),
        el("span", {}, `${categoryShare(category, total)} · ${formatDuration(category.seconds)}`),
      )),
    ),
  );
}

function vodCard(vod) {
  const thumb = mediaUrl(vod.thumbnail_key) || vod.thumbnail_url;
  const categories = vodCategories(vod);
  const shown = categories.slice(0, 3).map((category) => category.game);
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
      shown.length ? el("span", { class: "vod-categories", title: shown.join(" · ") }, shown.join(" · ")) : null,
      categories.length ? categoryBreakdown(categories) : null,
    ),
  );
}

function setFilterOpen(open) {
  filterPanel.hidden = !open;
  filterToggle.setAttribute("aria-expanded", open ? "true" : "false");
}

async function loadCategories() {
  try {
    const data = await api("/api/categories");
    categories = data.categories || [];
  } catch (err) {
    console.error(err);
  }
}

function matchingCategories(query) {
  const needle = query.trim().toLowerCase();
  const matches = needle
    ? categories.filter((name) => name.toLowerCase().includes(needle))
    : categories;
  return matches.slice(0, 8);
}

function hideSuggestions() {
  categorySuggestions.hidden = true;
  categoryInput.setAttribute("aria-expanded", "false");
  suggestionIndex = -1;
}

function renderSuggestions() {
  const matches = matchingCategories(categoryInput.value);
  if (!matches.length) {
    hideSuggestions();
    return;
  }
  if (suggestionIndex >= matches.length) suggestionIndex = matches.length - 1;
  categorySuggestions.replaceChildren(...matches.map((name, index) => el("button", {
    type: "button",
    class: `category-suggestion${index === suggestionIndex ? " active" : ""}`,
    role: "option",
    onclick: () => {
      categoryInput.value = name;
      hideSuggestions();
      categoryInput.focus();
    },
  }, name)));
  categorySuggestions.hidden = false;
  categoryInput.setAttribute("aria-expanded", "true");
}

async function load() {
  const qs = new URLSearchParams();
  if (page > 1) qs.set("page", page);
  if (title) qs.set("title", title);
  if (category) qs.set("category", category);
  if (day) qs.set("date", day);
  if (status) qs.set("status", status);
  if (sort !== "new") qs.set("sort", sort);
  history.replaceState(null, "", qs.toString() ? `?${qs}` : location.pathname);
  syncFilterButton();
  if (day) qs.set("tz", String(new Date().getTimezoneOffset()));

  try {
    const data = await api(`/api/vods?${qs}`);
    pages = Math.max(1, Math.ceil(data.total / data.page_size));
    if (page > pages) {
      page = pages;
      load();
      return;
    }
    document.getElementById("vod-count").textContent = `${formatNumber(data.total)} ${data.total === 1 ? "broadcast" : "broadcasts"}`;
    grid.replaceChildren(...data.vods.map(vodCard));
    if (!data.vods.length) {
      grid.replaceChildren(el("div", { class: "empty" }, filtersActive() ? "No VODs match those filters." : "No VODs archived yet."));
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

function applyFilters(close = true) {
  title = titleInput.value.trim();
  category = categoryInput.value.trim();
  day = dateRe.test(dateInput.value) ? dateInput.value : "";
  status = statuses.has(statusSelect.value) ? statusSelect.value : "";
  sort = sorts.has(sortSelect.value) ? sortSelect.value : "new";
  page = 1;
  if (close) setFilterOpen(false);
  load();
}

function eventInsideFilters(event) {
  return event.composedPath().some((node) => node instanceof Element && node.closest(".toolbar-filters"));
}

filterToggle.addEventListener("click", () => {
  if (filterPanel.hidden) setFilterOpen(true);
});
filterPanel.addEventListener("submit", (event) => {
  event.preventDefault();
  applyFilters();
});
filterPanel.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && event.target.matches("input")) event.preventDefault();
});
filterClear.addEventListener("click", () => {
  titleInput.value = "";
  categoryInput.value = "";
  hideSuggestions();
  dateInput.value = "";
  statusSelect.value = "";
  sortSelect.value = "new";
  applyFilters(false);
});
document.addEventListener("click", (event) => {
  if (!filterPanel.hidden && !eventInsideFilters(event)) setFilterOpen(false);
});
categoryInput.addEventListener("focus", renderSuggestions);
categoryInput.addEventListener("input", () => {
  suggestionIndex = -1;
  renderSuggestions();
});
categoryInput.addEventListener("keydown", (event) => {
  const matches = matchingCategories(categoryInput.value);
  if (event.key === "ArrowDown" && matches.length) {
    event.preventDefault();
    suggestionIndex = (suggestionIndex + 1) % matches.length;
    renderSuggestions();
  } else if (event.key === "ArrowUp" && matches.length) {
    event.preventDefault();
    suggestionIndex = suggestionIndex <= 0 ? matches.length - 1 : suggestionIndex - 1;
    renderSuggestions();
  } else if (event.key === "Enter" && suggestionIndex >= 0 && matches[suggestionIndex]) {
    event.preventDefault();
    categoryInput.value = matches[suggestionIndex];
    hideSuggestions();
  } else if (event.key === "Escape" && !categorySuggestions.hidden) {
    event.preventDefault();
    event.stopPropagation();
    hideSuggestions();
  }
});
categoryInput.addEventListener("blur", () => {
  setTimeout(hideSuggestions, 120);
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") setFilterOpen(false);
});
prev.addEventListener("click", () => { page--; load(); scrollTo({ top: 0, behavior: "smooth" }); });
next.addEventListener("click", () => { page++; load(); scrollTo({ top: 0, behavior: "smooth" }); });

syncFilterButton();
loadCategories();
load();
initLivePill();
