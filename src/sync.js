// Keeps the catalogue up to date from TMDB, for Canada:
//   1. once a day, the lists: series on air, on each streaming service, new, classic and
//      well-known ones (a few hundred requests, one or two minutes)
//   2. then, slowly, the details of each series (seasons, latest and next episode, creators, cast,
//      keywords): once per series, again after 5 months, and every day for the series somebody
//      has on their list, so that new episodes show up
// A source that fails keeps its previous list. Cached TMDB data may not be older than 6 months.

import { getState, setState, transaction } from "./database.js";

export const REGION = "CA";
const DAY = 86400000;
const SYNC_EVERY = DAY;
const RETRY_AFTER = 3600000;
const DETAILS_MAX_AGE = 150 * DAY;
// A little less than a day, so that the daily update finds them due.
const FOLLOWED_MAX_AGE = 20 * 3600000;
const FORGET_AFTER = 45 * DAY;
export const CLASSIC_YEARS = 20;
export const NEW_DAYS = 180;
// News and talk shows: thousands of episodes nobody follows one by one.
const SKIPPED_GENRES = new Set([10763, 10767]);
// Few people rate reality shows on TMDB, above all the Canadian versions: they need their own lists.
const REALITY = 10764;

// `names` as TMDB lists them for Canada (they change: "with Ads" plans); `ids` if none matches.
export const SOURCES = [
  { id: "netflix", label: "Netflix", names: ["netflix", "netflix standard with ads"], ids: [8] },
  { id: "crave", label: "Crave", names: ["crave"], ids: [230] },
  { id: "prime", label: "Prime Video", names: ["amazon prime video", "amazon prime video with ads"], ids: [119] },
  { id: "disney", label: "Disney+", names: ["disney plus", "disney+"], ids: [337] }
];

const day = (date) => date.toISOString().slice(0, 10);

export function daysBefore(now, days) {
  return day(new Date(now.getTime() - days * DAY));
}

export function classicLimit(now) {
  return `${now.getUTCFullYear() - CLASSIC_YEARS}-12-31`;
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const dateOrNull = (value) => (DATE.test(value ?? "") ? value : null);

function validShow(item) {
  return Number.isSafeInteger(item?.id) && item.id > 0 && typeof item.name === "string" &&
    item.name.trim() !== "" && item.adult !== true;
}

export function saveSeries(database, items, now) {
  const at = now.toISOString();
  const show = database.prepare(`
    INSERT INTO series (id, title, original_title, overview, first_date, language, poster,
      popularity, vote_average, vote_count, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET title = excluded.title, original_title = excluded.original_title,
      overview = excluded.overview, first_date = excluded.first_date, language = excluded.language,
      poster = excluded.poster, popularity = excluded.popularity, vote_average = excluded.vote_average,
      vote_count = excluded.vote_count, updated_at = excluded.updated_at
  `);
  const clearGenres = database.prepare("DELETE FROM series_genres WHERE series_id = ?");
  const genre = database.prepare("INSERT OR IGNORE INTO series_genres (series_id, genre_id) VALUES (?, ?)");
  const ids = [];
  for (const item of items) {
    if (!validShow(item)) continue;
    const poster = typeof item.poster_path === "string" ? item.poster_path.replace(/^\//, "") : null;
    show.run(item.id, item.name.trim(), String(item.original_name || item.name), String(item.overview ?? ""),
      dateOrNull(item.first_air_date), String(item.original_language ?? ""), poster, Number(item.popularity) || 0,
      Number(item.vote_average) || 0, Math.trunc(Number(item.vote_count) || 0), at);
    clearGenres.run(item.id);
    const genreIds = item.genre_ids ?? item.genres?.map(({ id }) => id) ?? [];
    for (const id of genreIds) if (Number.isSafeInteger(id)) genre.run(item.id, id);
    ids.push(item.id);
  }
  return ids;
}

// Some series number their episodes from the very first one ("season 22, episode 1100"): turn
// that into the place within the season. Season 0 holds the specials, which nobody has to follow.
function episodePlace(item, seasons) {
  const { season_number: season, episode_number: number } = item ?? {};
  const known = seasons.find((row) => row.season === season);
  if (!known || !Number.isSafeInteger(number) || number < 1) return null;
  if (number <= known.episodes) return { season, episode: number };
  const before = seasons.filter((row) => row.season < season).reduce((sum, row) => sum + row.episodes, 0);
  return { season, episode: Math.max(1, Math.min(known.episodes, number - before)) };
}

export function saveDetails(database, data, now) {
  const seasons = (data.seasons ?? [])
    .filter((item) => item?.season_number >= 1 && Number.isSafeInteger(item.season_number) && item.episode_count >= 1 && Number.isSafeInteger(item.episode_count))
    .map((item) => ({ season: item.season_number, episodes: item.episode_count }))
    .sort((a, b) => a.season - b.season);
  const last = episodePlace(data.last_episode_to_air, seasons);
  const next = episodePlace(data.next_episode_to_air, seasons);
  transaction(database, () => {
    if (saveSeries(database, [data], now).length === 0) return;
    database.prepare(`
      UPDATE series SET production = ?, last_season = ?, last_episode = ?, last_date = ?,
        next_season = ?, next_episode = ?, next_date = ?, details_at = ? WHERE id = ?
    `).run(String(data.status ?? ""), last?.season ?? null, last?.episode ?? null, last ? dateOrNull(data.last_episode_to_air.air_date) : null,
      next?.season ?? null, next?.episode ?? null, next ? dateOrNull(data.next_episode_to_air.air_date) : null, now.toISOString(), data.id);
    database.prepare("DELETE FROM seasons WHERE series_id = ?").run(data.id);
    const season = database.prepare("INSERT OR IGNORE INTO seasons (series_id, season, episodes) VALUES (?, ?, ?)");
    for (const item of seasons) season.run(data.id, item.season, item.episodes);
    // Followed before TMDB had any episode: now there is a place to start from.
    if (last) {
      database.prepare("UPDATE follows SET season = ?, episode = 0 WHERE series_id = ? AND season IS NULL")
        .run(seasons[0].season, data.id);
    }
    database.prepare("DELETE FROM series_features WHERE series_id = ?").run(data.id);
    const insert = database.prepare("INSERT INTO series_features (series_id, kind, position, name) VALUES (?, ?, ?, ?)");
    const features = {
      creator: (data.created_by ?? []).slice(0, 3),
      cast: (data.credits?.cast ?? []).slice(0, 6),
      keyword: (data.keywords?.results ?? []).slice(0, 20)
    };
    for (const [kind, list] of Object.entries(features)) {
      const names = new Set(list.map(({ name }) => name).filter((name) => typeof name === "string" && name));
      [...names].forEach((name, position) => insert.run(data.id, kind, position, name));
    }
  });
}

export function createSync({ database, tmdb, clock = () => new Date(), maxPages = 250, detailsPauseMs = 150, log = console.log }) {
  const status = { running: false, error: null, details: false };
  let stopped = false;
  let timer = null;
  let current = null;
  let lastAttempt = 0;

  const event = (level, name, fields = {}) => log(JSON.stringify({ level, event: name, ...fields }));

  async function list(path, params, pages) {
    const items = [];
    for (let page = 1; page <= pages && !stopped; page += 1) {
      const data = await tmdb.get(path, { language: "en-CA", ...params, page });
      if (!Array.isArray(data?.results)) throw new Error(`TMDB sent no results for ${path}.`);
      items.push(...data.results.filter((item) => !item?.genre_ids?.some((id) => SKIPPED_GENRES.has(id))));
      if (page >= Math.min(data.total_pages ?? 0, 500)) break;
    }
    return items;
  }

  const discover = (params, pages) =>
    list("/discover/tv", { include_adult: false, ...params }, pages);

  async function sourceSeries(source, providers, now) {
    if (source.id === "airing") {
      return discover({
        "air_date.gte": day(now), "air_date.lte": daysBefore(now, -7), sort_by: "popularity.desc", "vote_count.gte": 5
      }, 20);
    }
    const found = providers.filter(({ provider_name: name }) => source.names.includes(String(name).toLowerCase()))
      .map(({ provider_id: id }) => id);
    const available = {
      watch_region: REGION,
      with_watch_providers: (found.length ? found : source.ids).join("|"),
      with_watch_monetization_types: "flatrate|ads",
      sort_by: "popularity.desc"
    };
    const rated = await discover({ ...available, "vote_count.gte": 10 }, maxPages);
    // An empty main list is a TMDB problem: the reality shows alone must not replace the previous one.
    if (rated.length === 0) return rated;
    return [...rated, ...await discover({ ...available, with_genres: REALITY }, maxPages)];
  }

  async function syncLists() {
    const now = clock();
    const failures = [];
    // One failed part does not stop the others, except a refused token.
    const attempt = async (name, work) => {
      if (stopped) return;
      try {
        await work();
      } catch (error) {
        if (error.kind === "token") throw error;
        failures.push(name);
        event("error", "sync_part_failed", { part: name, message: error.message });
      }
    };

    await attempt("genres", async () => {
      const { genres } = await tmdb.get("/genre/tv/list", { language: "en-CA" });
      if (stopped) return;
      const insert = database.prepare("INSERT INTO genres (id, name) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name");
      transaction(database, () => genres.filter(({ id }) => !SKIPPED_GENRES.has(id)).forEach(({ id, name }) => insert.run(id, name)));
    });
    let providers = [];
    await attempt("providers", async () => {
      providers = (await tmdb.get("/watch/providers/tv", { watch_region: REGION, language: "en-CA" })).results;
    });
    for (const source of [{ id: "airing" }, ...SOURCES]) {
      await attempt(source.id, async () => {
        const items = await sourceSeries(source, providers, now);
        if (stopped) return;
        // An empty list is a TMDB problem, not a service without series: keep the previous one.
        if (items.length === 0) throw new Error("TMDB returned an empty list.");
        transaction(database, () => {
          const ids = saveSeries(database, items, now);
          database.prepare("DELETE FROM availability WHERE source = ?").run(source.id);
          const insert = database.prepare("INSERT OR IGNORE INTO availability (source, series_id) VALUES (?, ?)");
          for (const id of ids) insert.run(source.id, id);
        });
      });
    }
    const extra = [
      ["new", { "first_air_date.gte": daysBefore(now, NEW_DAYS), "first_air_date.lte": day(now), sort_by: "popularity.desc", "vote_count.gte": 5 }, 15],
      ["classics", { "first_air_date.lte": classicLimit(now), sort_by: "vote_average.desc", "vote_count.gte": 200 }, 25],
      ["well-known", { sort_by: "vote_count.desc" }, Math.min(150, maxPages)],
      ["reality", { with_genres: REALITY, sort_by: "vote_count.desc", "vote_count.gte": 5 }, Math.min(50, maxPages)]
    ];
    for (const [name, params, pages] of extra) {
      await attempt(name, async () => {
        const items = await discover(params, pages);
        if (stopped) return;
        transaction(database, () => saveSeries(database, items, now));
      });
    }
    if (stopped) return;
    if (failures.length) throw new Error(`Not updated: ${failures.join(", ")}.`);

    // Series that left every list are forgotten, unless someone has them on their list.
    database.prepare(`
      DELETE FROM series WHERE updated_at < ? AND id NOT IN (SELECT series_id FROM follows)
    `).run(new Date(now.getTime() - FORGET_AFTER).toISOString());
    setState(database, "last_success", now.toISOString());
  }

  // Two parameters: the oldest details accepted, and the same for the series on somebody's list.
  const STALE = `(details_at IS NULL OR details_at < ? OR
    (details_at < ? AND id IN (SELECT series_id FROM follows)))`;
  const ages = () => [DETAILS_MAX_AGE, FOLLOWED_MAX_AGE].map((age) => new Date(clock().getTime() - age).toISOString());

  function detailsPending() {
    return database.prepare(`SELECT COUNT(*) AS count FROM series WHERE ${STALE}`)
      .get(...ages()).count;
  }

  async function fetchDetails(id) {
    try {
      const data = await tmdb.get(`/tv/${id}`, { language: "en-CA", append_to_response: "credits,keywords" });
      if (data?.id !== id) throw new Error("TMDB sent another series.");
      if (!stopped) saveDetails(database, data, clock());
    } catch (error) {
      if (error.kind !== "not_found" || stopped) throw error;
      // Removed from TMDB: keep what we have, do not ask again for a while.
      database.prepare("UPDATE series SET details_at = ? WHERE id = ?").run(clock().toISOString(), id);
    }
  }

  async function syncDetails() {
    status.details = true;
    try {
      // First those on somebody's list, for new episodes; then the best-known ones.
      const next = database.prepare(`
        SELECT id FROM series WHERE ${STALE}
        ORDER BY id IN (SELECT series_id FROM follows) DESC, vote_count DESC LIMIT 200
      `);
      for (let batch = next.all(...ages()); batch.length && !stopped; batch = next.all(...ages())) {
        for (const { id } of batch) {
          if (stopped) return;
          await fetchDetails(id);
          await new Promise((resolve) => setTimeout(resolve, detailsPauseMs));
        }
      }
    } finally {
      status.details = false;
    }
  }

  async function run() {
    status.running = true;
    lastAttempt = clock().getTime();
    const started = Date.now();
    event("info", "sync_started");
    try {
      await syncLists();
      if (stopped) return;
      status.error = null;
      event("info", "sync_finished", { seconds: Math.round((Date.now() - started) / 1000) });
    } catch (error) {
      if (stopped) return;
      status.error = error.kind === "token" ? "token" : "failed";
      event("error", "sync_failed", { reason: status.error, message: error.message });
    } finally {
      status.running = false;
    }
  }

  async function runAll() {
    await run();
    if (stopped || status.error === "token") return;
    try {
      await syncDetails();
    } catch (error) {
      if (!stopped) event("error", "details_failed", { message: error.message });
    }
  }

  // Starts a sync unless one is running; returns whether it started.
  function start() {
    if (current || stopped || !tmdb.configured) return false;
    current = runAll().finally(() => { current = null; });
    return true;
  }

  function tick() {
    if (current || stopped || !tmdb.configured) return;
    const now = clock().getTime();
    const last = Date.parse(getState(database, "last_success") ?? "") || 0;
    const due = now - last >= SYNC_EVERY && now - lastAttempt >= RETRY_AFTER;
    if (due) start();
    else if (detailsPending() > 0 && status.error !== "token") {
      current = syncDetails()
        .catch((error) => { if (!stopped) event("error", "details_failed", { message: error.message }); })
        .finally(() => { current = null; });
    }
  }

  return {
    status,
    detailsPending,
    fetchDetails,
    start,
    // For tests and shutdown.
    idle: () => current ?? Promise.resolve(),
    schedule(everyMs = 900000) {
      if (!tmdb.configured) event("warn", "tmdb_not_configured", { message: "TMDB_TOKEN is empty: the catalogue is not updated." });
      tick();
      timer = setInterval(tick, everyMs);
      timer.unref();
    },
    stop() {
      stopped = true;
      clearInterval(timer);
    }
  };
}
