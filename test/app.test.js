import assert from "node:assert/strict";
import test from "node:test";
import { createDatabase } from "../src/database.js";
import { recommend } from "../src/recommend.js";
import { as, personal, startApp, titles } from "./helpers.js";

const put = (call, id, part, body = {}) => call(`/api/series/${id}/${part}`, { method: "PUT", body });
const follow = (call, id, body) => put(call, id, "follow", body);
const next = (call, id) => call(`/api/series/${id}/next`, { method: "POST" });
const remove = (call, id) => call(`/api/series/${id}/follow`, { method: "DELETE" });
const places = ({ body }) => body.show.follows.map(({ person, status, season, episode }) => [person, status, season, episode]);

test("discover: airing, new, classics, services, categories and search", async (t) => {
  const { alice } = await startApp(t);
  const list = async (query) => titles(await alice(`/api/series?${query}`));
  assert.equal((await alice("/api/series")).body.total, 10); // without the talk show
  assert.deepEqual(await list("list=airing&sort=title"), ["Brand New Comedy", "Endless Voyage"]);
  assert.deepEqual(await list("list=new"), ["Brand New Comedy"]);
  assert.deepEqual(await list("list=classics"), ["Far Station"]);
  assert.deepEqual(await list("source=netflix&sort=title"), ["Android City", "Brand New Comedy", "Letters", "Obscure Thing"]);
  assert.deepEqual(await list("genre=35&sort=oldest"), ["Letters", "Night Radio", "Brand New Comedy"]);
  assert.deepEqual(await list("q=carla&sort=newest"), ["Android City", "Red Orbit", "Far Station"]);
  assert.deepEqual(await list("q=%25"), []);
  // A few excellent votes do not beat thousands of good ones.
  assert.equal((await list("sort=rating"))[0], "The Long Wormhole");
  for (const bad of ["list=x", "genre=x", "source=airing", "followed=by:eve", "progress=x", "sort=x", "page=0", `q=${"a".repeat(101)}`]) {
    assert.equal((await alice(`/api/series?${bad}`)).status, 400, bad);
  }
});

test("one series has its details, also before the background update reached it", async (t) => {
  const { alice, server } = await startApp(t);
  server.database.exec("UPDATE series SET details_at = NULL, last_season = NULL WHERE id = 2; DELETE FROM series_features WHERE series_id = 2");
  const { show } = (await alice("/api/series/2")).body;
  assert.deepEqual(show.creators, ["Carla Sagan"]);
  assert.deepEqual(show.genres, ["Crime", "Sci-Fi & Fantasy"]);
  assert.deepEqual(show.sources, ["netflix"]);
  // No specials, and only what has aired.
  assert.deepEqual(show.seasons, [{ season: 1, episodes: 10 }, { season: 2, episodes: 8 }, { season: 3, episodes: 2 }]);
  assert.deepEqual([show.nextSeason, show.nextEpisode, show.nextDate], [3, 3, "2026-12-18"]);
  // Absolute numbers become a place in the season; "airing" is not a service.
  const voyage = (await alice("/api/series/10")).body.show;
  assert.deepEqual(voyage.seasons.at(-1), { season: 2, episodes: 3 });
  assert.equal(voyage.nextEpisode, 4);
  assert.deepEqual(voyage.sources, []);
  assert.equal((await alice("/api/series/12345")).status, 404);
});

test("progress: start, jump to an episode, next one, finish", async (t) => {
  const { alice } = await startApp(t);
  let { show } = (await follow(alice, 2, { status: "watching" })).body;
  assert.deepEqual({ ...show.follows[0], comment: undefined }, {
    person: "user1", status: "watching", season: 1, episode: 0, together: false, rating: null, comment: undefined,
    addedBy: "user1", unseen: 20, next: { season: 1, episode: 1 }, tone: null
  });
  ({ show } = (await follow(alice, 2, { status: "watching", season: 1, episode: 9 })).body);
  assert.equal(show.follows[0].unseen, 11);
  assert.deepEqual(places(await next(alice, 2)), [["user1", "watching", 1, 10]]);
  ({ show } = (await next(alice, 2)).body);
  assert.deepEqual([show.follows[0].season, show.follows[0].episode, show.follows[0].unseen], [2, 1, 9]);
  // Still running: up to date, not finished.
  await follow(alice, 2, { status: "watching", season: 3, episode: 1 });
  ({ show } = (await next(alice, 2)).body);
  assert.deepEqual([show.follows[0].status, show.follows[0].unseen, show.follows[0].next], ["watching", 0, null]);
  assert.equal((await next(alice, 2)).status, 409);
  // The last episode of a series that ended finishes it.
  await follow(alice, 1, { status: "watching", season: 2, episode: 3 });
  assert.deepEqual(places(await next(alice, 1)), [["user1", "finished", 2, 4]]);
  assert.deepEqual(places(await follow(alice, 3, { status: "finished" })), [["user1", "finished", 1, 8]]);
  assert.equal((await remove(alice, 3)).body.show.follows.length, 0);
});

test("new episodes show up after the daily update, also for a finished series", async (t) => {
  const app = await startApp(t);
  const { alice, fake, server, clock } = app;
  await follow(alice, 2, { status: "finished" });
  const fresh = async () => titles(await alice("/api/series?followed=by:user1&progress=new"));
  assert.deepEqual(await fresh(), []);
  fake.aired[2] = [3, 3];
  clock.now = new Date(clock.now.getTime() + 86400000);
  server.sync.start();
  await server.sync.idle();
  assert.deepEqual(await fresh(), ["Android City"]);
  assert.match(server.metrics(), /^homelab_series_with_new_episodes 1$/m);
  // Somebody who stopped is not told about them.
  await follow(alice, 2, { status: "stopped" });
  assert.deepEqual(await fresh(), []);
});

test("each person has their own progress, and the lists filter by it", async (t) => {
  const { alice, bob, base } = await startApp(t);
  await follow(alice, 1, { status: "finished" });
  await follow(bob, 1, { status: "watching", season: 1, episode: 2 });
  await follow(bob, 4, { status: "stopped" });
  assert.deepEqual(places(await bob("/api/series/1")), [["user1", "finished", 2, 4], ["user2", "watching", 1, 2]]);
  assert.deepEqual(places(await next(bob, 1)), [["user1", "finished", 2, 4], ["user2", "watching", 1, 3]]);
  const list = async (query) => titles(await alice(`/api/series?sort=title&${query}`));
  assert.deepEqual(await list("followed=everyone"), ["Far Station"]);
  assert.deepEqual(await list("followed=someone"), ["Far Station", "Signal"]);
  assert.deepEqual(await list("followed=someone&progress=stopped"), ["Signal"]);
  assert.deepEqual(await list("followed=by:user2&progress=watching"), ["Far Station"]);
  assert.deepEqual(await list("followed=everyone&progress=finished"), []);
  assert.equal((await list("followed=not:user1")).includes("Signal"), true);
  assert.equal((await list("followed=nobody")).length, 8);
  // New episodes come first, then the latest change.
  assert.deepEqual(titles(await alice("/api/series?followed=someone&sort=followed")), ["Far Station", "Signal"]);

  // Somebody else only looks.
  const carol = as(base, personal("admin", "carol"));
  assert.equal((await carol("/api/me")).body.user.person, null);
  assert.equal((await carol("/api/series/1")).body.show.follows.length, 2);
  for (const answer of [await follow(carol, 1, { status: "finished" }), await next(carol, 1), await remove(carol, 1),
    await put(carol, 1, "review", { rating: 1 }), await put(carol, 1, "together", { together: true })]) {
    assert.equal(answer.status, 403);
  }
});

test("watching together: one moves both, after both agreed", async (t) => {
  const { alice, bob } = await startApp(t);
  const together = (call, id, value) => put(call, id, "together", { together: value });
  // bob has nothing yet: alice puts it on his list, and either of them moves both.
  await follow(alice, 2, { status: "watching", season: 1, episode: 1 });
  assert.deepEqual(places(await together(alice, 2, true)), [["user1", "watching", 1, 1], ["user2", "watching", 1, 1]]);
  assert.deepEqual(places(await next(alice, 2)), [["user1", "watching", 1, 2], ["user2", "watching", 1, 2]]);
  assert.deepEqual(places(await next(bob, 2)), [["user1", "watching", 1, 3], ["user2", "watching", 1, 3]]);
  // Ratings stay personal.
  const rated = (await put(alice, 2, "review", { rating: 5, comment: " Great " })).body.show.follows;
  assert.deepEqual(rated.map(({ rating, comment, tone }) => [rating, comment, tone]), [[5, "Great", "positive"], [null, "", null]]);
  // Who stops does not stop the other one.
  assert.deepEqual(places(await follow(bob, 2, { status: "stopped" })), [["user1", "watching", 1, 3], ["user2", "stopped", 1, 3]]);
  assert.deepEqual(places(await next(alice, 2)), [["user1", "watching", 1, 4], ["user2", "stopped", 1, 3]]);

  // bob already follows this one: alice can only ask, and he takes over her place when he accepts.
  await follow(bob, 5, { status: "watching", season: 2, episode: 1 });
  await follow(alice, 5, { status: "watching", season: 1, episode: 2 });
  await together(alice, 5, true);
  assert.deepEqual(places(await next(alice, 5)), [["user1", "watching", 1, 3], ["user2", "watching", 2, 1]]);
  assert.deepEqual(places(await together(bob, 5, true)), [["user1", "watching", 1, 3], ["user2", "watching", 1, 3]]);
  assert.deepEqual(places(await together(bob, 5, false)), [["user1", "watching", 1, 3], ["user2", "watching", 1, 3]]);
  assert.deepEqual(places(await next(bob, 5)), [["user1", "watching", 1, 3], ["user2", "watching", 1, 4]]);

  // Added to bob's list by mistake: alice takes it back, as long as he has not touched it.
  await follow(alice, 7, { status: "watching" });
  await together(alice, 7, true);
  assert.equal(places(await together(alice, 7, false)).length, 1);
  await together(alice, 7, true);
  await next(bob, 7);
  assert.equal(places(await together(alice, 7, false)).length, 2);
  // Off one's own list, the other one keeps theirs.
  assert.deepEqual(places(await remove(alice, 7)), [["user2", "watching", 1, 1]]);
});

test("each person changes their own name", async (t) => {
  const { alice, bob } = await startApp(t, { synced: false });
  const rename = (call, person, name) => call(`/api/people/${person}`, { method: "PUT", body: { name } });
  assert.deepEqual((await alice("/api/me")).body.people, [{ id: "user1", name: "User 1" }, { id: "user2", name: "User 2" }]);
  assert.equal((await rename(alice, "user2", "Eve")).status, 403);
  assert.deepEqual((await rename(bob, "user2", "  Sam   Lee ")).body.people[1], { id: "user2", name: "Sam Lee" });
  for (const name of ["", " ", "x".repeat(41), "<b>", 7]) assert.equal((await rename(bob, "user2", name)).status, 400);
});

test("bad input is refused", async (t) => {
  const { alice } = await startApp(t);
  for (const body of [{}, { status: "seen" }, { status: "watching", season: 1 }, { status: "watching", episode: 1 },
    { status: "watching", season: 9, episode: 1 }, { status: "watching", season: 0, episode: 1 }, { status: "watching", season: 3, episode: 3 },
    { status: "watching", season: 1, episode: -1 }, { status: "watching", season: 1, episode: 1.5 }, { status: "watching", season: "1", episode: 1 }]) {
    assert.equal((await follow(alice, 2, body)).status, 400, JSON.stringify(body));
  }
  for (const part of ["review", "together"]) assert.equal((await put(alice, 2, part, { together: true })).status, 409);
  assert.equal((await next(alice, 2)).status, 409);
  await follow(alice, 2, { status: "watching" });
  for (const body of [{ rating: 0 }, { rating: 6 }, { rating: 2.5 }, { rating: "4" }, { comment: "x".repeat(2001) }, { comment: 1 }]) {
    assert.equal((await put(alice, 2, "review", body)).status, 400, JSON.stringify(body).slice(0, 40));
  }
  assert.equal((await put(alice, 2, "together", { together: 1 })).status, 400);
  assert.equal((await follow(alice, 999, { status: "watching" })).status, 404);
  assert.equal((await alice("/api/series/2/next", { method: "PUT", body: {} })).status, 404);
  assert.equal((await alice("/api/series/2/next", { method: "POST", action: false })).status, 403);
});

test("the search on TMDB adds series the catalogue does not have, also without episodes", async (t) => {
  const { alice, fake, server } = await startApp(t);
  assert.deepEqual(titles(await alice("/api/series?q=gem")), []);
  assert.deepEqual(titles(await alice("/api/search", { method: "POST", body: { query: "gem" } })), ["Unknown Gem"]);
  assert.deepEqual((await alice("/api/series/50")).body.show.seasons, []);
  const { show } = (await follow(alice, 50, { status: "watching" })).body;
  assert.deepEqual([show.follows[0].season, show.follows[0].unseen, show.follows[0].next], [null, null, null]);
  assert.equal((await next(alice, 50)).status, 409);
  assert.equal((await follow(alice, 50, { status: "finished" })).status, 200);
  // Its first episode appears later: there is a place to start from.
  fake.seasons[50] = [6];
  fake.aired[50] = [1, 1];
  await server.sync.fetchDetails(50);
  const { follows: [mine] } = (await alice("/api/series/50")).body.show;
  assert.deepEqual([mine.season, mine.episode, mine.unseen], [1, 0, 1]);
  assert.equal((await alice("/api/search", { method: "POST", body: { query: " " } })).status, 400);
});

test("recommendations follow ratings and progress, and say why", async (t) => {
  const { alice, bob } = await startApp(t);
  const suggest = async (call, query = "") => (await call(`/api/recommendations?${query}`)).body;
  // Nothing on the list: best weighted rating first; series with few votes are left out.
  const cold = await suggest(alice);
  assert.equal(cold.basedOn, 0);
  assert.equal(cold.series[0].title, "The Long Wormhole");
  assert.equal(cold.series.some(({ title }) => title === "Obscure Thing"), false);

  await follow(alice, 1, { status: "finished" });
  await put(alice, 1, "review", { rating: 5, comment: "Loved the android" });
  await follow(alice, 6, { status: "stopped" }); // no rating: stopping says enough
  const mine = await suggest(alice);
  assert.deepEqual(mine.series.slice(0, 2).map(({ title }) => title).sort(), ["Android City", "Red Orbit"]);
  assert.equal(["Letters", "Brand New Comedy"].includes(mine.series.at(-1).title), true);
  assert.equal(mine.series[0].reasons[0].person, "user1");
  assert.equal(mine.series[0].reasons[0].liked, "Far Station");
  assert.equal(mine.series[0].reasons[0].shared.includes("Carla Sagan"), true);
  assert.equal(mine.series.some(({ id }) => id === 1), false);

  // For both: what one of them already has is out.
  await follow(bob, 5, { status: "finished" });
  const both = await suggest(bob, "for=everyone");
  assert.equal(both.basedOn, 3);
  assert.equal(both.series.some(({ id }) => [1, 5, 6].includes(id)), false);
  assert.deepEqual(titles({ body: await suggest(alice, "genre=10765&source=crave") }).sort(), ["Signal", "The Long Wormhole"]);
});

test("not interested: hidden from my suggestions and ours, not from theirs, and it can be undone", async (t) => {
  const { alice, bob, base } = await startApp(t);
  const has = async (call, audience) => (await call(`/api/recommendations?for=${audience}`)).body.series.some(({ id }) => id === 7);
  const dismiss = (call, id, method = "PUT") => call(`/api/series/${id}/dismissal`, { method });
  assert.deepEqual((await dismiss(alice, 7)).body, { dismissed: 1 });
  assert.deepEqual((await dismiss(alice, 7)).body, { dismissed: 1 });
  assert.deepEqual([await has(alice, "user1"), await has(alice, "everyone"), await has(alice, "user2")], [false, false, true]);
  assert.deepEqual(titles(await alice("/api/dismissals")), ["The Long Wormhole"]);
  assert.deepEqual(titles(await bob("/api/dismissals")), []);
  assert.equal((await bob("/api/recommendations")).body.dismissed, 0);
  // Still in the catalogue, and another person cannot undo it.
  assert.equal((await alice("/api/series?q=wormhole")).body.total, 1);
  await dismiss(bob, 7, "DELETE");
  assert.equal(await has(alice, "user1"), false);
  assert.deepEqual((await dismiss(alice, 7, "DELETE")).body, { dismissed: 0 });
  assert.equal(await has(alice, "user1"), true);
  assert.equal((await dismiss(alice, 12345)).status, 404);
  assert.equal((await alice("/api/series/7/dismissal", { method: "PUT", action: false })).status, 403);
  assert.equal((await dismiss(as(base, personal("member", "carol")), 7)).status, 403);
});

test("recommendations: what was watched recently counts more", async (t) => {
  const { alice, clock } = await startApp(t);
  const first = async () => titles(await alice("/api/recommendations")).find((title) => ["Red Orbit", "Night Radio"].includes(title));
  const love = async (id) => {
    await follow(alice, id, { status: "finished" });
    await put(alice, id, "review", { rating: 5 });
  };
  const now = clock.now;
  clock.now = new Date("2018-01-01T12:00:00.000Z");
  await love(1);
  clock.now = now;
  await love(5);
  assert.equal(await first(), "Night Radio");
  await remove(alice, 5);
  await love(1);
  assert.equal(await first(), "Red Orbit");
});

test("recommendations: one creator does not fill the list", () => {
  const database = createDatabase(":memory:");
  const show = database.prepare(`
    INSERT INTO series (id, title, original_title, poster, vote_average, vote_count, updated_at) VALUES (?, ?, ?, '/p.jpg', ?, 5000, '2026-12-13')`);
  const creator = database.prepare("INSERT INTO series_features VALUES (?, 'creator', 0, ?)");
  for (let id = 1; id <= 10; id += 1) {
    show.run(id, `Series ${id}`, `Series ${id}`, 9 - id / 10);
    creator.run(id, id <= 6 ? "Prolific" : `Creator ${id}`);
  }
  const ids = recommend(database, { people: ["user1"], limit: 6 }).map(({ id }) => id);
  database.close();
  assert.equal(ids[0], 1);
  assert.equal(ids.length, 6);
  assert.equal(ids.filter((id) => id <= 6).length < 5, true, String(ids));
});

test("posters come through the app, only for known series, once", async (t) => {
  const { base, fake } = await startApp(t);
  const images = () => fake.calls.filter(({ url }) => url.hostname === "image.tmdb.org").length;
  for (let round = 0; round < 2; round += 1) {
    const response = await fetch(`${base}/posters/poster0001.jpg`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "image/jpeg");
    assert.equal((await response.arrayBuffer()).byteLength, 3);
  }
  assert.equal(images(), 1);
  for (const name of ["poster9999.jpg", "..%2Fseries.sqlite", "x"]) {
    assert.equal((await fetch(`${base}/posters/${name}`)).status, 404);
  }
  assert.equal(images(), 1);
});

test("static files have a CSP and answer 304", async (t) => {
  const { base } = await startApp(t, { synced: false });
  for (const path of ["/", "/app.js", "/styles.css", "/tmdb.svg"]) {
    const first = await fetch(`${base}${path}`);
    assert.equal(first.status, 200);
    assert.match(first.headers.get("content-security-policy"), /default-src 'self'/);
    const again = await fetch(`${base}${path}`, { headers: { "If-None-Match": first.headers.get("etag") } });
    assert.equal(again.status, 304);
  }
  assert.equal((await fetch(`${base}/package.json`)).status, 404);
});

test("the page can be installed: its icon, manifest and images resolve", async (t) => {
  const { base } = await startApp(t, { synced: false });
  const page = await (await fetch(`${base}/`)).text();
  const linked = [...page.matchAll(/<link rel="(?:icon|apple-touch-icon|manifest)" href="([^"]+)"/g)].map((match) => match[1]);
  assert.equal(linked.length, 3);
  const manifest = await (await fetch(`${base}/manifest.webmanifest`)).json();
  for (const path of [...linked, ...manifest.icons.map((icon) => icon.src)]) {
    const response = await fetch(`${base}${path}`);
    assert.equal(response.status, 200, path);
    assert.match(response.headers.get("content-type"), /^(image\/|application\/manifest\+json)/, path);
    await response.arrayBuffer();
  }
});
