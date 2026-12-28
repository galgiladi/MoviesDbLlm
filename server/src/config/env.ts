import dotenv from 'dotenv';

dotenv.config();

export const env = {
  port: Number(process.env.PORT ?? 4000),
  // OPENSEARCH_NODE is preferred; ES_NODE kept as a fallback for existing .env files.
  osNode: process.env.OPENSEARCH_NODE ?? process.env.ES_NODE ?? 'http://localhost:9200',
  // Set on AWS OpenSearch Service to SigV4-sign requests (e.g. "eu-west-1"). Leave empty locally.
  osAwsRegion: process.env.OPENSEARCH_AWS_REGION ?? '',
  clientOrigin: process.env.CLIENT_ORIGIN ?? 'http://localhost:5173',
  groqApiKey: process.env.GROQ_API_KEY ?? '',
  groqModel: process.env.GROQ_MODEL ?? 'openai/gpt-oss-120b',
  tmdbApiKey: process.env.TMDB_API_KEY ?? '',
};
