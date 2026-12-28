/**
 * One-off migration from the older layout (`movies` / `actors`, cast only) to the current versioned indices
 * (`titles` -> `titles_v2`, `people` -> `people_v2`) with the phonetic/folded analyzers and role-tagged credits.
 *
 *   npm run migrate:v2 -- --dry-run          create + fill + verify *_v2, then stop (alias not attached)
 *   npm run migrate:v2                       full migration
 *   npm run migrate:v2 -- --rollback         make the old indices writable again for the old server version
 *   --skip-snapshot-check                    proceed even if no snapshot could be found
 *
 * Per index:
 *   1. pre-checks: required plugins installed, a recent snapshot exists
 *   2. create `<name>_v2` with the new settings/mappings (no alias yet)
 *   3. write-block the old index, so nothing written after the copy is silently lost
 *   4. _reindex old -> v2, converting cast -> credits and movies -> filmography on the way
 *   5. verify doc counts + a smoke query on v2; on failure unblock the old index and stop
 *   6. attach the alias
 * The old index's documents are never changed or deleted: it is the rollback copy, and the old server version
 * can keep serving reads from it until the new one is deployed.
 */
import { esClient } from '../../es/client';
import {
  INDEX_DEFINITIONS,
  IndexDefinition,
  PEOPLE_INDEX,
  TITLES_INDEX,
  createVersionedIndex,
} from '../../es/indices';
import { buildTextQuery } from '../../es/textQuery';

const REQUIRED_PLUGINS = ['analysis-icu', 'analysis-phonetic', 'opensearch-knn'];
const SNAPSHOT_MAX_AGE_HOURS = 24;

const args = new Set(process.argv.slice(2));
const DRY_RUN = args.has('--dry-run');
const ROLLBACK = args.has('--rollback');
const SKIP_SNAPSHOT_CHECK = args.has('--skip-snapshot-check');

/** Field used for the post-reindex smoke query, per alias. */
const SMOKE_FIELD: Record<string, string> = { [TITLES_INDEX]: 'title', [PEOPLE_INDEX]: 'name' };

/**
 * Painless scripts converting an old document to the new shape, per alias. The old data did not record roles
 * (actor vs. actress), so every credit becomes `actor`; re-seeding is what brings in the other roles.
 */
const TRANSFORM: Record<string, string> = {
  [TITLES_INDEX]: `
    def credits = [];
    def cast = ctx._source.remove('cast');
    if (cast != null) {
      for (c in cast) {
        def credit = ['personId': c.actorId, 'name': c.name, 'category': 'actor'];
        if (c.character != null) { credit.character = c.character; }
        credits.add(credit);
      }
    }
    ctx._source.credits = credits;`,
  [PEOPLE_INDEX]: `
    def filmography = [];
    def movies = ctx._source.remove('movies');
    if (movies != null) {
      for (m in movies) {
        def entry = ['titleId': m.movieId, 'title': m.title, 'category': 'actor'];
        if (m.character != null) { entry.character = m.character; }
        filmography.add(entry);
      }
    }
    ctx._source.filmography = filmography;`,
};

function log(msg: string) {
  // eslint-disable-next-line no-console
  console.log(msg);
}

async function exists(index: string): Promise<boolean> {
  const { body } = await esClient.indices.exists({ index });
  return body;
}

async function setWriteBlock(index: string, blocked: boolean) {
  await esClient.indices.putSettings({ index, body: { 'index.blocks.write': blocked } });
}

async function count(index: string): Promise<number> {
  const { body } = await esClient.count({ index });
  return body.count;
}

async function checkPlugins() {
  const { body } = await esClient.cat.plugins({ format: 'json' });
  const rows = body as unknown as { name: string; component: string }[];
  const nodes = new Set(rows.map((r) => r.name));
  for (const plugin of REQUIRED_PLUGINS) {
    const nodesWithPlugin = new Set(rows.filter((r) => r.component === plugin).map((r) => r.name));
    if (nodesWithPlugin.size === 0 || nodesWithPlugin.size < nodes.size) {
      throw new Error(
        `Plugin "${plugin}" is missing on ${nodes.size - nodesWithPlugin.size || 'all'} node(s). ` +
          'Install it on every node before migrating (pre-installed on AWS OpenSearch Service).',
      );
    }
  }
  log(`✔ plugins present: ${REQUIRED_PLUGINS.join(', ')}`);
}

async function checkSnapshot() {
  if (SKIP_SNAPSHOT_CHECK) {
    log('! snapshot check skipped (--skip-snapshot-check)');
    return;
  }
  let newest: { repo: string; id: string; endEpochMs: number } | null = null;
  try {
    const { body: repos } = await esClient.snapshot.getRepository({});
    for (const repo of Object.keys(repos)) {
      const { body } = await esClient.cat.snapshots({ repository: repo, format: 'json' });
      for (const s of body as unknown as { id: string; status: string; end_epoch: string }[]) {
        if (s.status !== 'SUCCESS') continue;
        const endEpochMs = Number(s.end_epoch) * 1000;
        if (!newest || endEpochMs > newest.endEpochMs) newest = { repo, id: s.id, endEpochMs };
      }
    }
  } catch (err: any) {
    log(`! could not list snapshots: ${err?.message ?? err}`);
  }
  if (!newest) {
    throw new Error('No successful snapshot found. Take one first, or pass --skip-snapshot-check.');
  }
  const ageHours = (Date.now() - newest.endEpochMs) / 3_600_000;
  if (ageHours > SNAPSHOT_MAX_AGE_HOURS) {
    throw new Error(
      `Newest snapshot ${newest.repo}/${newest.id} is ${ageHours.toFixed(1)}h old (> ${SNAPSHOT_MAX_AGE_HOURS}h). ` +
        'Take a fresh one, or pass --skip-snapshot-check.',
    );
  }
  log(`✔ snapshot ${newest.repo}/${newest.id} finished ${new Date(newest.endEpochMs).toISOString()}`);
}

/** Smoke test: the title/name of a sample document must find that document again on the new index. */
async function smokeQuery(def: IndexDefinition): Promise<void> {
  const field = SMOKE_FIELD[def.alias];
  const { body: sample } = await esClient.search({ index: def.versioned, body: { size: 1, query: { match_all: {} } } });
  const doc = sample.hits.hits[0];
  if (!doc) return; // empty index: nothing to check
  const text = String((doc._source as Record<string, unknown>)[field] ?? '');
  const { body } = await esClient.search({
    index: def.versioned,
    body: {
      size: 10,
      query: buildTextQuery(text, { fuzzy: [field], folded: `${field}.folded`, phonetic: `${field}.phonetic` }),
    },
  });
  if (!body.hits.hits.some((h) => h._id === doc._id)) {
    throw new Error(`Smoke query "${text}" did not return document ${doc._id} on ${def.versioned}`);
  }
  log(`  ✔ smoke query "${text}" finds ${doc._id}`);
}

async function migrateIndex(def: IndexDefinition) {
  log(`\n== ${def.legacy} -> ${def.versioned} (alias ${def.alias})`);
  if (!(await exists(def.legacy))) {
    log(`  no "${def.legacy}" index, nothing to migrate`);
    return;
  }

  // 2. create v2. An empty one is what the server creates on startup and an alias-less one is left over from a
  // dry run, so both can be recreated. One that is live and has documents is never touched.
  if (await exists(def.versioned)) {
    const { body: live } = await esClient.indices.existsAlias({ index: def.versioned, name: def.alias });
    if (live && (await count(def.versioned)) > 0) {
      log(`  ${def.alias} already has documents, nothing to migrate`);
      return;
    }
    if (live && DRY_RUN) {
      throw new Error(`${def.versioned} is already in use by the server; a dry run would take it offline.`);
    }
    log(`  deleting ${live ? 'empty' : 'leftover'} ${def.versioned}`);
    await esClient.indices.delete({ index: def.versioned });
  }
  await createVersionedIndex(def, false);
  log(`  ✔ created ${def.versioned}`);

  // 3. write block
  await setWriteBlock(def.legacy, true);
  log(`  ✔ write-blocked ${def.legacy}`);

  try {
    // 4. reindex
    const started = Date.now();
    const { body: reindexBody } = await esClient.reindex({
      body: {
        source: { index: def.legacy },
        dest: { index: def.versioned },
        script: { lang: 'painless', source: TRANSFORM[def.alias] },
      },
      wait_for_completion: true,
      refresh: true,
    });
    // wait_for_completion=true returns the full result (the union type also covers the async {task} form).
    const reindex = reindexBody as { total?: number; failures?: unknown[] };
    if (reindex.failures && reindex.failures.length > 0) {
      throw new Error(`reindex reported ${reindex.failures.length} failures: ${JSON.stringify(reindex.failures[0])}`);
    }
    log(`  ✔ reindexed ${reindex.total} docs in ${Date.now() - started} ms`);

    // 5. verify
    const [oldCount, newCount] = await Promise.all([count(def.legacy), count(def.versioned)]);
    if (oldCount !== newCount) throw new Error(`doc count mismatch: ${def.legacy}=${oldCount} ${def.versioned}=${newCount}`);
    log(`  ✔ doc counts match (${newCount})`);
    await smokeQuery(def);
  } catch (err) {
    await setWriteBlock(def.legacy, false);
    log(`  ✖ migration failed; write block removed from ${def.legacy}, alias not attached`);
    throw err;
  }

  if (DRY_RUN) {
    await setWriteBlock(def.legacy, false);
    log(`  dry run: ${def.versioned} kept for inspection; ${def.legacy} writable again.`);
    return;
  }

  // 6. go live
  await esClient.indices.putAlias({ index: def.versioned, name: def.alias });
  log(`  ✔ alias ${def.alias} -> ${def.versioned}. ${def.legacy} is kept read-only as the rollback copy.`);
}

async function rollbackIndex(def: IndexDefinition) {
  log(`\n== rollback ${def.legacy}`);
  if (!(await exists(def.legacy))) throw new Error(`${def.legacy} does not exist; nothing to roll back to.`);
  await setWriteBlock(def.legacy, false);
  log(`  ✔ ${def.legacy} is writable again. Documents written to ${def.versioned} since the migration are NOT in it.`);
}

async function main() {
  if (ROLLBACK) {
    for (const def of INDEX_DEFINITIONS) await rollbackIndex(def);
    log('\nNow redeploy the previous server version, which reads these indices.');
    return;
  }
  log(DRY_RUN ? 'Migration to v2 (DRY RUN)' : 'Migration to v2');
  await checkPlugins();
  await checkSnapshot();
  for (const def of INDEX_DEFINITIONS) await migrateIndex(def);
  log('\nDone.');
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error('\nMigration failed:', err?.meta?.body ?? err);
  process.exit(1);
});
