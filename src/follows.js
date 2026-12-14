// Where each person is in a series. Everything here changes the person's own row; the other
// person's row follows only when both agreed to watch the series together, or when it does not
// exist yet.

import { STATUSES, transaction } from "./database.js";

// Episodes that have aired after the one a person watched last; NULL when unknown. Needs the
// tables `follows` and `series` in the query.
export const UNSEEN = `CASE
  WHEN follows.season IS NULL OR series.last_season IS NULL THEN NULL
  WHEN follows.season > series.last_season THEN 0
  WHEN follows.season = series.last_season THEN MAX(0, series.last_episode - follows.episode)
  ELSE series.last_episode
    + MAX(0, COALESCE((SELECT episodes FROM seasons WHERE series_id = series.id AND season = follows.season), 0) - follows.episode)
    + COALESCE((SELECT SUM(episodes) FROM seasons
        WHERE series_id = series.id AND season > follows.season AND season < series.last_season), 0)
END`;

export class FollowError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// Seasons with the number of episodes already aired: [{ season, episodes }].
export function airedSeasons(database, id) {
  return database.prepare(`
    SELECT season, CASE WHEN season = last_season THEN last_episode ELSE episodes END AS episodes
    FROM seasons JOIN series ON series.id = series_id WHERE series_id = ? AND season <= last_season ORDER BY season
  `).all(id).map((row) => ({ ...row }));
}

// The next episode that can be watched, or null.
export function nextEpisode(seasons, { season, episode }) {
  if (season === null) return null;
  const current = seasons.find((item) => item.season === season);
  if (current && episode < current.episodes) return { season, episode: episode + 1 };
  const later = seasons.find((item) => item.season > season && item.episodes > 0);
  return later ? { season: later.season, episode: 1 } : null;
}

const ended = (production) => ["Ended", "Canceled"].includes(production);

export function createFollows(database) {
  const find = database.prepare("SELECT * FROM follows WHERE series_id = ? AND person = ?");
  const other = (person) => (person === "user1" ? "user2" : "user1");
  const sharedWith = (id, person) => {
    const mine = find.get(id, person);
    const theirs = find.get(id, other(person));
    return mine?.together && theirs?.together ? theirs : null;
  };
  const required = (id, person) => {
    const row = find.get(id, person);
    if (!row) throw new FollowError(409, "Put the series on your list first.");
    return row;
  };
  const move = database.prepare(`
    UPDATE follows SET status = ?, season = ?, episode = ?, updated_at = ? WHERE series_id = ? AND person = ?
  `);
  const split = database.prepare("UPDATE follows SET together = 0 WHERE series_id = ?");
  const own = database.prepare("UPDATE follows SET added_by = person WHERE series_id = ? AND person = ?");

  function place(id, person, { status, season, episode }, at) {
    const insert = database.prepare(`
      INSERT INTO follows (series_id, person, status, season, episode, added_by, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(series_id, person) DO NOTHING
    `);
    insert.run(id, person, status, season, episode, person, at, at);
    move.run(status, season, episode, at, id, person);
    own.run(id, person);
    // Somebody who stops leaves the other one free to go on.
    if (status === "stopped") split.run(id);
    else if (sharedWith(id, person)) move.run(status, season, episode, at, id, other(person));
  }

  return {
    // season and episode null: the start for a new series, unchanged otherwise.
    follow(id, person, { status, season = null, episode = null }, at) {
      if (!STATUSES.includes(status)) throw new FollowError(400, "Choose watching, finished or stopped.");
      const seasons = airedSeasons(database, id);
      const last = seasons.at(-1);
      let position = { season, episode };
      if (season !== null || episode !== null) {
        const known = seasons.find((item) => item.season === season);
        if (!known || !Number.isInteger(episode) || episode < 0 || episode > known.episodes) {
          throw new FollowError(400, "This episode does not exist or has not aired yet.");
        }
      } else if (status !== "finished" || !last) {
        const row = find.get(id, person);
        position = row?.season ? { season: row.season, episode: row.episode }
          : last ? { season: seasons[0].season, episode: 0 } : position;
      }
      // Finished: everything aired today. Later episodes then show up as new.
      if (status === "finished" && last) position = { season: last.season, episode: last.episodes };
      transaction(database, () => place(id, person, { status, ...position }, at));
    },

    // One more episode watched.
    next(id, person, at) {
      const row = required(id, person);
      const seasons = airedSeasons(database, id);
      const position = nextEpisode(seasons, row);
      if (!position) throw new FollowError(409, "There is no newer episode yet.");
      const { production } = database.prepare("SELECT production FROM series WHERE id = ?").get(id);
      const status = ended(production) && !nextEpisode(seasons, position) ? "finished" : "watching";
      transaction(database, () => place(id, person, { status, ...position }, at));
    },

    review(id, person, { rating, comment }, at) {
      required(id, person);
      database.prepare(`
        UPDATE follows SET rating = ?, comment = ?, added_by = person, updated_at = ? WHERE series_id = ? AND person = ?
      `).run(rating, comment, at, id, person);
    },

    // Yes: puts the series on the other person's list, or asks them when it is there already; the
    // one who accepts takes over the progress of the one who asked.
    // No: each goes on alone; a row the other person never touched disappears again.
    together(id, person, yes, at) {
      const mine = required(id, person);
      const partner = other(person);
      const theirs = find.get(id, partner);
      transaction(database, () => {
        if (!yes) {
          split.run(id);
          if (theirs?.added_by === person) {
            database.prepare("DELETE FROM follows WHERE series_id = ? AND person = ?").run(id, partner);
          }
          return;
        }
        database.prepare("UPDATE follows SET together = 1, added_by = person WHERE series_id = ? AND person = ?").run(id, person);
        if (!theirs) {
          database.prepare(`
            INSERT INTO follows (series_id, person, status, season, episode, together, added_by, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)
          `).run(id, partner, mine.status, mine.season, mine.episode, person, at, at);
        } else if (theirs.together && !mine.together) {
          move.run(theirs.status, theirs.season, theirs.episode, at, id, person);
        }
      });
    },

    remove(id, person) {
      transaction(database, () => {
        split.run(id);
        database.prepare("DELETE FROM follows WHERE series_id = ? AND person = ?").run(id, person);
      });
    }
  };
}
