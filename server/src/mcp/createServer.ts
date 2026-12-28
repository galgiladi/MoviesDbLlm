import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { env } from '../config/env';
import { getActorById, searchActors } from '../services/actors.service';
import { ChatFinalAnswer, streamChatAnswer } from '../services/chat.service';
import { executeDataTool } from '../services/chat/tools';
import { getMovieById, searchMovies } from '../services/movies.service';
import { Actor } from '../types/actor';
import { Movie } from '../types/movie';

/**
 * The MCP tools, shared by the local (stdio.ts) and remote (http.ts) entry points. Everything here is
 * read-only. Results are built field by field rather than returning stored documents, so internal fields
 * (such as plotEmbedding) can't leak, and paging is capped to make bulk copying slow.
 */

export interface McpServerOptions {
  /** Name of the caller, for the log. */
  caller: string;
  /** Called before ask_movies runs; returns a refusal message, or null after counting the question. */
  reserveAsk?: () => string | null;
}

const MAX_PAGE = 5;
const MAX_PAGE_SIZE = 20;
const MAX_FILMOGRAPHY = 100;

const IMDB_NOTICE = 'Information courtesy of IMDb (https://www.imdb.com). Used with permission.';
const TMDB_NOTICE =
  'This service uses TMDB and the TMDB APIs but is not endorsed, certified, or otherwise approved by TMDB.';

const page = z.number().int().min(1).max(MAX_PAGE).default(1).describe(`Page number, 1-${MAX_PAGE}.`);
const limit = z.number().int().min(1).max(MAX_PAGE_SIZE).default(10).describe(`Results per page, 1-${MAX_PAGE_SIZE}.`);
const query = z.string().trim().min(1).max(200);
const id = z.string().regex(/^[A-Za-z0-9_-]{1,100}$/);
const year = z.number().int().min(1870).max(2100);

/** Seeded movies without a real plot carry a generated "X (1999) is a Drama film." sentence. */
function usesTmdb(m: Movie): boolean {
  if (m.posterUrl) return m.posterUrl.includes('image.tmdb.org');
  return Boolean(m.description) && !/ is a .* film\.$/.test(m.description);
}

function movieSummary(m: Movie) {
  return { id: m.id, title: m.title, year: m.year, genres: m.genres, score: m.score, numVotes: m.numVotes };
}

function movieDetails(m: Movie) {
  return {
    ...movieSummary(m),
    runtimeMinutes: m.runtimeMinutes,
    description: m.description,
    imdbUrl: m.imdbUrl,
    posterUrl: m.posterUrl,
    credits: m.credits.map((c) => ({
      personId: c.personId,
      name: c.name,
      category: c.category,
      character: c.character,
    })),
  };
}

function personDetails(p: Actor) {
  return {
    id: p.id,
    name: p.name,
    birthYear: p.birthYear,
    totalCredits: p.filmography.length,
    filmography: p.filmography.slice(0, MAX_FILMOGRAPHY).map((f) => ({
      movieId: f.titleId,
      title: f.title,
      category: f.category,
      character: f.character,
    })),
  };
}

function ok(data: Record<string, unknown>, tmdb = false) {
  const attribution = tmdb ? [IMDB_NOTICE, TMDB_NOTICE] : [IMDB_NOTICE];
  return { content: [{ type: 'text' as const, text: JSON.stringify({ ...data, attribution }) }] };
}

function fail(message: string) {
  return { isError: true, content: [{ type: 'text' as const, text: message }] };
}

type ToolResult = ReturnType<typeof ok> | ReturnType<typeof fail>;

export function createMcpServer({ caller, reserveAsk }: McpServerOptions): McpServer {
  const server = new McpServer(
    { name: 'movie-explorer', version: '1.0.0' },
    {
      instructions:
        'Read-only movie catalogue. IDs come from the search tools. search_movies matches titles and actors by ' +
        'name; discover_movies matches by theme, genre and year.',
    },
  );

  /** Logs the outcome, and replaces unexpected errors with a generic message so internals never reach callers. */
  async function run(tool: string, fn: () => Promise<ToolResult>): Promise<ToolResult> {
    const startedAt = Date.now();
    let status = 'ok';
    try {
      const result = await fn();
      if ('isError' in result) status = 'refused';
      return result;
    } catch (err) {
      status = 'error';
      console.error(`[mcp] ${tool} failed:`, err);
      return fail('The movie service had a problem handling this request. Please try again later.');
    } finally {
      console.error(`[mcp] caller=${caller} tool=${tool} status=${status} ms=${Date.now() - startedAt}`);
    }
  }

  const annotations = (title: string) => ({
    title,
    readOnlyHint: true,
    destructiveHint: false,
    openWorldHint: false,
  });

  server.registerTool(
    'search_movies',
    {
      title: 'Search movies',
      description:
        'Search movies by title or by the name of an actor in them. Tolerates typos, sound-alike spellings, and ' +
        'names written in Hebrew, Arabic or Cyrillic. "total" includes loose matches, so it is not an exact ' +
        'count. For themes, genres or year ranges use discover_movies.',
      inputSchema: { query: query.describe('A movie title or an actor name.'), page, limit },
      annotations: annotations('Search movies'),
    },
    (args) =>
      run('search_movies', async () => {
        const { items, total } = await searchMovies({ q: args.query, page: args.page, size: args.limit });
        return ok({ total, page: args.page, items: items.map(movieSummary) });
      }),
  );

  server.registerTool(
    'discover_movies',
    {
      title: 'Discover movies',
      description:
        'Find movies by theme or plot (e.g. "a widower finding love again"), genre and release years, in any ' +
        'combination. Without a theme, returns the most popular matches. For a known title or an actor name ' +
        'use search_movies.',
      inputSchema: {
        theme: query.optional().describe('Plot or theme in English.'),
        genre: z.string().trim().min(1).max(40).optional().describe('Exact IMDb genre, e.g. "Comedy" or "Sci-Fi".'),
        yearFrom: year.optional().describe('Earliest release year.'),
        yearTo: year.optional().describe('Latest release year.'),
        limit: z.number().int().min(1).max(10).default(6).describe('Number of results, 1-10.'),
      },
      annotations: annotations('Discover movies'),
    },
    ({ theme, ...filters }) =>
      run('discover_movies', async () =>
        ok((await executeDataTool('search_movies', { query: theme, ...filters })) as Record<string, unknown>),
      ),
  );

  server.registerTool(
    'get_movie',
    {
      title: 'Get movie details',
      description: 'Get one movie by ID: description, rating, runtime, and cast and crew credits.',
      inputSchema: { id: id.describe('Movie ID from a search result, e.g. "tt0111161".') },
      annotations: annotations('Get movie details'),
    },
    (args) =>
      run('get_movie', async () => {
        const movie = await getMovieById(args.id);
        if (!movie) return fail(`No movie with ID "${args.id}". IDs come from search_movies or discover_movies.`);
        return ok({ movie: movieDetails(movie) }, usesTmdb(movie));
      }),
  );

  server.registerTool(
    'search_people',
    {
      title: 'Search people',
      description:
        'Search actors, directors, writers and producers by name. Tolerates typos, sound-alike spellings, and ' +
        'names written in Hebrew, Arabic or Cyrillic. Returns IDs for get_person.',
      inputSchema: { name: query.describe("The person's name, or part of it."), page, limit },
      annotations: annotations('Search people'),
    },
    (args) =>
      run('search_people', async () => {
        const { items, total } = await searchActors({ q: args.name, page: args.page, size: args.limit });
        return ok({
          total,
          page: args.page,
          items: items.map((p) => ({
            id: p.id,
            name: p.name,
            birthYear: p.birthYear,
            totalCredits: p.filmography.length,
          })),
        });
      }),
  );

  server.registerTool(
    'get_person',
    {
      title: 'Get person details',
      description: `Get one person by ID with their movies and role in each (up to ${MAX_FILMOGRAPHY} credits).`,
      inputSchema: { id: id.describe('Person ID from search_people or from the credits in get_movie.') },
      annotations: annotations('Get person details'),
    },
    (args) =>
      run('get_person', async () => {
        const person = await getActorById(args.id);
        if (!person) return fail(`No person with ID "${args.id}". IDs come from search_people or get_movie.`);
        return ok({ person: personDetails(person) });
      }),
  );

  server.registerTool(
    'movie_statistics',
    {
      title: 'Movie statistics',
      description:
        'Rank genres (by number of movies, average score or average votes) or people (by number of movies), ' +
        'optionally within a range of years. Answers questions like "which genre scores highest?" or "who ' +
        'directed the most movies in the 2010s?".',
      inputSchema: {
        rank: z.enum(['genre', 'person']).describe('What to rank.'),
        metric: z
          .enum(['count', 'avgScore', 'avgNumVotes'])
          .default('count')
          .describe('Used when ranking genres. People are always ranked by number of movies.'),
        role: z
          .enum(['actor', 'actress', 'director', 'writer', 'producer'])
          .optional()
          .describe('Used when ranking people: count only this role.'),
        genre: z.string().trim().min(1).max(40).optional().describe('Used when ranking people: only this genre.'),
        yearFrom: year.optional().describe('Earliest release year.'),
        yearTo: year.optional().describe('Latest release year.'),
        limit: z.number().int().min(1).max(25).default(10).describe('Number of rows, 1-25.'),
      },
      annotations: annotations('Movie statistics'),
    },
    ({ rank, role, ...rest }) =>
      run('movie_statistics', async () =>
        ok({ rows: await executeDataTool('aggregate', { dimension: rank, personCategory: role, ...rest }) }),
      ),
  );

  server.registerTool(
    'ask_movies',
    {
      title: 'Ask about movies',
      description:
        'Ask a general question about the movies in plain language and get a written answer with the IDs of the ' +
        'movies and people it mentions. Each question stands alone. The answer is AI-generated, takes up to ' +
        'a minute, and has a small daily limit; the other tools return the same data directly.',
      inputSchema: { question: z.string().trim().min(3).max(500).describe('One complete question.') },
      annotations: annotations('Ask about movies'),
    },
    (args) =>
      run('ask_movies', async () => {
        if (!env.groqApiKey) return fail('ask_movies is not set up on this server. The other tools still work.');
        const refusal = reserveAsk?.();
        if (refusal) return fail(refusal);

        let answer: ChatFinalAnswer | undefined;
        await streamChatAnswer(args.question, {
          onToken: () => {},
          onStatus: () => {},
          onFinal: (final) => {
            answer = final;
          },
        });
        if (!answer) throw new Error('chat finished without an answer');
        return ok({ answer: answer.text, references: answer.references }, true);
      }),
  );

  return server;
}
