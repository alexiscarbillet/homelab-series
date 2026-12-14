// What the pages show: lists of series, and one series with where each person is.

import { WEIGHTED_RATING } from "./recommend.js";
import { PEOPLE } from "./database.js";
import { airedSeasons, nextEpisode, UNSEEN } from "./follows.js";
import { tone } from "./sentiment.js";
import { classicLimit, daysBefore, NEW_DAYS } from "./sync.js";

export const PAGE_SIZE = 40;
export const LISTS = ["all", "airing", "new", "classics"];
export const PROGRESS = ["any", "new", "watching", "finished", "stopped"];

const followed = (person, condition = "1") => `EXISTS (
  SELECT 1 FROM follows WHERE series_id = series.id AND ${condition}${person ? " AND person = ?" : ""})`;
const NEW_EPISODES = `status <> 'stopped' AND ${UNSEEN} > 0`;

export const SORTS = {
  popular: "popularity DESC",
  rating: `${WEIGHTED_RATING} DESC`,
  newest: "first_date DESC",
  oldest: "first_date IS NULL, first_date ASC",
  title: "title COLLATE NOCASE ASC",
  followed: `${followed(null, NEW_EPISODES)} DESC,
    (SELECT MAX(follows.updated_at) FROM follows WHERE series_id = series.id) DESC`
};

const COLUMNS = `id, title, original_title AS originalTitle, overview, first_date AS firstDate, language, poster,
  vote_average AS voteAverage, vote_count AS voteCount, production, last_season AS lastSeason, last_date AS lastDate,
  next_season AS nextSeason, next_episode AS nextEpisode, next_date AS nextDate`;

function decorate(database, shows) {
  const genres = database.prepare(`
    SELECT genres.name FROM series_genres JOIN genres ON genres.id = genre_id WHERE series_id = ? ORDER BY genres.name
  `);
  const sources = database.prepare("SELECT source FROM availability WHERE series_id = ? AND source <> 'airing'");
  const follows = database.prepare(`
    SELECT person, status, season, episode, together, rating, comment, added_by AS addedBy, ${UNSEEN} AS unseen
    FROM follows JOIN series ON series.id = series_id WHERE series_id = ? ORDER BY person
  `);
  return shows.map((show) => {
    const rows = follows.all(show.id);
    const seasons = rows.length ? airedSeasons(database, show.id) : [];
    return {
      ...show,
      voteAverage: Math.round(show.voteAverage * 10) / 10,
      genres: genres.all(show.id).map(({ name }) => name),
      sources: sources.all(show.id).map(({ source }) => source),
      follows: rows.map((follow) => ({
        ...follow,
        together: follow.together === 1,
        next: nextEpisode(seasons, follow),
        tone: follow.comment ? tone(follow.comment) : null
      }))
    };
  });
}

// followed: "any", "nobody", "someone", "everyone", "by:<person>" or "not:<person>".
// progress: "new" (episodes to watch) or a status, for "someone", "everyone" and "by:<person>".
export function listSeries(database, { list, genre, source, followed: who, progress, query, sort, page, now }) {
  const where = [];
  const values = [];
  const add = (sql, ...parameters) => {
    where.push(sql);
    values.push(...parameters);
  };
  if (list === "airing") add("id IN (SELECT series_id FROM availability WHERE source = 'airing')");
  if (list === "new") add("first_date BETWEEN ? AND ?", daysBefore(now, NEW_DAYS), daysBefore(now, 0));
  if (list === "classics") {
    add(`first_date <= ? AND vote_count >= 200 AND ${WEIGHTED_RATING} >= 7.5`, classicLimit(now));
  }
  if (genre !== null) add("id IN (SELECT series_id FROM series_genres WHERE genre_id = ?)", genre);
  if (source !== null) add("id IN (SELECT series_id FROM availability WHERE source = ?)", source);

  const condition = progress === "any" ? "1" : progress === "new" ? NEW_EPISODES : `status = '${progress}'`;
  if (who === "nobody") add(`NOT ${followed()}`);
  if (who === "someone") add(followed(null, condition));
  if (who === "everyone") for (const person of PEOPLE) add(followed(person, condition), person);
  if (who.startsWith("by:")) add(followed(who.slice(3), condition), who.slice(3));
  if (who.startsWith("not:")) add(`NOT ${followed(who.slice(4))}`, who.slice(4));
  if (query) {
    const like = `%${query.replace(/[\\%_]/g, "\\$&")}%`;
    add(`(title LIKE ? ESCAPE '\\' OR original_title LIKE ? ESCAPE '\\' OR id IN (
      SELECT series_id FROM series_features WHERE kind IN ('creator', 'cast') AND name LIKE ? ESCAPE '\\'))`,
    like, like, like);
  }
  const filter = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const total = database.prepare(`SELECT COUNT(*) AS count FROM series ${filter}`).get(...values).count;
  const shows = database.prepare(`
    SELECT ${COLUMNS} FROM series ${filter} ORDER BY ${SORTS[sort]}, id LIMIT ? OFFSET ?
  `).all(...values, PAGE_SIZE, (page - 1) * PAGE_SIZE);
  return { series: decorate(database, shows), total, page, pages: Math.ceil(total / PAGE_SIZE) };
}

export function getSeries(database, ids) {
  const one = database.prepare(`SELECT ${COLUMNS} FROM series WHERE id = ?`);
  return decorate(database, ids.map((id) => one.get(id)).filter(Boolean));
}

export function getShow(database, id) {
  const [show] = getSeries(database, [id]);
  if (!show) return null;
  const features = database.prepare(`
    SELECT kind, name FROM series_features WHERE series_id = ? ORDER BY kind, position
  `).all(id);
  const names = (kind) => features.filter((feature) => feature.kind === kind).map(({ name }) => name);
  return {
    ...show, seasons: airedSeasons(database, id),
    creators: names("creator"), cast: names("cast"), keywords: names("keyword")
  };
}
