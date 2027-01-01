import { Queue, Worker } from 'bullmq';
import type { FastifyBaseLogger } from 'fastify';
import { env } from '../config/env.js';
import { db, workerRedis } from './clients.js';
import { dispatchNotification, emitAuditLog, emitBackgroundJobLog } from './internal-clients.js';
import { deleteStoredObjectQuietly } from './storage.js';

const QUEUE_NAME = 'clubc-maintenance';

type WorkerHandle = {
  stop: () => Promise<void>;
};

async function publishScheduledMaterials(log: FastifyBaseLogger): Promise<number> {
  // Publikon materialet scheduled sipas target_visibility ('club_only' ose 'school_public').
  // Mbrojtje e dyfishte: materialet me target_visibility='school_public' nuk publikohen kurre
  // pa u miratuar me pare nga Shef_Departamenti/Admin (status='active' dhe reviewed_by IS NOT NULL).
  const { rows } = await db.query<{
    id: string;
    club_id: string;
    title: string;
    visibility: 'club_only' | 'school_public';
  }>(
    `UPDATE club.materials m
     SET visibility = COALESCE(m.target_visibility, 'club_only'),
         published_at = NOW()
     FROM club.clubs c
     WHERE m.club_id = c.id
       AND c.status = 'active'
       AND m.visibility = 'scheduled'
       AND m.published_at IS NULL
       AND m.publish_at <= NOW()
       AND m.status = 'active'
       AND (
         COALESCE(m.target_visibility, 'club_only') <> 'school_public'
         OR m.reviewed_by IS NOT NULL
       )
     RETURNING m.id, m.club_id, m.title, m.visibility`,
  );

  for (const row of rows) {
    const membersRes = await db.query<{ user_id: string }>(
      `SELECT user_id FROM club.club_members WHERE club_id = $1 AND status = 'active'`,
      [row.club_id],
    );
    await dispatchNotification(
      {
        recipientUserIds: membersRes.rows.map((m) => m.user_id),
        category: 'material',
        title: `Material i ri: ${row.title}`,
        body: `Materiali i planifikuar "${row.title}" tani është publikuar në klubin tuaj.`,
        payload: { club_id: row.club_id, material_id: row.id, visibility: row.visibility },
      },
      log,
    );
    await emitAuditLog(
      {
        actorId: null,
        action: 'material.auto_published',
        resourceType: 'material',
        resourceId: row.id,
        metadata: { club_id: row.club_id, visibility: row.visibility },
      },
      log,
    );
  }

  return rows.length;
}

async function cleanupStalePendingUploads(log: FastifyBaseLogger): Promise<number> {
  const { rows } = await db.query<{
    id: string;
    storage_bucket: string;
    storage_object_key: string;
  }>(
    `SELECT id, storage_bucket, storage_object_key
     FROM club.stored_files
     WHERE upload_status = 'pending'
       AND created_at < NOW() - INTERVAL '1 hour'
     LIMIT 100`,
  );

  for (const row of rows) {
    // Mos vendos Delete Marker ne MinIO nese nje version tjeter 'available' (p.sh. v1)
    // ndan te njejtin storage_object_key me kete upload pending te skaduar (p.sh. v2)
    const otherAvailRes = await db.query(
      `SELECT 1 FROM club.stored_files
       WHERE storage_bucket = $1
         AND storage_object_key = $2
         AND id <> $3
         AND upload_status = 'available'
       LIMIT 1`,
      [row.storage_bucket, row.storage_object_key, row.id],
    );
    if (otherAvailRes.rows.length === 0) {
      await deleteStoredObjectQuietly(row.storage_bucket, row.storage_object_key);
    } else {
      log.info(
        { fileId: row.id, objectKey: row.storage_object_key },
        'Skipped MinIO delete for stale pending upload because another available version shares the object key.',
      );
    }
    await db.query(
      `UPDATE club.stored_files
       SET upload_status = 'failed'
       WHERE id = $1 AND upload_status = 'pending'`,
      [row.id],
    );
  }

  if (rows.length > 0) {
    log.info({ cleaned: rows.length }, 'Cleaned up stale pending uploads (>1 hour).');
  }
  return rows.length;
}

export async function startMaintenanceWorker(log: FastifyBaseLogger): Promise<WorkerHandle | null> {
  if (!env.WORKER_ENABLED) {
    log.info('clubC BullMQ maintenance worker disabled via WORKER_ENABLED=false.');
    return null;
  }

  if (workerRedis.status === 'wait') {
    await workerRedis.connect();
  }

  const queue = new Queue(QUEUE_NAME, { connection: workerRedis });

  // Skedulim idempotent i detyrave periodike
  await queue.add(
    'publish-scheduled-materials',
    {},
    {
      jobId: 'repeat-publish-scheduled-materials',
      repeat: { every: 60_000 },
      removeOnComplete: 20,
      removeOnFail: 50,
    },
  );

  await queue.add(
    'cleanup-pending-uploads',
    {},
    {
      jobId: 'repeat-cleanup-pending-uploads',
      repeat: { every: 15 * 60_000 },
      removeOnComplete: 20,
      removeOnFail: 50,
    },
  );

  const worker = new Worker(
    QUEUE_NAME,
    async (job) => {
      const startedAt = new Date().toISOString();
      const queueJobId = String(job.id ?? job.name);
      try {
        if (job.name === 'publish-scheduled-materials') {
          const published = await publishScheduledMaterials(log);
          // Regjistro ne core.background_jobs_log vetem kur ka pasur rekorde te perpunuara
          if (published > 0) {
            await emitBackgroundJobLog(
              {
                jobType: job.name,
                queueJobId,
                status: 'completed',
                startedAt,
                finishedAt: new Date().toISOString(),
              },
              log,
            );
          }
          return { published };
        }
        if (job.name === 'cleanup-pending-uploads') {
          const cleaned = await cleanupStalePendingUploads(log);
          if (cleaned > 0) {
            await emitBackgroundJobLog(
              {
                jobType: job.name,
                queueJobId,
                status: 'completed',
                startedAt,
                finishedAt: new Date().toISOString(),
              },
              log,
            );
          }
          return { cleaned };
        }
        return { skipped: true };
      } catch (err) {
        // Cdo gabim regjistrohet ne core.background_jobs_log dhe ri-hidhet qe BullMQ ta shenoje failed
        await emitBackgroundJobLog(
          {
            jobType: job.name,
            queueJobId,
            status: 'failed',
            errorMessage: err instanceof Error ? err.message : String(err),
            startedAt,
            finishedAt: new Date().toISOString(),
          },
          log,
        );
        throw err;
      }
    },
    { connection: workerRedis, concurrency: 2 },
  );

  worker.on('failed', (job, err) => {
    log.error({ err, jobName: job?.name, jobId: job?.id }, 'clubC maintenance worker job failed.');
  });

  log.info('clubC BullMQ maintenance worker started (Redis DB 0).');

  return {
    stop: async () => {
      await Promise.allSettled([worker.close(), queue.close(), workerRedis.quit()]);
    },
  };
}
