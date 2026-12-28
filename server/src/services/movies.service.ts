import { esClient, getDoc, searchDocs } from '../es/client';
import { TITLES_INDEX } from '../es/indices';
import { buildTextQuery } from '../es/textQuery';
import { Movie, MovieInput } from '../types/movie';

export interface SearchMoviesParams {
  q?: string;
  page: number;
  size: number;
}

export interface SearchResult<T> {
  items: T[];
  total: number;
  page: number;
  size: number;
}

export async function searchMovies({ q, page, size }: SearchMoviesParams): Promise<SearchResult<Movie>> {
  const trimmed = q?.trim();

  const { items, total } = await searchDocs<Movie>(TITLES_INDEX, {
    query: trimmed ? buildMovieQuery(trimmed) : { match_all: {} },
    from: (page - 1) * size,
    size,
    sort: trimmed ? ['_score'] : [{ numVotes: 'desc' }, { score: 'desc' }],
  });

  return { items, total, page, size };
}

/**
 * Text relevance multiplied by popularity. Relevance has to take part in the ranking because the phonetic
 * layer also returns weak sound-alike matches, which a pure popularity sort would put above the real ones.
 * The log keeps popularity strong enough that a famous movie beats an obscure one with a similar title.
 */
function buildMovieQuery(q: string): Record<string, unknown> {
  return {
    function_score: {
      query: {
        bool: {
          should: [
            buildTextQuery(q, {
              fuzzy: ['title^3', 'description', 'genres'],
              folded: 'title.folded',
              phonetic: 'title.phonetic',
            }),
            // Movies whose cast matches ("Shwarzeneger" -> his films). Lower weight than a title match.
            {
              nested: {
                path: 'credits',
                score_mode: 'max',
                boost: 0.6,
                query: {
                  bool: {
                    filter: [{ terms: { 'credits.category': ['actor', 'actress'] } }],
                    must: [
                      buildTextQuery(q, {
                        fuzzy: ['credits.name'],
                        folded: 'credits.name.folded',
                        phonetic: 'credits.name.phonetic',
                      }),
                    ],
                  },
                },
              },
            },
          ],
          minimum_should_match: 1,
        },
      },
      field_value_factor: { field: 'numVotes', modifier: 'log2p', missing: 0 },
      boost_mode: 'multiply',
    },
  };
}

export async function getMovieById(id: string): Promise<Movie | null> {
  return getDoc<Movie>(TITLES_INDEX, id);
}

export async function createMovie(movie: MovieInput): Promise<Movie> {
  const now = new Date().toISOString();
  const doc: Movie = { ...movie, createdAt: now, updatedAt: now };
  await esClient.index({
    index: TITLES_INDEX,
    id: doc.id,
    body: doc,
    refresh: 'wait_for',
  });
  return doc;
}

export async function patchMovie(id: string, partial: Partial<Movie>): Promise<Movie | null> {
  const existing = await getMovieById(id);
  if (!existing) return null;

  const update: Partial<Movie> = { ...partial, updatedAt: new Date().toISOString() };
  await esClient.update({
    index: TITLES_INDEX,
    id,
    body: { doc: update },
    refresh: 'wait_for',
  });

  return { ...existing, ...update };
}
