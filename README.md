# Movie Explorer (OpenSearch POC)

<<<<<<< groq
React + TypeScript client, Node/Express + TypeScript API, backed by Elasticsearch. Indexes up to 100,000 real
movies (and their actor/actress/director/writer/producer credits) from IMDb's official non-commercial datasets,
with basic server-side search, inline score editing, and adding new movies by pasting an IMDb URL.
=======
React + TypeScript client and Node/Express + TypeScript API, backed by OpenSearch.

It indexes about 1000 real movies, and their cast, from IMDb's official non-commercial datasets. Features:
- Server-side keyword search that also matches by sound and across scripts (Latin, Hebrew, Arabic,
  Cyrillic). See [docs/phonetic-search.md](docs/phonetic-search.md).
- An "Ask AI" chat panel.
- Inline score editing.
- Adding new movies by pasting an IMDb URL.

Production runs on **AWS OpenSearch Service**. Local development runs OpenSearch in Docker, with the same plugins.
>>>>>>> phonetic

## Prerequisites

- Node.js 18+ and npm
- Docker Desktop (for OpenSearch + OpenSearch Dashboards)

## 1. Start OpenSearch

```
docker compose build
docker compose up -d
```

This starts OpenSearch 2.19.2 on `http://localhost:9200` and OpenSearch Dashboards on `http://localhost:5601`.
It runs single-node with no auth, for local development only.

The image is built from `opensearch/Dockerfile`, which installs the `analysis-icu` and `analysis-phonetic`
plugins that phonetic search needs. To confirm they're installed:

```
curl http://localhost:9200/_cat/plugins
```

## 2. Install dependencies

```
npm run install:all
```

(or `npm install` inside `server/` and `client/` separately)

Copy the env files if you want to override defaults:

```
copy server\.env.example server\.env
copy client\.env.example client\.env
```

Server variables:
- `OPENSEARCH_NODE`: default `http://localhost:9200`. The old `ES_NODE` name still works as a fallback.
- `OPENSEARCH_AWS_REGION`: leave empty locally. On AWS OpenSearch Service, set it to the domain's region (and
  `OPENSEARCH_NODE` to the domain endpoint). Requests are then SigV4-signed with the default AWS credential
  chain.
- `ANTHROPIC_API_KEY`: required for Ask AI.

## 3. Seed the data (one-time)

From `server/`:

```
cd server
npm run seed
```

This runs three steps:

<<<<<<< groq
1. `seed:download` — downloads IMDb's public dataset files (`title.basics`, `title.ratings`, `title.principals`,
   `name.basics`) from `datasets.imdbws.com` into `server/data/.cache/`. **`title.principals.tsv.gz` is a few
   hundred MB** — this step can take several minutes depending on your connection, and re-runs are skipped if
   the files already exist.
2. `seed:build` — streams those files (never loading the multi-GB ones fully into memory), picks the top
   100,000 most-voted real movies, pulls up to 15 top-billed credits per movie across
   actor/actress/director/writer/producer roles, and writes `server/data/seed-movies.json` +
   `server/data/seed-actors.json`. This is the slowest step — it does two full linear scans of the large
   `title.principals.tsv.gz`/`name.basics.tsv.gz` files (tens of millions of rows each), so expect several
   minutes regardless of the movie count.
3. `seed:index` — creates the `titles`/`people` Elasticsearch indices (if missing) and bulk-indexes both files.
=======
1. `seed:download` downloads IMDb's public dataset files (`title.basics`, `title.ratings`,
   `title.principals`, `name.basics`) from `datasets.imdbws.com` into `server/data/.cache/`.
   **`title.principals.tsv.gz` is a few hundred MB**, so this can take several minutes depending on your
   connection. Files that already exist are skipped on re-runs.
2. `seed:build` streams those files, picks the ~1000 most-voted real movies, pulls their top-billed cast, and
   writes `server/data/seed-movies.json` and `server/data/seed-actors.json`. It also takes a few minutes, since
   it scans the full dataset files.
3. `seed:index` creates the versioned indices `movies_v2` / `actors_v2` with the aliases `movies` / `actors`
   (if missing), then bulk-indexes both files.
>>>>>>> phonetic

IMDb's bulk datasets don't include plot summaries, so seeded movies get a short auto-generated description.
Movies added later via "Add Movie" (by pasting an IMDb URL) get their real plot description scraped from that
page instead.

## 4. Run the app

From the repo root:

```
npm run dev
```

This runs the API on `http://localhost:4000` and the client on `http://localhost:5173`. (Or run
`npm run dev` inside `server/` and `client/` in separate terminals.)

## Search

The search bars combine three layers in one query, strongest first:

| Layer | Example |
|---|---|
| Accent- and script-insensitive exact words | "leon" → Léon |
| Fuzzy, for typos | "Inceptoin" → Inception |
| Phonetic (Double Metaphone), for sound-alikes and other scripts | "Shwarzeneger", "טיטניק", "Титаник" → Schwarzenegger, Titanic |

The Movies search also matches **cast names**, so an actor's name finds their films. When a search returns
fewer than 3 results, an **"Ask AI about '…'"** button pre-fills the AI panel. It only sends when you click Ask.

How it works, what it can't do yet (e.g. translated titles) and the proposed next steps are in
[docs/phonetic-search.md](docs/phonetic-search.md).

## Migrating an existing deployment (pre-phonetic indices)

Older deployments have plain `movies` / `actors` indices without the phonetic sub-fields. The server still works
against them, with the old search behaviour, and logs a warning on startup. To migrate with no downtime, from
`server/`:

```
npm run migrate:v2 -- --dry-run     # build + verify movies_v2/actors_v2, no switch
npm run migrate:v2                  # write-block, reindex, verify, clone to *_v1, atomic alias swap
npm run migrate:v2 -- --rollback    # point the aliases back to *_v1
```

- The script refuses to run without the two plugins, or without a successful snapshot from the last 24 hours.
  Locally, where there is no snapshot repository, add `--skip-snapshot-check`.
- Adding or editing movies is blocked for the few seconds the reindex takes.
- Delete `movies_v1` / `actors_v1` once you're confident.

Details are in [docs/phonetic-search.md](docs/phonetic-search.md#migration-npm-run-migratev2-serversrcscriptsmigratev2ts).

## API

- `GET /api/movies?q=&page=&size=` searches movies by title, cast name, description and genres (folded, fuzzy
  and phonetic).
- `GET /api/movies/:id`
<<<<<<< groq
- `POST /api/movies { imdbUrl }` — scrape an IMDb title page and index it (creates linked actors as needed)
- `PATCH /api/movies/:id { score, description?, title? }` — edit a movie
- `GET /api/actors?q=&movieId=&page=&size=` — search people by name, or list an entire movie's credits via `movieId`
- `GET /api/actors/:id` — includes `filmography`, each entry tagged with its role
  (`actor`/`actress`/`director`/`writer`/`producer`)
- `POST /api/chat { question }` — AI chat search (SSE); see [docs/ai-chat-search.md](docs/ai-chat-search.md).
  Requires `GROQ_API_KEY` in `server/.env` (free key at [console.groq.com](https://console.groq.com)).
=======
- `POST /api/movies { imdbUrl }` scrapes an IMDb title page and indexes it, creating linked actors as needed.
- `PATCH /api/movies/:id { score, description?, title? }` edits a movie.
- `GET /api/actors?q=&movieId=&page=&size=` searches actors by name (folded, fuzzy and phonetic), or lists an
  entire movie's cast via `movieId`.
- `GET /api/actors/:id`
- `POST /api/chat { question }` is the AI chat search (SSE); see [docs/ai-chat-search.md](docs/ai-chat-search.md).
  It requires `ANTHROPIC_API_KEY` in `server/.env`.
>>>>>>> phonetic

## Notes

- Actor cast data scraped from a single IMDb page (via "Add Movie") only has names, not IMDb's stable actor IDs
  (`nconst`). Those actors are matched or created by exact name.
- Local OpenSearch runs without the security plugin. That's fine for local use only; production uses AWS
  OpenSearch Service with IAM/SigV4.
