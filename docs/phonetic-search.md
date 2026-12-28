# Phonetic & Multi-Script Keyword Search

Status: implemented locally. Not yet migrated on production, which is AWS OpenSearch Service.

## Context

The keyword search bars (Movies and Actors pages) used a plain `multi_match` with `fuzziness: 'AUTO'` and the
default `standard` analyzer. That caught small typos but had three gaps:
- It missed sound-alike spellings ("Shwarzeneger").
- It handled accents only through fuzziness.
- It returned nothing for queries typed in Hebrew, Arabic or Cyrillic. All indexed data is English, in Latin
  script.

This feature makes the **regular search bar** match:
- by sound (phonetic),
- regardless of accents, and
- across scripts (Latin, Hebrew, Arabic, Cyrillic).

Decisions:
- **Ask AI stays a separate feature.** It has its own search tools (see [ai-chat-search.md](ai-chat-search.md))
  and the model usually corrects misspellings and translates names before calling them. The two are linked only through an
  "Ask AI about '…'" button. It appears when keyword search finds fewer than 3 results, pre-fills the AI panel
  and never auto-submits.
- **Production is AWS OpenSearch Service.** Its `analysis-icu` and `analysis-phonetic` plugins come
  pre-installed. The server moved from `@elastic/elasticsearch`, which refuses to connect to OpenSearch, to
  `@opensearch-project/opensearch`. Local development runs OpenSearch so it matches production.
- **Everything runs in OpenSearch analyzers.** There is no application-side transliteration or phonetic code.

## How matching works

OpenSearch never compares raw strings. At index time each text field goes through an **analyzer**: a tokenizer
followed by token filters. The resulting tokens go into the inverted index. A query string goes through the
**same analyzer**, and a hit means the query tokens equal the stored tokens.

A **multi-field** analyzes one stored value several ways into separate sub-fields. `_source` is unchanged:

| Sub-field | Analyzer | Purpose |
|---|---|---|
| `title` / `name` | `standard` | Existing behaviour; used by the fuzzy layer |
| `.keyword` | none | Exact value (sorting, exact-name lookups) |
| `.folded` | `folded` | Ignores case, accents and script |
| `.phonetic` | `phonetic_any` | Matches by sound |

The fields that get these sub-fields are `titles.title`, `titles.credits.name` and `people.name`.

### Analyzer chains (`server/src/es/indices.ts`)

```
folded:        standard tokenizer → icu_transform "Any-Latin; Latin-ASCII" → icu_folding
phonetic_any:  standard tokenizer → icu_transform "Any-Latin; Latin-ASCII" → icu_folding
               → length(min 2) → phonetic(double_metaphone, max_code_len 4, replace: true)
```

- **icu_transform `Any-Latin; Latin-ASCII`:** converts any script to Latin letters. For example "טיטניק"
  becomes "tytnyq", "Титаник" becomes "titanik", and "تيتانيك" becomes "tytanyk".
- **icu_folding:** lowercases and strips accents, so "Léon" becomes "leon".
- **length(min 2):** drops one-letter tokens, which would make noisy phonetic codes.
- **Double Metaphone:** encodes a word by how it sounds, as described below.

### Double Metaphone in short

The encoder reads a word left to right and writes each sound as a consonant letter:
- Vowels are dropped, except at the start, where they are written as `A`.
- Letters that sound alike share one letter: C/K/Q/hard G → `K`, F/PH/V → `F`, S/Z → `S`.
- Some sounds have special letters: `X` = "sh"/"ch", `J` = soft G, `0` (zero) = "th".

"Double" means the encoder emits **two codes**, a primary and an alternate, for spellings that are ambiguous
between languages. Both are indexed at the same position, and a match on either one counts.

```
Schwarzenegger → XRSN (English reading) + XFRT (German reading: w→v→F, z→ts)
Shwarzeneger   → XRSN + XRTS
Titanic / טיטניק / Титаник / تيتانيك → TTNK
```

**`max_code_len` is 4, the algorithm's standard length.** With 6, real variants split apart: "Schwarzenegger"
encodes to `XRSNKR`, because "gg" is a hard G. "Shwarzeneger" encodes to `XRSNJR`, because "ge" is a soft G. The
beginning of a word carries most of its identity, and misspellings tend to happen in the middle and end. The
cost is more false positives: Jason **Schwartz**man shares `XRTS` with "Shwarzeneger".

## Query: one `bool.should`, ranked by confidence (`server/src/es/textQuery.ts`)

`buildTextQuery(q, fields)` combines three layers. A document matching several layers scores highest, and weaker
evidence can only add results, never outrank a strong match:

| Layer | Clause | Boost | Catches |
|---|---|---|---|
| Folded | `match` on `.folded`, `operator: and` | 3 | "leon" → Léon, exact words in another script |
| Fuzzy | `multi_match` with `fuzziness: AUTO`, `prefix_length: 1`, `operator: and` | 1 | Typos: "Inceptoin", "Gladiater" |
| Phonetic | `match` on `.phonetic`, `minimum_should_match: 2<75%` | 0.5 | Sound-alikes: "Shwarzeneger", "טיטניק" |

Rules:
- **Never apply fuzziness to the phonetic field.** Edit distance over sound codes matches almost anything.
- `prefix_length: 1` requires the first letter to match exactly, which cuts most fuzzy noise.
- Queries of one or two words need every word to match, in the fuzzy and phonetic layers too. Otherwise
  "Spider-Man" matches every title with "man". Longer queries need 75% in the phonetic layer.

**Movies search** (`movies.service.ts`) runs the three layers on `title` (with `description`/`genres` in the
fuzzy layer). It also runs them on **cast names** inside a `nested` query (`score_mode: max`, boost 0.6), so
"Shwarzeneger" finds his films. Only `actor`/`actress` credits count. A title
match has a higher weight than a cast match. The text score is then multiplied by popularity
(`log10(numVotes + 2)`), so a famous film beats an obscure one with a similar title.

**Actors search** (`actors.service.ts`) runs the three layers on `name`.

## Index layout: versioned indices behind aliases

The app reads and writes through the **aliases** `titles` and `people`, never through a concrete index name.
Each alias points at a versioned index (`titles` → `titles_v2`). A mapping change means:
1. create a new `_vN` index,
2. reindex into it,
3. swap the alias atomically.

There is no downtime and rollback is cheap.

On startup, `ensureIndices()` does nothing if the alias exists. Otherwise it creates `titles_v2` / `people_v2` with
the alias attached, and warns if it finds an older `movies` / `actors` index whose data still needs migrating.

## Migration: `npm run migrate:v2` (`server/src/scripts/migrate/v2.ts`)

The older layout (`movies`/`actors`) stores only the cast. The migration copies it into the current one.

```
npm run migrate:v2 -- --dry-run      # create + fill + verify *_v2, not live
npm run migrate:v2                   # full migration
npm run migrate:v2 -- --rollback     # make the old indices writable again
--skip-snapshot-check                # local only: no snapshot repository there
```

Per index (`movies` → `titles_v2`, then `actors` → `people_v2`):
1. **Pre-checks.** The ICU, phonetic and k-NN plugins are on every node, and a successful snapshot from the last 24
   hours exists.
2. **Create the `_v2` index** without the alias. An empty one, or one left by a dry run, is recreated. One that is
   live and has documents is never touched.
3. **Write-block the old index**, so a movie added after the copy is not silently lost.
4. **`_reindex` old → v2**, turning `cast` into `credits` and `movies` into `filmography`. The old data has no
   roles, so every credit becomes `actor`. Only re-seeding adds directors, writers and producers.
5. **Verify** equal document counts and a smoke query. On failure the write block is removed and nothing goes live.
6. **Attach the alias.** The old index stays, read-only, as the rollback copy.

**Production deploy order:**
1. Run `migrate:v2 -- --dry-run`, then `migrate:v2`. The old server keeps serving reads, but adding and editing
   movies fails from here until step 2.
2. Deploy the new server straight away.
3. Delete the old `movies`/`actors` indices after a few days.

**Rollback:** run `--rollback`, then redeploy the old server. Changes made since the migration are not in the old
indices. To migrate again later, delete `titles_v2`/`people_v2` first, or the script will consider it done.

## Client

- `SearchBar`, the movie-filter typeahead and the Ask AI input use `dir="auto"`, so text typed in Hebrew or
  Arabic displays right-to-left.
- `MoviesPage`: when a query returns fewer than 3 results it shows
  "Nothing matched / Only a few matches. **Ask AI about '…'**". Clicking it opens `AiSearchPanel` with
  `initialQuestion` pre-filled. It does not auto-submit.

## Measured results (local, top-1000 seed)

Measured before the merge with the Groq branch. Re-checked after it: Shwarzeneger, Dicaprio, דיקפריו (people only),
טיטניק, Титаник, Gladiater and The Matrix. The other rows were not re-run.

| Query | Movies page | Actors page |
|---|---|---|
| Shwarzeneger / شوارزنيجر | Terminator 2, The Terminator… ✅ | Arnold Schwarzenegger ✅ |
| Dicaprio / דיקפריו | Inception, Django… ✅ | Leonardo DiCaprio ✅ |
| טיטניק / Титаник / تيتانيك | Titanic ✅ | none |
| Gladiater | Gladiator, Gladiator II ✅ | none |
| The Matrix, Inception | exact title first ✅ | none |
| שוורצנגר (Hebrew) | ❌ Jason Schwartzman's films | ❌ Schwartzman first |
| Шварценеггер (Russian) | ❌ unrelated | ❌ unrelated |

This is a small sample of about 20 queries, not a benchmark.

## Known limitations

- **The first sound decides the match.** Hebrew has no "sch", so ש becomes `s` and gives `SRSN`, not `XRSN`.
  Russian writes "w" as "в", which becomes `F`. Long names fail when their first letters are spelled
  differently.
- **Hebrew ambiguous letters.** א, ו and י can be a silent letter, a vowel or a consonant. "אווטאר" (Avatar)
  collapses to `TR`.
- **Hebrew prefixes** (ה, ו, ב, ל, מ, ש) stick to the word. "הטיטניק" ("the Titanic") does not match "Titanic".
- **Word splits differ by language.** "Ди Каприо" is two tokens while "DiCaprio" is one.
- **Loose totals.** The count includes weak sound-alike matches ("Leon" also counts "Lion"), so it is not exact.
- **Translated titles are not covered.** "הסנדק" is the Hebrew title for The Godfather; it means "the
  godfather" and sounds nothing like the English title. See next steps.

## Next steps (proposed, not implemented)

1. **Test set:** 30–50 real queries per language with expected results, plus a script that reports the hit rate
   per language. Do this first, so later changes are measured.
2. **Localized titles and names, translated when indexing (recommended for translated titles).**
   - Fetch official Hebrew, Arabic and Russian titles and actor names from **Wikidata**. Its items carry the
     IMDb `tt`/`nm` ID, so the mapping is exact. Supplement with IMDb `title.akas` for more Russian titles.
   - Store them in `titles_i18n` / `names_i18n` fields with the same `folded` and `phonetic` sub-fields, and add
     one more `should` clause.
   - Movies added from an IMDb link get the same lookup at add time.
   - Use an LLM only to fill remaining gaps, and flag those entries as machine-generated.
   - If this lands before production is migrated, fold it into v2 to avoid a second migration.
3. **Beider-Morse for names:** a `name.bm` sub-field (`beider_morse`, languageset including hebrew and russian)
   as an extra `should` clause at boost 0.5. It fixes cases like שוורצנגר and Шварценеггер. It does not
   support Arabic.
4. **Hebrew prefix stripping** as an extra search variant.
5. **Later, semantic search** with multilingual embeddings via the OpenSearch k-NN plugin, in the search bar. Ask AI
   already does this in English. It would allow searching by meaning ("a movie about a ship that sinks"). This is a separate, larger project.

## Files

- `server/src/es/client.ts`: OpenSearch client. SigV4 signing when `OPENSEARCH_AWS_REGION` is set. Also the
  `searchDocs` / `getDoc` helpers.
- `server/src/es/indices.ts`: analyzers, mappings, aliases and versioned index names, `ensureIndices()`.
- `server/src/es/textQuery.ts`: the three-layer query builder.
- `server/src/services/movies.service.ts`, `actors.service.ts`: search using that builder.
- `server/src/scripts/migrate/v2.ts`: production migration and rollback.
- `opensearch/Dockerfile`, `docker-compose.yml`: local OpenSearch 2.19.2 with the plugins, plus Dashboards.
- `client/src/pages/MoviesPage.tsx`, `client/src/components/AiSearchPanel.tsx`: the AI handoff.
