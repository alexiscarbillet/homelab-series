# homelab-series

TV series for a household: where each person is, which new episodes are out, what to watch next.
The same idea as [homelab-movies](https://github.com/alexiscarbillet/homelab-movies), with seasons
and episodes. Plain Node 24, SQLite, no framework.

## What it does

- **My list**: the series of one person or both, those with new episodes first. One button marks
  the next episode as watched. Filters: new episodes, watching, finished, stopped.
- **Discover**: all series, on air this week, new (last 6 months) and classics (20 years or older,
  well rated), by category, by service (Netflix, Crave, Prime Video, Disney+), and by who has them
  on their list. A title the catalogue does not have can be searched on TMDB.
- **Suggestions**: for one person or for both, with the reason.

A person is watching, has finished or has stopped a series, at a season and episode, with a rating
from 1 to 5 stars and a comment. A finished series comes back under "New episodes" when there are
more of them. The last episode of a series that has ended marks it as finished.

## Two people

They are "User 1" and "User 2" until they change their name with the button in the header. The
names are stored in SQLite, not in the code. `PEOPLE` links them to certificates. Each person
changes only their own progress, rating, comment and name; the server checks it. Anybody else with
a certificate can only look.

Two people who **watch a series together** share their progress: when one marks an episode, both
move. If the other person does not have the series yet, it goes on their list. If they do, they
have to accept first, and then take over the place of the one who asked. Either can go on alone at
any time, and stopping a series only stops it for oneself. Ratings are never shared.

## Suggestions

Point scoring, no trained model (`src/recommend.js`). Every series on a list gives points, for or
against, to its creators, cast, keywords, genres and decade; other series collect the points of
what they share with it. Rare things count more than common ones. Without a rating, finishing a
series counts a little for it and stopping counts against it. A word list in English and French
(`src/sentiment.js`) reads the tone of the comment: it moves the rating by up to half a star, and a
name or theme mentioned in the comment counts double. For two people, the less happy one counts as
much as the average.

Recent series count more: one last touched two years ago counts half as much as one watched today,
and never less than a third. A creator or main actor already in the list moves the next series with
the same person down, so that one name does not fill it. **Not interested** hides a series from the
person's own suggestions and from the ones for both; it changes nothing for the other person, and
the list at the top of the suggestions brings it back.

## Series data

Titles, episodes, ratings and posters come from [TMDB](https://www.themoviedb.org), streaming
availability from [JustWatch](https://www.justwatch.com) through TMDB. This product uses the TMDB
API but is not endorsed or certified by TMDB. Their terms to keep in mind when changing the code:
non-commercial use, the notice and logo stay on the page, nothing cached for more than 6 months, no
use of the data for machine learning.

The app updates the lists once a day (`src/sync.js`), and the episodes of every series on a list.
The details of the others load little by little, and again after 5 months. News and talk shows are
left out of the lists; the search finds them. Reality shows get few votes on TMDB, so those on the
four services are listed whatever their number of votes. Specials (season 0) are not counted.

## Run it

```sh
npm ci
TMDB_TOKEN=... DEV_IDENTITY=admin:alice PEOPLE=alice,bob npm start   # http://localhost:8080
npm test                                                             # no network, no token
```

| Variable | Meaning |
| --- | --- |
| `TMDB_TOKEN` | TMDB "API Read Access Token". Without it the app runs but the catalogue is not updated. |
| `PEOPLE` | Certificate names of user 1 and user 2, in that order: `alice,bob` |
| `DB_PATH` | SQLite file (`data/series.sqlite`) |
| `POSTER_CACHE_DIR` | Poster cache, up to 400 MB and 5 months per poster; can be deleted at any time |
| `METRICS_PORT` | Serve `/metrics` on its own port |
| `IDENTITY_REQUIRED`, `DEV_IDENTITY` | Sign-in by certificate, see `src/identity.js` |

`src/identity.js` and `tracing.mjs` are the same files in every homelab app: change them everywhere.
