import { esClient } from './client';

/**
 * The app reads and writes through these ALIASES, never through a concrete index name. Each alias points
 * at a versioned index (e.g. `titles` -> `titles_v2`), so a mapping change is a new `_vN` index + reindex
 * + atomic alias swap (see scripts/migrate/v2.ts) with no downtime and a cheap rollback.
 */
export const TITLES_INDEX = 'titles';
export const PEOPLE_INDEX = 'people';

export const INDEX_VERSION = 2;
export const TITLES_INDEX_VERSIONED = `${TITLES_INDEX}_v${INDEX_VERSION}`;
export const PEOPLE_INDEX_VERSIONED = `${PEOPLE_INDEX}_v${INDEX_VERSION}`;

/**
 * Analysis chain shared by both indices (requires the analysis-icu and analysis-phonetic plugins, which
 * are pre-installed on AWS OpenSearch Service and installed by opensearch/Dockerfile locally).
 *
 * - `folded`:       standard tokenizer -> any script to Latin -> lowercase + strip accents.
 *                   "Léon" == "leon", "Титаник" -> "titanik".
 * - `phonetic_any`: `folded` + drop 1-char tokens + Double Metaphone (sound codes, vowels mostly ignored).
 *                   "Shwarzeneger", "Schwarzenegger" and "Шварценеггер" share a code.
 *
 * The same analyzer runs at index time and at query time, so a query matches when its tokens equal the
 * stored tokens.
 */
export const analysisSettings: Record<string, any> = {
  analysis: {
    filter: {
      any_to_latin: { type: 'icu_transform', id: 'Any-Latin; Latin-ASCII' },
      min_length_2: { type: 'length', min: 2 },
      // max_code_len 4 (the Double Metaphone standard): longer codes split real variants apart, e.g. with 6
      // "Shwarzeneger" -> XRSNJR but "Schwarzenegger" -> XRSNKR; with 4 both give XRSN.
      double_metaphone: { type: 'phonetic', encoder: 'double_metaphone', max_code_len: 4, replace: true },
    },
    analyzer: {
      folded: {
        type: 'custom',
        tokenizer: 'standard',
        filter: ['any_to_latin', 'icu_folding'],
      },
      phonetic_any: {
        type: 'custom',
        tokenizer: 'standard',
        filter: ['any_to_latin', 'icu_folding', 'min_length_2', 'double_metaphone'],
      },
    },
  },
};

/** `text` field with exact (`keyword`), accent/script-insensitive (`folded`) and sound-alike (`phonetic`) variants. */
const searchableText = {
  type: 'text',
  fields: {
    keyword: { type: 'keyword', ignore_above: 512 },
    folded: { type: 'text', analyzer: 'folded' },
    phonetic: { type: 'text', analyzer: 'phonetic_any' },
  },
} as const;

const textWithKeyword = {
  type: 'text',
  fields: { keyword: { type: 'keyword', ignore_above: 512 } },
} as const;

export const titlesMapping = {
  properties: {
    id: { type: 'keyword' },
    title: searchableText,
    year: { type: 'integer' },
    genres: { type: 'keyword' },
    runtimeMinutes: { type: 'integer' },
    score: { type: 'float' },
    numVotes: { type: 'integer' },
    description: { type: 'text' },
    // Embedding of `description` (only when it's a real TMDb plot, not the templated fallback); powers the
    // semantic half of Ask AI's search_movies. 384 dims to match services/embeddings.ts. Needs the
    // `index.knn` setting below, which can only be set when the index is created.
    plotEmbedding: {
      type: 'knn_vector',
      dimension: 384,
      method: { name: 'hnsw', engine: 'lucene', space_type: 'cosinesimil' },
    },
    imdbUrl: { type: 'keyword' },
    posterUrl: { type: 'keyword' },
    credits: {
      type: 'nested',
      properties: {
        personId: { type: 'keyword' },
        name: searchableText,
        category: { type: 'keyword' },
        character: { type: 'text' },
      },
    },
    createdAt: { type: 'date' },
    updatedAt: { type: 'date' },
  },
} as const;

export const peopleMapping = {
  properties: {
    id: { type: 'keyword' },
    name: searchableText,
    birthYear: { type: 'integer' },
    filmography: {
      type: 'nested',
      properties: {
        titleId: { type: 'keyword' },
        title: textWithKeyword,
        category: { type: 'keyword' },
        character: { type: 'text' },
      },
    },
  },
} as const;

export interface IndexDefinition {
  alias: string;
  versioned: string;
  /** Index name in the older cast-only layout; the source for scripts/migrate/v2.ts. */
  legacy: string;
  settings: Record<string, any>;
  mappings: Record<string, unknown>;
}

export const INDEX_DEFINITIONS: IndexDefinition[] = [
  {
    alias: TITLES_INDEX,
    versioned: TITLES_INDEX_VERSIONED,
    legacy: 'movies',
    settings: { ...analysisSettings, index: { knn: true } },
    mappings: titlesMapping,
  },
  {
    alias: PEOPLE_INDEX,
    versioned: PEOPLE_INDEX_VERSIONED,
    legacy: 'actors',
    settings: analysisSettings,
    mappings: peopleMapping,
  },
];

/** Creates a versioned index with the current settings/mappings, optionally attaching the alias. */
export async function createVersionedIndex(def: IndexDefinition, withAlias: boolean): Promise<void> {
  await esClient.indices.create({
    index: def.versioned,
    body: {
      settings: def.settings,
      mappings: def.mappings,
      ...(withAlias ? { aliases: { [def.alias]: {} } } : {}),
    },
  });
}

async function ensureIndex(def: IndexDefinition) {
  const { body: aliasExists } = await esClient.indices.existsAlias({ name: def.alias });
  if (aliasExists) return;

  const { body: versionedExists } = await esClient.indices.exists({ index: def.versioned });
  if (versionedExists) {
    await esClient.indices.putAlias({ index: def.versioned, name: def.alias });
  } else {
    await createVersionedIndex(def, true);
  }
  // eslint-disable-next-line no-console
  console.log(`Index "${def.versioned}" is ready behind alias "${def.alias}"`);

  const { body: legacyExists } = await esClient.indices.exists({ index: def.legacy });
  if (legacyExists) {
    // eslint-disable-next-line no-console
    console.warn(
      `Found an older "${def.legacy}" index. Its data is not visible to this version: run ` +
        '"npm run migrate:v2" to copy it over, or "npm run seed" to build the full catalog.',
    );
  }
}

export async function ensureIndices() {
  for (const def of INDEX_DEFINITIONS) {
    await ensureIndex(def);
  }
}
