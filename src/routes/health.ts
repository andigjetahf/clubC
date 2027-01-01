import type { FastifyInstance } from 'fastify';
import { HeadBucketCommand } from '@aws-sdk/client-s3';
import { z } from 'zod';
import { env } from '../config/env.js';
import { authRedis, db, redis, s3Internal } from '../lib/clients.js';

export async function healthRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    '/healthz',
    {
      schema: {
        tags: ['Health'],
        summary: 'Liveness probe',
        response: {
          200: z.object({ status: z.literal('ok'), service: z.literal('clubC') }),
        },
      },
    },
    async () => ({ status: 'ok' as const, service: 'clubC' as const }),
  );

  app.get('/readyz', { schema: { tags: ['Health'], summary: 'Readiness probe (DB, Redis DB 0 & 2, MinIO)' } }, async (_req, reply) => {
    const checks: Record<string, { ok: boolean; error?: string }> = {};

    try {
      await db.query('SELECT 1');
      checks.postgres = { ok: true };
    } catch (err) {
      checks.postgres = { ok: false, error: err instanceof Error ? err.message : 'DB error' };
    }

    try {
      if (redis.status === 'wait') {
        await redis.connect();
      }
      checks.redis_jobs = { ok: (await redis.ping()) === 'PONG' };
    } catch (err) {
      checks.redis_jobs = { ok: false, error: err instanceof Error ? err.message : 'Redis DB 0 error' };
    }

    try {
      if (authRedis.status === 'wait') {
        await authRedis.connect();
      }
      checks.redis_auth = { ok: (await authRedis.ping()) === 'PONG' };
    } catch (err) {
      checks.redis_auth = { ok: false, error: err instanceof Error ? err.message : 'Redis DB 2 error' };
    }

    try {
      await Promise.all([
        s3Internal.send(new HeadBucketCommand({ Bucket: env.S3_BUCKET_MATERIALS })),
        s3Internal.send(new HeadBucketCommand({ Bucket: env.S3_BUCKET_PROJECTS })),
      ]);
      checks.minio = { ok: true };
    } catch (err) {
      checks.minio = { ok: false, error: err instanceof Error ? err.message : 'MinIO error' };
    }

    const allOk = Object.values(checks).every((c) => c.ok);
    return reply.code(allOk ? 200 : 503).send({
      status: allOk ? 'ready' : 'degraded',
      service: 'clubC',
      checks,
    });
  });
}
