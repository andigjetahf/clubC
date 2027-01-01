import pg from 'pg';
import { Redis } from 'ioredis';
import { S3Client } from '@aws-sdk/client-s3';
import { env } from '../config/env.js';

function deriveAuthRedisUrl(baseUrl: string): string {
  try {
    const parsed = new URL(baseUrl);
    parsed.pathname = '/2';
    return parsed.toString();
  } catch {
    return baseUrl;
  }
}

export const db = new pg.Pool({
  connectionString: env.DATABASE_URL,
  max: 15,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000,
});

// DB 0 — Cache i cilësimeve dinamike
export const redis = new Redis(env.REDIS_URL, {
  lazyConnect: true,
  maxRetriesPerRequest: 2,
  connectTimeout: 5_000,
});

// DB 0 — Lidhje e dedikuar per BullMQ (kerkon maxRetriesPerRequest: null)
export const workerRedis = new Redis(env.REDIS_URL, {
  maxRetriesPerRequest: null,
  lazyConnect: true,
  connectTimeout: 5_000,
});

// DB 2 — Kontrolli real-time i revokimit te JWT (e ndare me authC)
export const authRedis = new Redis(env.AUTH_REDIS_URL ?? deriveAuthRedisUrl(env.REDIS_URL), {
  lazyConnect: true,
  maxRetriesPerRequest: 2,
  connectTimeout: 3_000,
});

// Klient i brendshem per HeadObject / HeadBucket / DeleteObject
export const s3Internal = new S3Client({
  region: env.S3_REGION,
  endpoint: env.S3_INTERNAL_ENDPOINT,
  forcePathStyle: true,
  credentials: {
    accessKeyId: env.S3_ACCESS_KEY,
    secretAccessKey: env.S3_SECRET_KEY,
  },
});

// Klient i dedikuar per gjenerimin e Presigned URLs me hostin publik te gatewayC
export const s3PublicSigner = new S3Client({
  region: env.S3_REGION,
  endpoint: env.S3_PUBLIC_ENDPOINT,
  forcePathStyle: true,
  credentials: {
    accessKeyId: env.S3_ACCESS_KEY,
    secretAccessKey: env.S3_SECRET_KEY,
  },
});
