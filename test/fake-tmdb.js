// Stand-in for the TMDB API and its image server: answers from the list of series below.

const PEOPLE = { sagan: "Carla Sagan", lee: "Morgan Lee", hart: "Robin Hart" };

// id, title, first date, genres, creator, keywords, votes, average, providers (0 = airing),
// production, seasons (episodes of each), last aired [season, episode], next [season, episode, date]
const SERIES = [
  [1, "Far Station", "1999-01-10", [10765, 18], "sagan", ["space", "android"], 3000, 8.3, [337], "Ended", [3, 4], [2, 4]],
  [2, "Android City", "2015-03-02", [10765, 80], "sagan", ["android", "dystopia"], 2500, 8.0, [8], "Returning Series", [10, 8, 6], [3, 2], [3, 3, "2026-12-18"]],
  [3, "Red Orbit", "2012-05-30", [10765], "sagan", ["space", "android"], 900, 7.4, [337], "Canceled", [8], [1, 8]],
  [4, "Signal", "2016-11-10", [10765, 18], "lee", ["space", "language"], 1700, 7.6, [230], "Ended", [10], [1, 10]],
  [5, "Letters", "2018-12-18", [35, 18], "hart", ["bookshop", "email"], 450, 7.1, [8, 1796], "Ended", [6, 6], [2, 6]],
  [6, "Night Radio", "2021-06-24", [35], "hart", ["radio", "christmas"], 260, 7.0, [119], "Ended", [6], [1, 6]],
  [7, "The Long Wormhole", "2020-11-05", [10765, 18], "lee", ["space", "wormhole"], 9000, 8.9, [119, 230], "Returning Series", [9, 9], [2, 9]],
  [8, "Brand New Comedy", "2026-11-04", [35], "hart", ["christmas"], 60, 6.4, [0, 8], "Returning Series", [10], [1, 5], [1, 6, "2026-12-16"]],
  [9, "Obscure Thing", "2020-01-01", [18], "lee", ["bookshop"], 12, 9.9, [8], "Ended", [1], [1, 1]],
  // Episodes numbered from the very first one: season 2 is 6 to 10, and 8 has aired.
  [10, "Endless Voyage", "2000-01-01", [16], "lee", ["pirate"], 50, 7.5, [0], "Returning Series", [5, 5], [2, 8], [2, 9, "2026-12-20"]],
  [11, "Daily Talk", "2010-01-01", [10767], "lee", ["talk"], 500, 7.5, [0, 8], "Returning Series", [200], [1, 200]],
  [12, "Castle of Liars", "2023-10-02", [10764], "hart", ["competition"], 2, 6.5, [230], "Returning Series", [10], [1, 10]]
];
export const GENRES = [
  { id: 10765, name: "Sci-Fi & Fantasy" }, { id: 18, name: "Drama" }, { id: 35, name: "Comedy" },
  { id: 80, name: "Crime" }, { id: 16, name: "Animation" }, { id: 10764, name: "Reality" },
  { id: 10767, name: "Talk" }
];
// Only TMDB's own search knows this one.
const HIDDEN = [50, "Unknown Gem", "2001-03-04", [18], "lee", ["chess"], 20, 7, [], "Planned", [], null];

function summary([id, name, date, genres, , , votes, average]) {
  return {
    id, name, original_name: name, overview: `About ${name}.`, first_air_date: date, original_language: "en",
    poster_path: `/poster${String(id).padStart(4, "0")}.jpg`, popularity: votes / 100, vote_average: average,
    vote_count: votes, genre_ids: genres, adult: false
  };
}

const episode = (place) => (place ? { season_number: place[0], episode_number: place[1], air_date: place[2] ?? "2026-12-11" } : null);

const json = (value, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });

// `broken` is a function(url) -> Response or undefined, to make some requests fail; `aired`
// changes the latest episode of a series ({ 2: [3, 4] }) and `seasons` its seasons.
export function createFakeTmdb() {
  const fake = { calls: [], broken: () => undefined, aired: {}, seasons: {} };
  fake.fetch = async (input, options = {}) => {
    const url = new URL(input);
    fake.calls.push({ url, options });
    const failure = fake.broken(url);
    if (failure) return failure;
    if (url.hostname === "image.tmdb.org") return new Response(new Uint8Array([1, 2, 3]));
    const params = url.searchParams;
    const path = url.pathname.replace("/3", "");
    const results = (shows) => json({ page: 1, total_pages: 1, results: shows.map(summary) });
    if (path === "/genre/tv/list") return json({ genres: GENRES });
    if (path === "/watch/providers/tv") {
      return json({ results: [
        { provider_id: 8, provider_name: "Netflix" }, { provider_id: 1796, provider_name: "Netflix Standard with Ads" },
        { provider_id: 230, provider_name: "Crave" }, { provider_id: 119, provider_name: "Amazon Prime Video" },
        { provider_id: 337, provider_name: "Disney Plus" }, { provider_id: 999, provider_name: "Other" }
      ] });
    }
    if (path === "/search/tv") {
      const text = params.get("query").toLowerCase();
      return results([...SERIES, HIDDEN].filter((show) => show[1].toLowerCase().includes(text)));
    }
    if (path === "/discover/tv") {
      if (params.has("air_date.gte")) return results(SERIES.filter((show) => show[8].includes(0)));
      const providers = params.get("with_watch_providers")?.split("|").map(Number);
      return results(SERIES.filter((show) => (!providers || show[8].some((id) => providers.includes(id))) &&
        (!params.has("with_genres") || show[3].includes(Number(params.get("with_genres")))) &&
        (!params.has("vote_count.gte") || show[6] >= Number(params.get("vote_count.gte")))));
    }
    const show = [...SERIES, HIDDEN].find(([id]) => path === `/tv/${id}`);
    if (!show) return json({ status_message: "not found" }, 404);
    const { genre_ids: ids, ...details } = summary(show);
    return json({
      ...details, status: show[9], genres: GENRES.filter(({ id }) => ids.includes(id)),
      seasons: [{ season_number: 0, episode_count: 3 }, ...(fake.seasons[show[0]] ?? show[10]).map((count, index) => ({ season_number: index + 1, episode_count: count }))],
      last_episode_to_air: episode(fake.aired[show[0]] ?? show[11]), next_episode_to_air: episode(show[12]),
      created_by: [{ name: PEOPLE[show[4]] }],
      credits: { cast: [{ name: `Star of ${show[1]}` }] },
      keywords: { results: show[5].map((name) => ({ name })) }
    });
  };
  return fake;
}
