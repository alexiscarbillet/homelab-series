const $ = (id) => document.getElementById(id);
const VIEWS = ["list", "discover", "foryou"];
const LISTS = [["all", "All"], ["airing", "On air this week"], ["new", "New"], ["classics", "Classics"]];
const PROGRESS = [["any", "All"], ["new", "New episodes"], ["watching", "Watching"], ["finished", "Finished"], ["stopped", "Stopped"]];
const STATUSES = [["watching", "Watching"], ["finished", "Finished"], ["stopped", "Stopped"]];
const PRODUCTION = { "Returning Series": "still running", Ended: "ended", Canceled: "cancelled" };
const TONES = { positive: "sounds positive", negative: "sounds negative", neutral: null };

let me = null; // me.person: "user1" or "user2"; null can only look
let people = [];
let sources = new Map();
let view = "list";
let page = 1;
let online = false; // showing results from TMDB's own search
let loading = 0; // number of the latest request: answers to older ones are ignored
let current = null; // series open in the dialog
let stars = null;
let changed = false;
let showingHidden = false; // in the suggestions: the series I am not interested in
const state = { list: "all", audience: "everyone", progress: "any" };

async function request(path, { method = "GET", body } = {}) {
  const response = await fetch(path, {
    method,
    credentials: "same-origin",
    headers: {
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      ...(method === "GET" ? {} : { "X-Series-Action": "1" })
    },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const isJson = response.headers.get("content-type")?.includes("application/json");
  const data = isJson ? await response.json() : null;
  if (!response.ok) throw new Error(data?.error ?? `Request failed (${response.status}).`);
  return data;
}

function make(tag, className = "", text = "") {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text) element.textContent = text;
  return element;
}

function showMessage(element, text) {
  element.textContent = text;
  element.hidden = !text;
}

const nameOf = (person) => people.find(({ id }) => id === person).name;
const year = (show) => show.firstDate?.slice(0, 4) ?? "";
const starText = (rating) => "★".repeat(rating) + "☆".repeat(5 - rating);
const joinNames = (names) => new Intl.ListFormat("en", { type: "conjunction" }).format(names);
const dateText = (value) => new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeZone: "UTC" }).format(new Date(`${value}T12:00:00Z`));
const place = ({ season, episode }) => `S${season} E${episode}`;
const episodes = (count) => `${count} ${count === 1 ? "episode" : "episodes"}`;
const partner = () => people.find(({ id }) => id !== me.person);
const followOf = (show, person) => show.follows.find((follow) => follow.person === person);

function poster(show) {
  if (show.poster) {
    const image = make("img");
    image.src = `/posters/${show.poster}`;
    image.alt = "";
    image.loading = "lazy";
    image.addEventListener("error", () => image.replaceWith(make("span", "no-poster", show.title)), { once: true });
    return image;
  }
  return make("span", "no-poster", show.title);
}

function chips(container, options, selected, choose) {
  container.replaceChildren(...options.map(([value, label]) => {
    const button = make("button", "chip", label);
    button.type = "button";
    button.setAttribute("aria-pressed", String(value === selected));
    button.addEventListener("click", () => {
      for (const other of container.children) other.setAttribute("aria-pressed", String(other === button));
      choose(value);
    });
    return button;
  }));
}

function options(select, entries) {
  const value = select.value;
  select.replaceChildren(...entries.map(([key, label]) => new Option(label, key)));
  if (entries.some(([key]) => key === value)) select.value = value;
}

// "watching, S2 E5": what a person did with the series.
function progressText(follow) {
  if (follow.status === "finished") return "finished";
  if (follow.season === null) return follow.status;
  if (follow.season === 1 && follow.episode === 0) return follow.status === "watching" ? "not started" : "stopped";
  return `${follow.status}, ${follow.episode === 0 ? `before season ${follow.season}` : place(follow)}`;
}

// Nothing for somebody who stopped: they do not wait for episodes.
const newEpisodes = (follow) => (follow.status !== "stopped" && follow.unseen > 0 ? follow.unseen : 0);

function followMark(follow) {
  const line = make("span", "", `${nameOf(follow.person)}: ${progressText(follow)}`);
  if (follow.rating) line.append(` · ${follow.rating}★`);
  if (newEpisodes(follow)) line.append(" ", make("span", "new-episodes", `${follow.unseen} to watch`));
  return line;
}

function reasonText(show) {
  return show.reasons.map(({ person, liked, shared }) => `${nameOf(person)} liked ${liked}: ${shared.join(", ")}`);
}

function card(show) {
  const item = make("li");
  item.dataset.id = show.id;
  const button = make("button", "card");
  button.type = "button";
  const frame = make("span", "poster");
  frame.append(poster(show));
  button.append(frame, make("span", "card-title", show.title));
  const facts = [year(show), show.voteCount >= 10 ? `TMDB ${show.voteAverage.toFixed(1)}` : ""].filter(Boolean);
  button.append(make("span", "muted", facts.join(" · ")));
  if (show.sources.length) {
    button.append(make("span", "card-sources", show.sources.map((id) => sources.get(id)).join(" · ")));
  }
  if (show.follows.length) {
    const marks = make("span", "marks");
    marks.append(...show.follows.map(followMark));
    button.append(marks);
  }
  if (view === "list" && show.nextDate) {
    button.append(make("span", "muted", `S${show.nextSeason} E${show.nextEpisode} on ${dateText(show.nextDate)}`));
  }
  for (const reason of show.reasons ? reasonText(show) : []) button.append(make("span", "reason", reason));
  button.addEventListener("click", () => openShow(show));
  item.append(button);

  const mine = followOf(show, me.person);
  if (view === "list" && mine && newEpisodes(mine)) {
    const next = make("button", "button next-button", `Mark ${place(mine.next)} watched`);
    next.type = "button";
    next.setAttribute("aria-label", `Mark ${place(mine.next)} of ${show.title} watched`);
    next.addEventListener("click", async () => {
      next.disabled = true;
      showMessage($("page-error"), "");
      try {
        const data = await request(`/api/series/${show.id}/next`, { method: "POST" });
        const fresh = card(data.show);
        item.replaceWith(fresh);
        (fresh.querySelector(".next-button") ?? fresh.querySelector(".card")).focus();
      } catch (error) {
        next.disabled = false;
        showMessage($("page-error"), error.message);
      }
    });
    item.append(next);
  }
  return item;
}

// "Not interested", under a suggestion. The place stays, with a way back.
function dismissible(show) {
  const item = card(show);
  const button = make("button", "dismiss", "Not interested");
  button.type = "button";
  button.setAttribute("aria-label", `Not interested in ${show.title}`);
  button.addEventListener("click", async () => {
    if (!await dismiss(show.id, true)) return;
    const gone = make("li", "dismissed");
    const undo = make("button", "button", "Undo");
    undo.type = "button";
    undo.addEventListener("click", async () => {
      if (await dismiss(show.id, false)) gone.replaceWith(dismissible(show));
    });
    gone.append(make("p", "", `${show.title} will not be suggested to you again.`), undo);
    item.replaceWith(gone);
    undo.focus();
  });
  item.append(button);
  return item;
}

async function dismiss(id, hide) {
  showMessage($("page-error"), "");
  try {
    const { dismissed } = await request(`/api/series/${id}/dismissal`, { method: hide ? "PUT" : "DELETE" });
    drawHidden(dismissed);
    return true;
  } catch (error) {
    showMessage($("page-error"), error.message);
    return false;
  }
}

function drawHidden(count) {
  $("hidden-series").hidden = view !== "foryou" || (count === 0 && !showingHidden);
  $("show-hidden").textContent = showingHidden ? "Back to the suggestions"
    : `${count} series you are not interested in`;
}

async function showHidden() {
  const id = ++loading;
  try {
    const { series } = await request("/api/dismissals");
    if (id !== loading) return;
    showingHidden = true;
    drawHidden(series.length);
    $("result-count").textContent = "Not suggested to you.";
    $("grid").replaceChildren(...series.map((show) => {
      const item = card(show);
      const button = make("button", "dismiss", "Suggest it again");
      button.type = "button";
      button.setAttribute("aria-label", `Suggest ${show.title} again`);
      button.addEventListener("click", async () => {
        if (await dismiss(show.id, false)) item.remove();
      });
      item.append(button);
      return item;
    }));
  } catch (error) {
    if (id === loading) showMessage($("page-error"), error.message);
  }
}

function query() {
  const params = new URLSearchParams();
  if ($("genre").value) params.set("genre", $("genre").value);
  if ($("source").value) params.set("source", $("source").value);
  if (view === "foryou") {
    params.set("for", state.audience);
    return `/api/recommendations?${params}`;
  }
  if ($("search").value.trim()) params.set("q", $("search").value.trim());
  if (view === "list") {
    params.set("followed", $("whose").value);
    params.set("progress", state.progress);
    params.set("sort", "followed");
  } else {
    params.set("list", state.list);
    params.set("followed", $("followed").value);
    params.set("sort", $("sort").value);
  }
  params.set("page", page);
  return `/api/series?${params}`;
}

function emptyText() {
  if (view === "foryou") return "No suggestion with these filters.";
  if (view === "discover") return "No series with these filters.";
  if (state.progress === "new") return "No new episodes: everything is watched.";
  const filtered = state.progress !== "any" || $("genre").value || $("source").value || $("search").value.trim();
  return filtered ? "No series on this list with these filters." : "Nothing here yet. Find a series in Discover and say where you are.";
}

async function load({ append = false } = {}) {
  const id = ++loading;
  online = false;
  showingHidden = false;
  if (!append) page = 1;
  $("more").disabled = true;
  showMessage($("page-error"), "");
  try {
    const data = await request(query());
    if (id !== loading) return;
    // Only in my own suggestions or ours: what the other person is offered is theirs to refuse.
    const mine = view === "foryou" && me.person && [me.person, "everyone"].includes(state.audience);
    const cards = data.series.map(mine ? dismissible : card);
    drawHidden(data.dismissed ?? 0);
    if (append) $("grid").append(...cards);
    else $("grid").replaceChildren(...cards);
    $("more").hidden = view === "foryou" || data.page >= data.pages;
    if (data.series.length === 0 && !append) $("result-count").textContent = emptyText();
    else if (view === "foryou") {
      $("result-count").textContent = data.basedOn
        ? `Based on ${data.basedOn} series on your ${state.audience === "everyone" ? "lists" : "list"}. Rate more of them to sharpen the suggestions.`
        : "Best rated series for now: the suggestions start with the first series on your list.";
    } else $("result-count").textContent = `${data.total.toLocaleString()} series`;
    const text = $("search").value.trim();
    $("search-online").hidden = view === "foryou" || !text;
    $("search-online").textContent = `Not there? Search all of TMDB for “${text}”`;
  } catch (error) {
    if (id === loading) showMessage($("page-error"), error.message);
  } finally {
    if (id === loading) $("more").disabled = false;
  }
}

async function searchOnline() {
  const text = $("search").value.trim();
  if (!text) return;
  const id = ++loading;
  $("search-online").disabled = true;
  showMessage($("page-error"), "");
  try {
    const { series } = await request("/api/search", { method: "POST", body: { query: text } });
    if (id !== loading) return;
    online = true;
    $("grid").replaceChildren(...series.map(card));
    $("result-count").textContent = series.length ? `From TMDB, without your filters: “${text}”` : `TMDB has no series called “${text}”.`;
    $("more").hidden = true;
    $("search-online").hidden = true;
  } catch (error) {
    if (id === loading) showMessage($("page-error"), error.message);
  } finally {
    $("search-online").disabled = false;
  }
}

function showView() {
  const wanted = location.hash.slice(1);
  view = VIEWS.includes(wanted) ? wanted : "list";
  for (const link of document.querySelectorAll("[data-view]")) {
    if (link.dataset.view === view) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
  $("page-title").textContent = { list: "My series", discover: "Discover series", foryou: "Series suggestions" }[view];
  $("progress-chips").hidden = view !== "list";
  $("whose-label").hidden = view !== "list";
  $("list-chips").hidden = view !== "discover";
  $("followed-label").hidden = view !== "discover";
  $("sort-label").hidden = view !== "discover";
  $("audience-chips").hidden = view !== "foryou";
  load();
}

// The dialog of one series

function drawStars() {
  $("stars").replaceChildren(...[1, 2, 3, 4, 5].map((value) => {
    const button = make("button", "star", stars !== null && value <= stars ? "★" : "☆");
    button.type = "button";
    button.setAttribute("aria-label", `${value} ${value === 1 ? "star" : "stars"}`);
    button.setAttribute("aria-pressed", String(value === stars));
    button.addEventListener("click", () => {
      stars = stars === value ? null : value;
      drawStars();
      $("stars").children[value - 1].focus();
    });
    return button;
  }));
}

const aired = (season) => current.seasons?.find((item) => item.season === season)?.episodes ?? 0;

function drawEpisodes(season, selected) {
  $("episode").replaceChildren(new Option("None yet", 0),
    ...Array.from({ length: aired(season) }, (_, index) => new Option(String(index + 1), index + 1)));
  $("episode").value = String(selected);
}

function drawTogether(mine, theirs) {
  const { name } = partner();
  const both = mine?.together && theirs?.together;
  $("together").hidden = !mine || mine.status === "stopped" || theirs?.status === "stopped";
  if ($("together").hidden) return;
  let text = "";
  let action = `I watch it with ${name}`;
  if (both) [text, action] = [`You watch it with ${name}: one of you moves the progress of both.`, "Go on separately"];
  else if (theirs?.together) [text, action] = [`${name} wants to watch it with you, from where they are: ${progressText(theirs)}.`, "Watch together"];
  else if (mine.together) [text, action] = [`Waiting for ${name} to accept.`, "Cancel"];
  $("together-text").textContent = text;
  $("together-button").textContent = action;
  $("together-button").onclick = () => change("together", { method: "PUT", body: { together: !mine.together } });
}

function drawMine() {
  const mine = me.person && followOf(current, me.person);
  $("mine").hidden = !me.person;
  $("review").hidden = !mine;
  const theirs = current.follows.filter(({ person }) => person !== me.person);
  $("other").replaceChildren(...theirs.map((follow) => {
    const box = make("div", "review");
    const tone = follow.tone && TONES[follow.tone];
    const line = make("p", "", `${nameOf(follow.person)}: ${progressText(follow)} `);
    if (follow.rating) {
      const rating = make("span", "stars-text", starText(follow.rating));
      rating.setAttribute("role", "img");
      rating.setAttribute("aria-label", `${follow.rating} of 5 stars`);
      line.append(rating, " ");
    }
    if (tone) line.append(make("span", "muted", tone));
    box.append(line);
    if (follow.comment) box.append(make("p", "comment", follow.comment));
    return box;
  }));
  if (!me.person) return;

  $("status-chips").replaceChildren(...STATUSES.map(([status, label]) => {
    const button = make("button", "chip", label);
    button.type = "button";
    button.setAttribute("aria-pressed", String(mine?.status === status));
    button.addEventListener("click", () => {
      if (mine?.status !== status) change("follow", { method: "PUT", body: { status } });
    });
    return button;
  }));
  if (mine) {
    const button = make("button", "link-button", "Take it off my list");
    button.type = "button";
    button.addEventListener("click", () => {
      if ((mine.rating || mine.comment || mine.season > 1 || mine.episode > 0) &&
          !confirm("Take this series off your list? Your progress, rating and comment are deleted.")) return;
      change("follow", { method: "DELETE" }, fillReview);
    });
    $("status-chips").append(button);
  }

  const seasons = current.seasons ?? [];
  const placed = Boolean(mine && mine.season !== null && seasons.length && mine.status !== "finished");
  $("progress").hidden = !placed && !mine?.next;
  $("next").hidden = !mine?.next || mine.status === "stopped";
  if (mine?.next) $("next").textContent = `Mark ${place(mine.next)} watched`;
  document.querySelector(".place").hidden = !placed;
  if (placed) {
    options($("season"), seasons.map(({ season }) => [String(season), String(season)]));
    $("season").value = String(mine.season);
    drawEpisodes(mine.season, mine.episode);
  }
  $("place-text").textContent = !mine ? "Not on your list."
    : mine.season === null ? "TMDB has no episodes for this series yet."
      : newEpisodes(mine) ? `${episodes(mine.unseen)} to watch.`
        : mine.status === "watching" ? "You are up to date." : "";
  drawTogether(mine, theirs[0]);
}

function fillReview() {
  const mine = me.person && followOf(current, me.person);
  stars = mine?.rating ?? null;
  $("comment").value = mine?.comment ?? "";
  const tone = mine?.tone && TONES[mine.tone];
  $("review-status").textContent = tone ? `Your comment ${tone}.` : "";
  drawStars();
}

function airText(show) {
  const next = show.nextDate ? `Next episode: ${place({ season: show.nextSeason, episode: show.nextEpisode })} on ${dateText(show.nextDate)}.` : "";
  return next || (show.lastDate ? `Last episode on ${dateText(show.lastDate)}.` : "");
}

function drawShow() {
  $("show-title").textContent = current.title;
  $("show-poster").replaceChildren(poster(current));
  const seasons = current.lastSeason;
  $("show-facts").textContent = [
    current.originalTitle !== current.title ? current.originalTitle : "",
    year(current),
    seasons ? `${seasons} ${seasons === 1 ? "season" : "seasons"}` : "",
    PRODUCTION[current.production] ?? "",
    current.genres.join(", "),
    current.voteCount ? `TMDB ${current.voteAverage.toFixed(1)} (${current.voteCount.toLocaleString()} votes)` : ""
  ].filter(Boolean).join(" · ");
  $("show-sources").replaceChildren(...current.sources.map((id) => make("span", "source", sources.get(id))));
  $("show-sources").hidden = current.sources.length === 0;
  showMessage($("show-air"), airText(current));
  $("show-overview").textContent = current.overview || "No summary yet.";
  const rows = [["Created by", current.creators], ["Cast", current.cast]].filter(([, names]) => names?.length);
  $("show-people").replaceChildren(...rows.flatMap(([label, names]) => [make("dt", "", label), make("dd", "", joinNames(names))]));
  $("show-link").href = `https://www.themoviedb.org/tv/${current.id}`;
  drawMine();
}

async function openShow(show) {
  current = show;
  showMessage($("show-error"), "");
  drawShow();
  fillReview();
  $("show").showModal();
  $("show").scrollTop = 0;
  try {
    const data = await request(`/api/series/${show.id}`);
    if (current?.id !== show.id) return;
    current = data.show;
    drawShow();
  } catch (error) {
    if (current?.id === show.id) showMessage($("show-error"), error.message);
  }
}

async function change(part, options_, done) {
  const { id } = current;
  showMessage($("show-error"), "");
  try {
    const { show } = await request(`/api/series/${id}/${part}`, options_);
    changed = true;
    const item = $("grid").querySelector(`[data-id="${id}"]`);
    if (item) item.replaceWith(card({ ...show, reasons: null }));
    if (current?.id !== id) return;
    current = show;
    drawMine();
    done?.();
  } catch (error) {
    if (current?.id !== id) return;
    drawMine();
    showMessage($("show-error"), error.message);
  }
}

// Choosing an episode says where you are, also for a series you had stopped.
function choosePlace(season, episode) {
  const { status } = followOf(current, me.person);
  change("follow", { method: "PUT", body: { status, season, episode } });
}

$("season").addEventListener("change", () => {
  const season = Number($("season").value);
  drawEpisodes(season, 0);
  choosePlace(season, 0);
});
$("episode").addEventListener("change", () => choosePlace(Number($("season").value), Number($("episode").value)));
$("next").addEventListener("click", () => change("next", { method: "POST" }));
$("review").addEventListener("submit", (event) => {
  event.preventDefault();
  change("review", { method: "PUT", body: { rating: stars, comment: $("comment").value } }, () => {
    fillReview();
    $("review-status").textContent = `Saved. ${$("review-status").textContent}`;
  });
});

$("show-close").addEventListener("click", () => $("show").close());
$("show").addEventListener("click", (event) => {
  if (event.target === $("show")) $("show").close();
});
$("show").addEventListener("close", () => {
  current = null;
  // The lists depend on who follows what, unless these are results from TMDB.
  if (changed && !online && view !== "discover") load();
  changed = false;
});

let typing = null;
$("search").addEventListener("input", () => {
  clearTimeout(typing);
  typing = setTimeout(() => {
    if (view === "foryou") location.hash = "discover";
    else load();
  }, 250);
});
$("search-form").addEventListener("submit", (event) => {
  event.preventDefault();
  clearTimeout(typing);
  if (view === "foryou") location.hash = "discover";
  else load();
});
$("show-hidden").addEventListener("click", () => (showingHidden ? load() : showHidden()));
$("search-online").addEventListener("click", searchOnline);
$("more").addEventListener("click", () => {
  page += 1;
  load({ append: true });
});
for (const id of ["genre", "source", "followed", "whose", "sort"]) $(id).addEventListener("change", () => load());
window.addEventListener("hashchange", showView);

function drawStatus({ catalog }) {
  const last = catalog.lastSync
    ? `updated ${new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(new Date(catalog.lastSync))}`
    : "not complete yet";
  const work = catalog.syncing ? ", updating now" : "";
  $("catalog-status").textContent = `${catalog.series.toLocaleString()} series in the catalogue, ${last}${work}.`;
  $("sync").hidden = me.role !== "admin" || !catalog.configured || catalog.syncing;
  showMessage($("notice"), !catalog.configured ? "The catalogue is not connected to TMDB yet: the access token is missing."
    : catalog.error === "token" ? "TMDB refused the access token: the catalogue is no longer updated."
      : catalog.series === 0 ? "The catalogue is loading for the first time. This takes a few minutes." : "");
}

function drawMenus({ genres }) {
  options($("genre"), [["", "All"], ...genres.map(({ id, name }) => [String(id), name])]);
  options($("source"), [["", "Anywhere"], ...sources]);
}

async function refreshStatus() {
  try {
    const data = await request("/api/me");
    drawStatus(data);
    drawMenus(data);
    if (data.catalog.syncing) setTimeout(refreshStatus, 10000);
    if (view !== "list" && $("grid").children.length === 0 && data.catalog.series > 0) load();
  } catch {
    // Shown by the next action.
  }
}

$("sync").addEventListener("click", async () => {
  $("sync").hidden = true;
  try {
    await request("/api/sync", { method: "POST" });
    refreshStatus();
  } catch (error) {
    showMessage($("page-error"), error.message);
  }
});

async function start() {
  try {
    const data = await request("/api/me");
    me = data.user;
    people = data.people;
    sources = new Map(data.sources.map(({ id, label }) => [id, label]));
    drawMenus(data);
    drawStatus(data);
    if (data.catalog.syncing) setTimeout(refreshStatus, 10000);
  } catch (error) {
    showMessage($("page-error"), error.message);
    $("filters").hidden = true;
    return;
  }
  state.audience = me.person ?? "everyone";
  chips($("list-chips"), LISTS, state.list, (value) => { state.list = value; load(); });
  chips($("progress-chips"), PROGRESS, state.progress, (value) => { state.progress = value; load(); });
  drawNames();
  $("whose").value = me.person ? `by:${me.person}` : "someone";
  showView();
}

// Everything that shows the two names, outside the list and the series.
function drawNames() {
  options($("followed"), [
    ["any", "On a list or not"],
    ...people.flatMap(({ id, name }) => [[`not:${id}`, `Not on ${name}’s list`], [`by:${id}`, `On ${name}’s list`]]),
    ["nobody", "On no list"],
    ["everyone", "On both lists"]
  ]);
  options($("whose"), [...people.map(({ id, name }) => [`by:${id}`, name]), ["someone", "Anyone"], ["everyone", "On both lists"]]);
  chips($("audience-chips"), [...people.map(({ id, name }) => [id, `For ${name}`]), ["everyone", "For both"]],
    state.audience, (value) => { state.audience = value; load(); });
  $("edit-name").hidden = !me.person;
  if (me.person) $("edit-name").textContent = `${nameOf(me.person)} ✎`;
}

$("edit-name").addEventListener("click", () => {
  $("name").value = nameOf(me.person);
  showMessage($("name-error"), "");
  $("names").showModal();
  $("name").select();
});
$("names-cancel").addEventListener("click", () => $("names").close());
$("names-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  try {
    ({ people } = await request(`/api/people/${me.person}`, { method: "PUT", body: { name: $("name").value } }));
    $("names").close();
    drawNames();
    load();
  } catch (error) {
    showMessage($("name-error"), error.message);
  }
});

start();
