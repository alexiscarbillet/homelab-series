import { mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

export function defaultDatabasePath() {
  return process.env.DB_PATH || join(process.cwd(), "data", "series.sqlite");
}

export const PEOPLE = ["user1", "user2"];
export const STATUSES = ["watching", "finished", "stopped"];

export function createDatabase(dbPath = defaultDatabasePath()) {
  if (dbPath !== ":memory:") {
    mkdirSync(dirname(resolve(dbPath)), { recursive: true });
  }
  const database = new DatabaseSync(dbPath);
  database.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 5000;

    -- What TMDB knows about a series. Cached data: refreshed by src/sync.js, never older than
    -- TMDB's 6-month limit. last_season and last_episode: the latest episode that has aired.
    CREATE TABLE IF NOT EXISTS series (
      id INTEGER PRIMARY KEY,
      title TEXT NOT NULL,
      original_title TEXT NOT NULL,
      overview TEXT NOT NULL DEFAULT '',
      first_date TEXT,
      language TEXT NOT NULL DEFAULT '',
      poster TEXT,
      popularity REAL NOT NULL DEFAULT 0,
      vote_average REAL NOT NULL DEFAULT 0,
      vote_count INTEGER NOT NULL DEFAULT 0,
      production TEXT NOT NULL DEFAULT '',
      last_season INTEGER,
      last_episode INTEGER,
      last_date TEXT,
      next_season INTEGER,
      next_episode INTEGER,
      next_date TEXT,
      updated_at TEXT NOT NULL,
      details_at TEXT
    ) STRICT;

    CREATE TABLE IF NOT EXISTS seasons (
      series_id INTEGER NOT NULL REFERENCES series(id) ON DELETE CASCADE,
      season INTEGER NOT NULL,
      episodes INTEGER NOT NULL,
      PRIMARY KEY (series_id, season)
    ) STRICT, WITHOUT ROWID;

    CREATE TABLE IF NOT EXISTS genres (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS series_genres (
      series_id INTEGER NOT NULL REFERENCES series(id) ON DELETE CASCADE,
      genre_id INTEGER NOT NULL,
      PRIMARY KEY (series_id, genre_id)
    ) STRICT, WITHOUT ROWID;

    -- Creators, main cast and keywords, for the page of a series and the recommendations.
    CREATE TABLE IF NOT EXISTS series_features (
      series_id INTEGER NOT NULL REFERENCES series(id) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK (kind IN ('creator', 'cast', 'keyword')),
      position INTEGER NOT NULL,
      name TEXT NOT NULL,
      PRIMARY KEY (series_id, kind, position)
    ) STRICT, WITHOUT ROWID;

    -- Streaming services in Canada, and "airing"; each one is replaced as a whole by the sync.
    CREATE TABLE IF NOT EXISTS availability (
      source TEXT NOT NULL,
      series_id INTEGER NOT NULL REFERENCES series(id) ON DELETE CASCADE,
      PRIMARY KEY (source, series_id)
    ) STRICT, WITHOUT ROWID;

    CREATE TABLE IF NOT EXISTS people (
      id TEXT PRIMARY KEY CHECK (id IN ('user1', 'user2')),
      name TEXT NOT NULL
    ) STRICT;
    INSERT OR IGNORE INTO people (id, name) VALUES ('user1', 'User 1'), ('user2', 'User 2');

    -- The household's own data: one row per person and series. season and episode: the last one
    -- watched (episode 0: none of that season yet), unknown when TMDB had no episodes.
    -- together: this person agrees that the other one moves their progress; it counts when both do.
    -- added_by: who put the series on the list, then the person themselves once they change it.
    CREATE TABLE IF NOT EXISTS follows (
      series_id INTEGER NOT NULL REFERENCES series(id),
      person TEXT NOT NULL CHECK (person IN ('user1', 'user2')),
      status TEXT NOT NULL CHECK (status IN ('watching', 'finished', 'stopped')),
      season INTEGER CHECK (season >= 1),
      episode INTEGER CHECK (episode >= 0),
      together INTEGER NOT NULL DEFAULT 0 CHECK (together IN (0, 1)),
      rating INTEGER CHECK (rating BETWEEN 1 AND 5),
      comment TEXT NOT NULL DEFAULT '',
      added_by TEXT NOT NULL CHECK (added_by IN ('user1', 'user2')),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (series_id, person),
      CHECK ((season IS NULL) = (episode IS NULL))
    ) STRICT;

    -- Series a person does not want to be suggested again.
    CREATE TABLE IF NOT EXISTS dismissals (
      series_id INTEGER NOT NULL REFERENCES series(id) ON DELETE CASCADE,
      person TEXT NOT NULL CHECK (person IN ('user1', 'user2')),
      created_at TEXT NOT NULL,
      PRIMARY KEY (series_id, person)
    ) STRICT;

    CREATE TABLE IF NOT EXISTS sync_state (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    ) STRICT;

    CREATE INDEX IF NOT EXISTS series_first_date_idx ON series(first_date);
    CREATE INDEX IF NOT EXISTS series_popularity_idx ON series(popularity);
    CREATE INDEX IF NOT EXISTS series_genres_genre_idx ON series_genres(genre_id);
    CREATE INDEX IF NOT EXISTS series_features_name_idx ON series_features(kind, name);
    CREATE INDEX IF NOT EXISTS availability_series_idx ON availability(series_id);
    CREATE INDEX IF NOT EXISTS follows_person_idx ON follows(person);
  `);
  return database;
}

export function transaction(database, work) {
  database.exec("BEGIN IMMEDIATE");
  try {
    const result = work();
    database.exec("COMMIT");
    return result;
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}

export function getState(database, key) {
  return database.prepare("SELECT value FROM sync_state WHERE key = ?").get(key)?.value ?? null;
}

export function setState(database, key, value) {
  database.prepare(`
    INSERT INTO sync_state (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(key, String(value));
}

export function listPeople(database) {
  return database.prepare("SELECT id, name FROM people ORDER BY id").all();
}

export function renamePerson(database, id, name) {
  database.prepare("UPDATE people SET name = ? WHERE id = ?").run(name, id);
}
