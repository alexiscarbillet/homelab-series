// Recommendations by plain point scoring, with no trained model (TMDB's terms do not allow using
// its data for machine learning). Each series on a person's list gives points, for or
// against, to its creators, cast, keywords, genres and decade. Other series collect the points of
// what they share with them; rare things (a creator) count more than common ones (drama).

import { clauses, mentions, sentiment } from "./sentiment.js";

const KIND_WEIGHT = { creator: 1.5, genre: 1.2, cast: 0.8, keyword: 0.6, decade: 0.3 };
const RATING_POINTS = [-1, -0.6, 0.15, 0.7, 1];
const MIN_VOTES = 30;

// Without a rating, what somebody does with a series says something too, in stars.
const STATUS_STARS = { watching: 3.5, finished: 3.7, stopped: 2 };

// Average that a few votes cannot push to the top: (v/(v+m))*R + (m/(v+m))*C.
export const WEIGHTED_RATING = "((vote_count * vote_average + 200 * 7) / (vote_count + 200))";

// How much someone liked a series, from -1 to 1. The comment moves the stars by up to half a star.
export function liking({ status, rating, comment }) {
  const mood = sentiment(comment);
  const stars = Math.max(1, Math.min(5, rating === null ? STATUS_STARS[status] + 1.5 * mood : rating + 0.5 * mood));
  const low = Math.min(4, Math.floor(stars));
  return RATING_POINTS[low - 1] + (stars - low) * (RATING_POINTS[low] - RATING_POINTS[low - 1]);
}

const FEATURES = `
  SELECT kind, name FROM series_features WHERE series_id = ?1
  UNION SELECT 'genre', genres.name FROM series_genres JOIN genres ON genres.id = genre_id WHERE series_id = ?1
  UNION SELECT 'decade', substr(first_date, 1, 3) FROM series WHERE id = ?1 AND first_date IS NOT NULL
`;

const key = (kind, name) => `${kind}:${name}`;

// Feature -> sum of liking of the series that have it, and how many they are.
function buildProfile(database, person) {
  const shows = database.prepare(`
    SELECT series_id, title, status, rating, comment FROM follows JOIN series ON series.id = series_id WHERE person = ?
  `).all(person);
  const featuresOf = database.prepare(FEATURES);
  const profile = new Map();
  const liked = [];
  for (const show of shows) {
    const points = liking(show);
    const parts = clauses(show.comment);
    const own = new Set();
    for (const { kind, name } of featuresOf.all(show.series_id)) {
      // Something named in the comment counts double, with the tone of that part of it.
      const named = parts.find((part) => part.score !== 0 && mentions(part, name));
      const value = named ? 2 * named.score : points;
      const entry = profile.get(key(kind, name)) ?? { kind, name, sum: 0, count: 0 };
      entry.sum += value;
      entry.count += 1;
      profile.set(key(kind, name), entry);
      if (value > 0) own.add(key(kind, name));
    }
    if (points >= 0.5) liked.push({ title: show.title, features: own });
  }
  return { profile, liked, followed: shows.length };
}

function scoreSeries(database, profile, total) {
  const feature = database.prepare("SELECT series_id FROM series_features WHERE kind = ? AND name = ?");
  const genre = database.prepare("SELECT series_id FROM series_genres JOIN genres ON genres.id = genre_id WHERE genres.name = ?");
  const decade = database.prepare("SELECT id AS series_id FROM series WHERE first_date >= ?1 || '0' AND first_date < ?1 || '9-99'");
  const scores = new Map();
  const points = new Map();
  for (const [entry, { kind, name, sum, count }] of profile) {
    const rows = kind === "genre" ? genre.all(name) : kind === "decade" ? decade.all(name) : feature.all(kind, name);
    const rarity = Math.log(total / Math.max(1, rows.length)) / Math.log(total);
    // "+ 2": one liked series is a hint, several are a taste.
    const value = (sum / (count + 2)) * rarity * KIND_WEIGHT[kind];
    if (value === 0) continue;
    points.set(entry, value);
    for (const { series_id: id } of rows) scores.set(id, (scores.get(id) ?? 0) + value);
  }
  return { scores, points };
}

// Which liked series explains a suggestion best, and what they share.
function explain(features, { liked, points }) {
  const value = ({ kind, name }) => points.get(key(kind, name)) ?? 0;
  const useful = features.filter((feature) => feature.kind !== "decade" && value(feature) > 0);
  let best = null;
  for (const show of liked) {
    const shared = useful.filter(({ kind, name }) => show.features.has(key(kind, name)));
    const score = shared.reduce((sum, feature) => sum + value(feature), 0);
    if (score > (best?.score ?? 0)) best = { title: show.title, score, shared };
  }
  if (!best) return null;
  const shared = best.shared.sort((a, b) => value(b) - value(a)).slice(0, 3).map(({ name }) => name);
  return { liked: best.title, shared };
}

// Series none of `people` has on their list, best first: [{ id, reasons: [{ person, liked, shared }] }].
export function recommend(database, { people, genre = null, source = null, limit = 30 }) {
  const total = Math.max(2, database.prepare("SELECT COUNT(*) AS count FROM series").get().count);
  const tastes = people
    .map((person) => ({ person, ...buildProfile(database, person) }))
    .filter(({ followed }) => followed > 0)
    .map((taste) => ({ ...taste, ...scoreSeries(database, taste.profile, total) }));
  const holes = people.map(() => "?").join(", ");
  const candidates = database.prepare(`
    SELECT id, ${WEIGHTED_RATING} AS quality FROM series
    WHERE vote_count >= ${MIN_VOTES} AND poster IS NOT NULL
      AND id NOT IN (SELECT series_id FROM follows WHERE person IN (${holes}))
      AND (? IS NULL OR id IN (SELECT series_id FROM series_genres WHERE genre_id = ?))
      AND (? IS NULL OR id IN (SELECT series_id FROM availability WHERE source = ?))
  `).all(...people, genre, genre, source, source);

  // For several people, the least happy one counts as much as the average of all.
  const ranked = candidates.map(({ id, quality }) => {
    const scores = tastes.map((taste) => taste.scores.get(id) ?? 0);
    const average = scores.reduce((sum, value) => sum + value, 0) / Math.max(1, scores.length);
    const taste = scores.length ? (average + Math.min(...scores)) / 2 : 0;
    return { id, score: taste + 0.15 * (quality - 7) };
  }).sort((a, b) => b.score - a.score || a.id - b.id).slice(0, limit);

  const featuresOf = database.prepare(FEATURES);
  return ranked.map(({ id }) => {
    const features = tastes.length ? featuresOf.all(id) : [];
    const reasons = tastes.flatMap((taste) => {
      const reason = explain(features, taste);
      return reason ? [{ person: taste.person, ...reason }] : [];
    });
    return { id, reasons };
  });
}
