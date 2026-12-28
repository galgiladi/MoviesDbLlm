# Movie Explorer (OpenSearch POC)

React + TypeScript client and Node/Express + TypeScript API, backed by OpenSearch.

It indexes up to 100,000 real movies, with their actor/actress/director/writer/producer credits, from IMDb's
official non-commercial datasets. Features:
- Server-side keyword search that also matches by sound and across scripts (Latin, Hebrew, Arabic,
  Cyrillic). See [docs/phonetic-search.md](docs/phonetic-search.md).
- An "Ask AI" chat panel, backed by Groq. See [docs/ai-chat-search.md](docs/ai-chat-search.md).
- Inline score editing.
- Adding new movies by pasting an IMDb URL.
- An [MCP server](#mcp-server), so AI assistants and approved sites can query the catalogue.

Production runs on **AWS OpenSearch Service**. Local development runs OpenSearch in Docker, with the same plugins.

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
- `GROQ_API_KEY`: required for Ask AI (free key at [console.groq.com](https://console.groq.com)).
- `TMDB_API_KEY`: only for `npm run enrich:plots`.
- `MCP_*`: settings for the remote [MCP server](#mcp-server), all optional.

## 3. Seed the data (one-time)

From `server/`:

```
cd server
npm run seed
```

This runs three steps:

1. `seed:download` downloads IMDb's public dataset files (`title.basics`, `title.ratings`,
   `title.principals`, `name.basics`) from `datasets.imdbws.com` into `server/data/.cache/`.
   **`title.principals.tsv.gz` is several hundred MB**, so this can take several minutes depending on your
   connection. Files that already exist are skipped on re-runs.
2. `seed:build` streams those files, picks the 100,000 most-voted real movies, pulls up to 15 top-billed credits
   for each, and writes `server/data/seed-movies.json` and `server/data/seed-actors.json`. It is the slowest
   step, since it scans the full dataset files whatever the movie count.
3. `seed:index` creates the versioned indices `titles_v2` / `people_v2` with the aliases `titles` / `people`
   (if missing), then bulk-indexes both files.

IMDb's bulk datasets don't include plot summaries, so seeded movies get a short auto-generated description.
Movies added later via "Add Movie" (by pasting an IMDb URL) get their real plot description scraped from that
page instead.

Optionally, from `server/`, fetch real plots and make them searchable by meaning. Both can be stopped and re-run:

```
npm run enrich:plots         # plot summaries and posters from TMDb (needs TMDB_API_KEY)
npm run enrich:embeddings    # local embeddings of those plots, no key needed
```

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

## Migrating an existing deployment

Older deployments have `movies` / `actors` indices that store only the cast. This version reads `titles` /
`people` instead, so it shows no movies until you migrate or re-seed. From `server/`:

```
npm run migrate:v2 -- --dry-run     # build + verify titles_v2/people_v2, not live
npm run migrate:v2                  # copy, verify, go live
npm run migrate:v2 -- --rollback    # make the old indices writable again
```

- Run it **before** deploying this version, then deploy straight away. The old version keeps serving reads in
  between, but adding and editing movies fails because the old indices are write-blocked.
- It needs the ICU, phonetic and k-NN plugins, and a successful snapshot from the last 24 hours. Locally, where
  there is no snapshot repository, add `--skip-snapshot-check`.
- The old data doesn't record roles, so every migrated credit is an `actor`. Only re-seeding adds directors,
  writers and producers.
- The old indices are kept. Delete them yourself once you're confident.

Details are in [docs/phonetic-search.md](docs/phonetic-search.md#migration-npm-run-migratev2-serversrcscriptsmigratev2ts).

## API

- `GET /api/movies?q=&page=&size=` searches movies by title, cast name, description and genres (folded, fuzzy
  and phonetic).
- `GET /api/movies/:id`
- `POST /api/movies { imdbUrl }` scrapes an IMDb title page and indexes it, creating linked actors as needed.
- `PATCH /api/movies/:id { score, description?, title? }` edits a movie.
- `GET /api/actors?q=&movieId=&page=&size=` searches people by name (folded, fuzzy and phonetic), or lists an
  entire movie's credits via `movieId`.
- `GET /api/actors/:id` includes `filmography`, each entry tagged with its role
  (`actor`/`actress`/`director`/`writer`/`producer`).
- `POST /api/chat { question }` is the AI chat search (SSE); see [docs/ai-chat-search.md](docs/ai-chat-search.md).
  It requires `GROQ_API_KEY` in `server/.env`.

This API has no login and can change data, so keep it private. To give others access, use the MCP server.

## MCP server

Read-only tools for AI assistants and other sites: `search_movies`, `discover_movies`, `get_movie`,
`search_people`, `get_person`, `movie_statistics`, and `ask_movies` for plain-language questions (needs
`GROQ_API_KEY`). Build it first, from `server/`:

```
npm run build
```

**On this machine**, add it to Claude Code. No key is needed:

```
claude mcp add movie-explorer -- node <full path to repo>/server/dist/mcp/stdio.js
```

**Over HTTP**, callers need an API key:

```
npm run mcp:keys -- create my-site 90    # name, days valid; prints the key once
npm run mcp:keys -- list
npm run mcp:keys -- revoke my-site       # takes effect immediately
npm run mcp:http                         # http://127.0.0.1:4100/mcp
claude mcp add --transport http movies http://127.0.0.1:4100/mcp --header "Authorization: Bearer <key>"
```

> **Don't give keys to other people's sites yet.** IMDb allows this data for personal, non-commercial use only and
> forbids republishing it. TMDB forbids sublicensing its content. Get permission or a licence first, or switch to
> open data.

- Default limits per key are 60 requests a minute, 1,000 a day and 10 `ask_movies` a day, with 30 `ask_movies` a
  day across all keys. Change them with the `MCP_*` variables in `server/.env.example`.
- Counters are in memory: they reset on restart, and each running instance counts separately.
- To host it, put an HTTPS proxy in front of port 4100 only, and set `MCP_TRUST_PROXY_HOPS`. Never expose the
  main API port.

## Notes

- Actor cast data scraped from a single IMDb page (via "Add Movie") only has names, not IMDb's stable actor IDs
  (`nconst`). Those actors are matched or created by exact name.
- Local OpenSearch runs without the security plugin. That's fine for local use only; production uses AWS
  OpenSearch Service with IAM/SigV4.
