import { Client } from '@opensearch-project/opensearch';
import { AwsSigv4Signer } from '@opensearch-project/opensearch/aws';
import { defaultProvider } from '@aws-sdk/credential-provider-node';
import { env } from '../config/env';

/**
 * OpenSearch client. Locally it talks to the docker-compose node over plain HTTP; on AWS OpenSearch
 * Service (OPENSEARCH_AWS_REGION set) every request is SigV4-signed with the default AWS credential chain
 * (env vars, shared config, or the instance/task role).
 */
function createClient(): Client {
  if (env.osAwsRegion) {
    return new Client({
      ...AwsSigv4Signer({
        region: env.osAwsRegion,
        service: 'es',
        getCredentials: () => defaultProvider()(),
      }),
      node: env.osNode,
    });
  }
  return new Client({ node: env.osNode });
}

export const esClient = createClient();

export interface SearchHitsResult<T> {
  items: T[];
  total: number;
}

/** Runs a search and unwraps the OpenSearch response into typed `_source` documents + total count. */
export async function searchDocs<T>(index: string, body: Record<string, unknown>): Promise<SearchHitsResult<T>> {
  const { body: res } = await esClient.search({ index, body });
  const total = typeof res.hits.total === 'number' ? res.hits.total : res.hits.total?.value ?? 0;
  return {
    items: res.hits.hits.map((hit) => hit._source as T),
    total,
  };
}

/** Runs an aggregation-only search and returns its raw `aggregations` object. */
export async function searchAggs(index: string, body: Record<string, unknown>): Promise<Record<string, any>> {
  const { body: res } = await esClient.search({ index, body: { ...body, size: 0 } });
  return res.aggregations ?? {};
}

/** Fetches a document by id; returns null when it does not exist. */
export async function getDoc<T>(index: string, id: string): Promise<T | null> {
  try {
    const { body } = await esClient.get({ index, id });
    return (body._source as T) ?? null;
  } catch (err: any) {
    if (err?.meta?.statusCode === 404) return null;
    throw err;
  }
}
