# elastic-poc — Movie Explorer

A demo app: React + TypeScript client, Node/Express + TypeScript API, OpenSearch as the datastore. It indexes
about 1000 real movies (and cast) from IMDb's official bulk datasets. Features:
- server-side search that matches by sound and across scripts,
- an "Ask AI" panel backed by Claude,
- inline score editing,
- adding new movies by pasting an IMDb URL.

Production is **AWS OpenSearch Service**.

Related docs:
- [README.md](../README.md): setup and run steps.
- [PLAN.md](PLAN.md): the original design plan. Still accurate for movies, actors and scraping, but it predates
  Ask AI, the move to OpenSearch and phonetic search.
- [ai-chat-search.md](ai-chat-search.md): the Ask AI feature.
- [phonetic-search.md](phonetic-search.md): phonetic search, including analyzers, query layers, the versioned
  indices and migration, and known limitations.

## Layout

```
elastic-poc/
  docker-compose.yml   # OpenSearch 2.19.2 (+ ICU/phonetic plugins) + Dashboards, no auth, localhost:9200 / :5601
  opensearch/          # Dockerfile for the local OpenSearch image with the analysis plugins
  server/              # Express + TypeScript API
  client/              # React + TypeScript client (Vite)
```

Two independent npm projects (`server/`, `client/`); a root `package.json` runs both together (`npm run dev`
at the repo root, via `concurrently`).

## Server (`server/`)

- `src/index.ts` → `app.ts`: bootstraps Express, calls `ensureIndices()` before listening.
- `src/es/`:
  - `client.ts`: the singleton `@opensearch-project/opensearch` client, SigV4-signed when
    `OPENSEARCH_AWS_REGION` is set. Also the helpers `searchDocs<T>()` and `getDoc<T>()`, which unwrap the
    OpenSearch `{ body }` responses. Use them rather than calling `esClient.search` directly.
  - `indices.ts`: the analyzers (`folded`, `phonetic_any`), mappings, and `ensureIndices()`.
    - `title`, `cast.name` and `name` have `.keyword`, `.folded` and `.phonetic` sub-fields.
    - `movies`/`actors` are **aliases** pointing at versioned indices (`movies_v2`).
    - Nested `cast`/`movies` fields denormalize the relationship in both directions, since OpenSearch has no
      joins.
  - `textQuery.ts`: `buildTextQuery()`, the three-layer folded/fuzzy/phonetic `bool.should` used by both
    searches.
- `src/services/`:
  - `movies.service.ts`, `actors.service.ts` — search/get/create/patch against ES.
  - `imdbScrape.service.ts` — given an IMDb title URL, fetches the page and parses its embedded
    `<script type="application/ld+json">` block (far more stable than scraping DOM/CSS classes) for
    title/description/rating/genres/actor names.
  - `chat.service.ts` + `moviesContext.service.ts` — the **Ask AI** feature (added after the original plan):
    streams a Claude answer (via `@anthropic-ai/sdk`, model from `ANTHROPIC_MODEL`) grounded only in the
    current movie data. `moviesContext.service.ts` builds/caches a JSON context block from ES (5 min TTL,
    invalidated on movie create/update) and Claude is instructed to cite only movies/actors from that block,
    reporting citations via a forced tool call (`answer`) so the UI can render clickable reference chips.
    **Note:** `MAX_MOVIES` in `moviesContext.service.ts` is currently hardcoded to 20 (not the full 1000) —
    left that way mid-change to cheaply smoke-test the Anthropic key/billing; bump it back up before relying
    on Ask AI for real answers across the whole catalog.
- `src/controllers/` + `src/routes/`: `movies`, `actors`, `chat` — thin REST/SSE layer over the services.
- `src/scripts/seed/`: one-time seed pipeline (`npm run seed`, from `server/`):
  1. `download.ts` — downloads IMDb's public dataset files into `data/.cache/` (skips existing files).
  2. `buildSeed.ts` — streams those files (never loads them fully into memory), picks the ~1000 most-voted
     real movies, pulls their top-billed cast, writes `data/seed-movies.json` + `data/seed-actors.json`.
     IMDb's bulk data has no plot text, so seed movies get a short templated `description`.
  3. `indexSeed.ts` — `ensureIndices()` then bulk-indexes both JSON files.
  Run `seed:download`/`seed:build`/`seed:index` individually if you need to redo one step (e.g. re-run
  `seed:index` if it fails because OpenSearch was still starting — the container needs a beat after
  `docker compose up` before it accepts connections).
- `src/scripts/migrate/v2.ts` (`npm run migrate:v2`): moves pre-v2 deployments (concrete `movies`/`actors`
  indices) to the versioned + alias layout. Flags:
  - `--dry-run`: create and verify `*_v2` without swapping.
  - `--rollback`: point the aliases back to the `*_v1` copy.
  - `--skip-snapshot-check`: skip the snapshot check, for local use.

### API surface

- `GET /api/movies?q=&page=&size=` — search (title + nested cast name: folded/fuzzy/phonetic; description/genres: fuzzy)
- `GET /api/movies/:id`
- `POST /api/movies { imdbUrl }` — scrape + index a new movie, upserting cast (actors matched/created by exact
  name, since scraped data has no stable IMDb `nconst`)
- `PATCH /api/movies/:id { score, description?, title? }`
- `GET /api/actors?q=&movieId=&page=&size=` — name search, or full cast of one movie via `movieId`
- `GET /api/actors/:id`
- `POST /api/chat { question }` — SSE stream (`token`/`final`/`error` events) for the Ask AI panel

## Client (`client/`)

React Router pages: `MoviesPage` (search + grid + the `AiSearchPanel` "Ask AI" toggle, plus an "Ask AI about
'…'" handoff when a search returns < 3 results — pre-fills `initialQuestion`, never auto-submits), `MovieDetailPage`
(cast, inline `ScoreEditor`), `AddMoviePage` (paste-IMDb-URL form), `ActorsPage` (search by name or by movie
via typeahead), `ActorDetailPage`. `api/` holds typed fetch wrappers (`client.ts` reads `VITE_API_URL`,
default `http://localhost:4000`); `api/chat.ts` handles the SSE stream for Ask AI. Styling is plain CSS
(`index.css`) — no UI framework.

## Conventions worth preserving

- Movies/actors are denormalized in both directions in ES (movie docs carry `cast`, actor docs carry
  `movies`) specifically to support "search actors by movie" and "show cast on a movie" without joins. Keep
  both sides in sync when adding new write paths (see `upsertActorForMovie` in `actors.service.ts`).
- **Always read and write through the aliases** `MOVIES_INDEX` / `ACTORS_INDEX`, never through `*_vN`.
- **A mapping or analyzer change needs a new index version.** Bump `INDEX_VERSION`, write a migration in the
  style of `migrate/v2.ts`, and swap the alias. Analyzers cannot be added to an existing field.
- **Never put `fuzziness` on a `.phonetic` field.** Edit distance over sound codes matches almost anything.
- Any code path that changes movie data must call `invalidateMoviesContext()` (see `movies.service.ts`) so
  Ask AI doesn't answer from a stale cached context.
- `server/.env` and `client/.env` are gitignored; `.env.example` in each documents the required vars
  (`ANTHROPIC_API_KEY` is required for Ask AI to work).
