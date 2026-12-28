import { esClient, getDoc, searchDocs } from '../es/client';
import { PEOPLE_INDEX } from '../es/indices';
import { buildTextQuery } from '../es/textQuery';
import { Actor, FilmographyEntry } from '../types/actor';
import { SearchResult } from './movies.service';

export interface SearchActorsParams {
  q?: string;
  movieId?: string;
  page: number;
  size: number;
}

export async function searchActors({ q, movieId, page, size }: SearchActorsParams): Promise<SearchResult<Actor>> {
  let query: Record<string, unknown>;

  if (movieId) {
    query = {
      nested: {
        path: 'filmography',
        query: { term: { 'filmography.titleId': movieId } },
      },
    };
  } else if (q && q.trim()) {
    query = buildTextQuery(q.trim(), {
      fuzzy: ['name^3'],
      folded: 'name.folded',
      phonetic: 'name.phonetic',
    });
  } else {
    query = { match_all: {} };
  }

  const { items, total } = await searchDocs<Actor>(PEOPLE_INDEX, {
    query,
    from: (page - 1) * size,
    size,
    sort: movieId || (q && q.trim()) ? ['_score'] : [{ 'name.keyword': 'asc' }],
  });

  return { items, total, page, size };
}

export async function getActorById(id: string): Promise<Actor | null> {
  return getDoc<Actor>(PEOPLE_INDEX, id);
}

function slugifyName(name: string): string {
  const slug = name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '');
  return `nm-${slug}-${Math.random().toString(36).slice(2, 8)}`;
}

async function findActorByExactName(name: string): Promise<Actor | null> {
  const { items } = await searchDocs<Actor>(PEOPLE_INDEX, {
    query: { term: { 'name.keyword': name } },
    size: 1,
  });
  return items[0] ?? null;
}

/**
 * Finds a person by exact name or creates one, then ensures the given title reference
 * is present on their `filmography` list. Used when a movie is added via IMDb-URL scrape,
 * where we only have actor names (no stable IMDb nconst).
 */
export async function upsertActorForMovie(name: string, filmographyRef: FilmographyEntry): Promise<Actor> {
  const existing = await findActorByExactName(name);

  if (existing) {
    const alreadyLinked = existing.filmography.some((f) => f.titleId === filmographyRef.titleId);
    const filmography = alreadyLinked ? existing.filmography : [...existing.filmography, filmographyRef];
    if (!alreadyLinked) {
      await esClient.update({
        index: PEOPLE_INDEX,
        id: existing.id,
        body: { doc: { filmography } },
        refresh: 'wait_for',
      });
    }
    return { ...existing, filmography };
  }

  const actor: Actor = { id: slugifyName(name), name, filmography: [filmographyRef] };
  await esClient.index({
    index: PEOPLE_INDEX,
    id: actor.id,
    body: actor,
    refresh: 'wait_for',
  });
  return actor;
}
