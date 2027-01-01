import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { db } from '../lib/clients.js';
import { recordSchoolMaterialProgress } from '../lib/club-snapshots.js';
import { AppError } from '../lib/errors.js';
import {
  assertRbac,
  checkRbac,
  emitAuditLog,
  fetchDynamicSettings,
} from '../lib/internal-clients.js';
import { tryAutoPromoteUserAcrossActiveClubs } from '../lib/level-engine.js';
import {
  DEFAULT_SCHOOL_DIDACTIC_MODULES,
  DEFAULT_SCHOOL_EASY_QUIZ,
} from '../lib/school-didactics-defaults.js';
import { signPresignedGetUrl } from '../lib/storage.js';
import { authenticateRequest } from '../plugins/jwt-auth.js';
import { TargetLevelSchema } from '../schemas/common.js';

function serializeDates<T extends Record<string, unknown>>(row: T): T {
  const out: Record<string, unknown> = { ...row };
  for (const field of ['published_at', 'created_at', 'updated_at', 'first_opened_at', 'last_opened_at', 'completed_at']) {
    if (out[field] !== undefined && out[field] !== null) {
      out[field] = new Date(out[field] as string).toISOString();
    }
  }
  return out as T;
}

async function canManageSchoolMaterials(
  user: { id: string; schoolRole: Parameters<typeof checkRbac>[0]['school_role'] },
  log: Parameters<typeof checkRbac>[1],
): Promise<boolean> {
  const decision = await checkRbac(
    {
      user_id: user.id,
      school_role: user.schoolRole,
      action: 'school_material.manage',
      resource_type: 'school_material',
    },
    log,
  );
  return decision.allowed;
}

export async function schoolMaterialRoutes(app: FastifyInstance): Promise<void> {
  const r = app.withTypeProvider<ZodTypeProvider>();
  r.addHook('preHandler', authenticateRequest);

  // =========================================================================
  // Paketa Fillestare Idempotente (3 Module + 3 Materiale + 1 Kuiz Easy / 5 pyetje)
  // Kerkon te dyja lejet globale: school_material.manage & school_quiz.manage.
  // Zero migracion DB: perdor pg_advisory_xact_lock + perputhje LOWER(title).
  // =========================================================================
  r.post(
    '/api/v1/school-materials/seed-defaults',
    {
      schema: {
        tags: ['School Didactics'],
        summary: 'Idempotently seed the default Layer 1 Easy didactic pack (3 modules/materials + 1 quiz)',
      },
    },
    async (req, reply) => {
      // Kontroll i dyfishte RBAC ne routeC (Admin, Shef_Departamenti, Zyra_Mesimore)
      await assertRbac(
        {
          user_id: req.user!.id,
          school_role: req.user!.schoolRole,
          action: 'school_material.manage',
          resource_type: 'school_material',
        },
        req.log,
      );
      await assertRbac(
        {
          user_id: req.user!.id,
          school_role: req.user!.schoolRole,
          action: 'school_quiz.manage',
          resource_type: 'quiz',
        },
        req.log,
      );

      const created = { modules: 0, materials: 0, quizzes: 0, questions: 0 };
      const skipped = { modules: 0, materials: 0, quizzes: 0 };
      const actorId = req.user!.id;

      const client = await db.connect();
      try {
        await client.query('BEGIN');
        // Lock transaksional per te shmangur race condition gjate klikimeve te njekohshme
        await client.query(
          `SELECT pg_advisory_xact_lock(hashtext('clubc:school_didactics_seed_v1'))`,
        );

        // 1. Krijo 3 modulet dhe materialet 1-me-1 (anashkalo edhe nese ekziston si 'archived')
        for (const def of DEFAULT_SCHOOL_DIDACTIC_MODULES) {
          const existingModRes = await client.query<{ id: string; status: string }>(
            `SELECT id, status
             FROM club.school_didactic_modules
             WHERE LOWER(title) = LOWER($1)
             ORDER BY CASE status WHEN 'active' THEN 1 ELSE 2 END, created_at ASC
             LIMIT 1`,
            [def.title],
          );

          let moduleId: string;
          let moduleIsArchived = false;
          if (existingModRes.rows.length > 0) {
            moduleId = existingModRes.rows[0].id;
            moduleIsArchived = existingModRes.rows[0].status === 'archived';
            skipped.modules++;
          } else {
            const insMod = await client.query<{ id: string }>(
              `INSERT INTO club.school_didactic_modules
                 (title, description, sort_order, target_level, status, created_by, updated_by)
               VALUES ($1, $2, $3, $4, 'active', $5, $5)
               RETURNING id`,
              [def.title, def.description, def.sort_order, def.target_level, actorId],
            );
            moduleId = insMod.rows[0].id;
            created.modules++;
          }

          // Nese moduli eshte arkivuar qellimisht nga stafi, respekto vendimin dhe anashkalo edhe materialin
          if (moduleIsArchived) {
            skipped.materials++;
            continue;
          }

          const existingMatRes = await client.query<{ id: string }>(
            `SELECT id
             FROM club.school_didactic_materials
             WHERE LOWER(title) = LOWER($1)
             LIMIT 1`,
            [def.material.title],
          );
          if (existingMatRes.rows.length > 0) {
            skipped.materials++;
          } else {
            await client.query(
              `INSERT INTO club.school_didactic_materials
                 (module_id, title, description, content_body, external_url, target_level,
                  is_required_for_level_up, visibility, status, published_at, created_by, updated_by)
               VALUES ($1, $2, $3, $4, NULL, $5, $6, $7, 'active', NOW(), $8, $8)`,
              [
                moduleId,
                def.material.title,
                def.material.description,
                def.material.content_body,
                def.material.target_level,
                def.material.is_required_for_level_up,
                def.material.visibility,
                actorId,
              ],
            );
            created.materials++;
          }
        }

        // 2. Krijo Testin e Pergjithshem Orientues (Easy) dhe 5 pyetjet vetem nese s'ka pyetje/tentativa
        const qDef = DEFAULT_SCHOOL_EASY_QUIZ;
        const existingQuizRes = await client.query<{ id: string; status: string }>(
          `SELECT id, status
           FROM club.quizzes
           WHERE scope = 'school'
             AND club_lineage_id IS NULL
             AND LOWER(title) = LOWER($1)
           ORDER BY CASE status WHEN 'active' THEN 1 ELSE 2 END, created_at ASC
           LIMIT 1`,
          [qDef.title],
        );

        let quizId: string | null = null;
        let shouldInsertQuestions = false;

        if (existingQuizRes.rows.length > 0) {
          const existingQuiz = existingQuizRes.rows[0];
          skipped.quizzes++;
          // Nese kuizi eshte aktiv por ka mbetur bosh (0 pyetje & 0 tentativa), ploteso 5 pyetjet
          if (existingQuiz.status === 'active') {
            const countsRes = await client.query<{ questions_count: number; attempts_count: number }>(
              `SELECT
                 (SELECT COUNT(*)::int FROM club.quiz_questions WHERE quiz_id = $1) AS questions_count,
                 (SELECT COUNT(*)::int FROM club.quiz_attempts WHERE quiz_id = $1) AS attempts_count`,
              [existingQuiz.id],
            );
            if (countsRes.rows[0].questions_count === 0 && countsRes.rows[0].attempts_count === 0) {
              quizId = existingQuiz.id;
              shouldInsertQuestions = true;
            }
          }
        } else {
          const insQuiz = await client.query<{ id: string }>(
            `INSERT INTO club.quizzes
               (scope, club_lineage_id, title, description, target_level,
                is_required_for_level_up, pass_score_percent, max_attempts,
                cooldown_minutes, time_limit_minutes, shuffle_questions,
                visibility, status, created_by, updated_by)
             VALUES ('school', NULL, $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'active', $11, $11)
             RETURNING id`,
            [
              qDef.title,
              qDef.description,
              qDef.target_level,
              qDef.is_required_for_level_up,
              qDef.pass_score_percent,
              qDef.max_attempts,
              qDef.cooldown_minutes,
              qDef.time_limit_minutes,
              qDef.shuffle_questions,
              qDef.visibility,
              actorId,
            ],
          );
          quizId = insQuiz.rows[0].id;
          created.quizzes++;
          shouldInsertQuestions = true;
        }

        if (quizId && shouldInsertQuestions) {
          for (const question of qDef.questions) {
            const insQ = await client.query<{ id: string }>(
              `INSERT INTO club.quiz_questions
                 (quiz_id, question_type, prompt, points, sort_order, explanation, is_active)
               VALUES ($1, $2, $3, $4, $5, $6, TRUE)
               RETURNING id`,
              [
                quizId,
                question.question_type,
                question.prompt,
                question.points,
                question.sort_order,
                question.explanation,
              ],
            );
            const questionId = insQ.rows[0].id;
            for (const opt of question.options) {
              await client.query(
                `INSERT INTO club.quiz_options (question_id, label, is_correct, sort_order)
                 VALUES ($1, $2, $3, $4)`,
                [questionId, opt.label, opt.is_correct, opt.sort_order],
              );
            }
            created.questions++;
          }
        }

        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }

      await emitAuditLog(
        {
          actorId,
          action: 'school_didactics.defaults_seeded',
          resourceType: 'school_material',
          metadata: { created, skipped },
        },
        req.log,
      );

      const nothingCreated =
        created.modules === 0 &&
        created.materials === 0 &&
        created.quizzes === 0 &&
        created.questions === 0;

      return reply.code(nothingCreated ? 200 : 201).send({
        created,
        skipped,
        summary: nothingCreated
          ? 'Paketa fillestare ekziston tashmë (asnjë element i ri nuk u krijua).'
          : `U krijuan: ${created.modules} module, ${created.materials} materiale, ${created.quizzes} kuiz dhe ${created.questions} pyetje (anashkaluar: ${skipped.modules} module, ${skipped.materials} materiale, ${skipped.quizzes} kuize).`,
      });
    },
  );

  // =========================================================================
  // Modulet e Shtreses 1 (Bazat Didaktike te Pergjithshme)
  // =========================================================================
  r.get(
    '/api/v1/school-materials/modules',
    {
      schema: {
        tags: ['School Didactics'],
        summary: 'List Layer 1 general school didactic modules',
        querystring: z.object({
          target_level: TargetLevelSchema.optional(),
        }),
      },
    },
    async (req) => {
      const isManager = await canManageSchoolMaterials(req.user!, req.log);
      const params: unknown[] = [];
      const conditions: string[] = [`m.status = 'active'`];

      if (req.query.target_level) {
        params.push(req.query.target_level);
        conditions.push(`(m.target_level = $${params.length} OR m.target_level = 'all')`);
      }

      const { rows } = await db.query(
        `SELECT m.*,
                (SELECT COUNT(*)::int FROM club.school_didactic_materials sm
                 WHERE sm.module_id = m.id AND sm.status = 'active'
                   ${isManager ? '' : `AND sm.visibility = 'published'`}) AS materials_count
         FROM club.school_didactic_modules m
         WHERE ${conditions.join(' AND ')}
         ORDER BY m.sort_order ASC, m.created_at ASC`,
        params,
      );

      return { modules: rows.map((row) => serializeDates(row)) };
    },
  );

  r.post(
    '/api/v1/school-materials/modules',
    {
      schema: {
        tags: ['School Didactics'],
        summary: 'Create a Layer 1 general school didactic module (Admin / Shef_Departamenti / Zyra_Mesimore)',
        body: z.object({
          title: z.string().min(2).max(200),
          description: z.string().default(''),
          sort_order: z.number().int().min(0).default(0),
          target_level: TargetLevelSchema.default('easy'),
        }),
      },
    },
    async (req, reply) => {
      await assertRbac(
        {
          user_id: req.user!.id,
          school_role: req.user!.schoolRole,
          action: 'school_material.manage',
          resource_type: 'school_material',
        },
        req.log,
      );

      const { rows } = await db.query(
        `INSERT INTO club.school_didactic_modules
           (title, description, sort_order, target_level, status, created_by, updated_by)
         VALUES ($1, $2, $3, $4, 'active', $5, $5)
         RETURNING *`,
        [
          req.body.title.trim(),
          req.body.description,
          req.body.sort_order,
          req.body.target_level,
          req.user!.id,
        ],
      );

      await emitAuditLog(
        {
          actorId: req.user!.id,
          action: 'school_didactic_module.created',
          resourceType: 'school_material',
          resourceId: String(rows[0].id),
          metadata: { title: req.body.title.trim(), target_level: req.body.target_level },
        },
        req.log,
      );

      return reply.code(201).send({ module: serializeDates(rows[0]) });
    },
  );

  r.patch(
    '/api/v1/school-materials/modules/:moduleId',
    {
      schema: {
        tags: ['School Didactics'],
        summary: 'Update a Layer 1 general school didactic module',
        params: z.object({ moduleId: z.string().uuid() }),
        body: z.object({
          title: z.string().min(2).max(200).optional(),
          description: z.string().optional(),
          sort_order: z.number().int().min(0).optional(),
          target_level: TargetLevelSchema.optional(),
        }),
      },
    },
    async (req) => {
      await assertRbac(
        {
          user_id: req.user!.id,
          school_role: req.user!.schoolRole,
          action: 'school_material.manage',
          resource_type: 'school_material',
          resource_id: req.params.moduleId,
        },
        req.log,
      );

      const { rows } = await db.query(
        `UPDATE club.school_didactic_modules
         SET title = COALESCE($2, title),
             description = COALESCE($3, description),
             sort_order = COALESCE($4, sort_order),
             target_level = COALESCE($5, target_level),
             updated_by = $6
         WHERE id = $1 AND status = 'active'
         RETURNING *`,
        [
          req.params.moduleId,
          req.body.title?.trim() ?? null,
          req.body.description ?? null,
          req.body.sort_order ?? null,
          req.body.target_level ?? null,
          req.user!.id,
        ],
      );
      if (rows.length === 0) {
        throw new AppError(404, 'MODULE_NOT_FOUND', 'School didactic module not found.');
      }
      return { module: serializeDates(rows[0]) };
    },
  );

  r.delete(
    '/api/v1/school-materials/modules/:moduleId',
    {
      schema: {
        tags: ['School Didactics'],
        summary: 'Archive (soft-delete) a Layer 1 general school didactic module',
        params: z.object({ moduleId: z.string().uuid() }),
      },
    },
    async (req) => {
      await assertRbac(
        {
          user_id: req.user!.id,
          school_role: req.user!.schoolRole,
          action: 'school_material.manage',
          resource_type: 'school_material',
          resource_id: req.params.moduleId,
        },
        req.log,
      );

      const activeMats = await db.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count
         FROM club.school_didactic_materials
         WHERE module_id = $1 AND status = 'active'`,
        [req.params.moduleId],
      );
      if (Number(activeMats.rows[0].count) > 0) {
        throw new AppError(
          409,
          'MODULE_NOT_EMPTY',
          'Nuk mund të arkivohet një modul që ka materiale aktive. Arkivoni ose zhvendosni materialet më parë.',
        );
      }

      const { rows } = await db.query(
        `UPDATE club.school_didactic_modules
         SET status = 'archived', updated_by = $2
         WHERE id = $1 AND status = 'active'
         RETURNING id`,
        [req.params.moduleId, req.user!.id],
      );
      if (rows.length === 0) {
        throw new AppError(404, 'MODULE_NOT_FOUND', 'School didactic module not found.');
      }
      return { ok: true };
    },
  );

  // =========================================================================
  // Permbledhje e progresit te leximit te Shtreses 1 (per vete ose staf)
  // =========================================================================
  r.get(
    '/api/v1/school-materials/progress/summary',
    {
      schema: {
        tags: ['School Didactics'],
        summary: 'Get reading/completion progress summary for Layer 1 general didactic materials',
        querystring: z.object({
          target_level: TargetLevelSchema.default('easy'),
          user_id: z.string().uuid().optional(),
        }),
      },
    },
    async (req) => {
      let targetUserId = req.user!.id;
      if (req.query.user_id && req.query.user_id !== req.user!.id) {
        await assertRbac(
          {
            user_id: req.user!.id,
            school_role: req.user!.schoolRole,
            action: 'material_progress.read_all',
            resource_type: 'school_material',
          },
          req.log,
        );
        targetUserId = req.query.user_id;
      }

      const { rows } = await db.query<{
        total_published: string;
        required_total: string;
        in_progress_count: string;
        completed_total: string;
        required_completed: string;
      }>(
        `SELECT
           COUNT(*)::text AS total_published,
           COUNT(*) FILTER (WHERE sm.is_required_for_level_up = TRUE)::text AS required_total,
           COUNT(*) FILTER (WHERE p.status = 'in_progress')::text AS in_progress_count,
           COUNT(*) FILTER (WHERE p.status = 'completed')::text AS completed_total,
           COUNT(*) FILTER (WHERE sm.is_required_for_level_up = TRUE AND p.status = 'completed')::text AS required_completed
         FROM club.school_didactic_materials sm
         JOIN club.school_didactic_modules m ON m.id = sm.module_id
         LEFT JOIN club.student_school_material_progress p
           ON p.school_material_id = sm.id AND p.user_id = $1
         WHERE sm.status = 'active'
           AND sm.visibility = 'published'
           AND m.status = 'active'
           AND (sm.target_level = $2 OR sm.target_level = 'all')`,
        [targetUserId, req.query.target_level],
      );

      const s = rows[0];
      return {
        user_id: targetUserId,
        target_level: req.query.target_level,
        total_published: Number(s.total_published),
        required_total: Number(s.required_total),
        in_progress_count: Number(s.in_progress_count),
        completed_total: Number(s.completed_total),
        required_completed: Number(s.required_completed),
      };
    },
  );

  // =========================================================================
  // Materialet e Shtreses 1 (CRUD + Download + Open + Complete)
  // =========================================================================
  r.get(
    '/api/v1/school-materials',
    {
      schema: {
        tags: ['School Didactics'],
        summary: 'List Layer 1 general school didactic materials enriched with current user progress',
        querystring: z.object({
          module_id: z.string().uuid().optional(),
          target_level: TargetLevelSchema.optional(),
          visibility: z.enum(['draft', 'published']).optional(),
        }),
      },
    },
    async (req) => {
      const isManager = await canManageSchoolMaterials(req.user!, req.log);
      const params: unknown[] = [req.user!.id];
      const conditions: string[] = [`sm.status = 'active'`, `mod.status = 'active'`];

      if (!isManager) {
        conditions.push(`sm.visibility = 'published'`);
      } else if (req.query.visibility) {
        params.push(req.query.visibility);
        conditions.push(`sm.visibility = $${params.length}`);
      }

      if (req.query.module_id) {
        params.push(req.query.module_id);
        conditions.push(`sm.module_id = $${params.length}::uuid`);
      }
      if (req.query.target_level) {
        params.push(req.query.target_level);
        conditions.push(`(sm.target_level = $${params.length} OR sm.target_level = 'all')`);
      }

      const { rows } = await db.query<{
        progress_status: 'in_progress' | 'completed' | null;
        first_opened_at: string | null;
        last_opened_at: string | null;
        completed_at: string | null;
      } & Record<string, unknown>>(
        `SELECT sm.*,
                mod.title AS module_title,
                p.status AS progress_status,
                p.first_opened_at,
                p.last_opened_at,
                p.completed_at,
                (SELECT f.id FROM club.stored_files f
                 WHERE f.owner_type = 'school_material' AND f.owner_id = sm.id AND f.upload_status = 'available'
                 ORDER BY f.version_seq DESC, f.created_at DESC LIMIT 1) AS latest_file_id
         FROM club.school_didactic_materials sm
         JOIN club.school_didactic_modules mod ON mod.id = sm.module_id
         LEFT JOIN club.student_school_material_progress p
           ON p.school_material_id = sm.id AND p.user_id = $1
         WHERE ${conditions.join(' AND ')}
         ORDER BY mod.sort_order ASC, sm.created_at DESC`,
        params,
      );

      return {
        items: rows.map((row) => {
          const { progress_status, first_opened_at, last_opened_at, completed_at, ...rest } = row;
          return {
            ...serializeDates(rest),
            my_progress: progress_status
              ? {
                  status: progress_status,
                  first_opened_at: first_opened_at ? new Date(first_opened_at).toISOString() : null,
                  last_opened_at: last_opened_at ? new Date(last_opened_at).toISOString() : null,
                  completed_at: completed_at ? new Date(completed_at).toISOString() : null,
                }
              : null,
          };
        }),
      };
    },
  );

  r.post(
    '/api/v1/school-materials',
    {
      schema: {
        tags: ['School Didactics'],
        summary: 'Create a Layer 1 general school didactic material (direct publish without extra approval)',
        body: z.object({
          module_id: z.string().uuid(),
          title: z.string().min(2).max(255),
          description: z.string().default(''),
          content_body: z.string().default(''),
          external_url: z
            .string()
            .url()
            .refine((u) => /^https?:\/\//i.test(u), 'URL must use http or https')
            .nullable()
            .optional(),
          target_level: TargetLevelSchema.default('easy'),
          is_required_for_level_up: z.boolean().default(true),
          visibility: z.enum(['draft', 'published']).default('published'),
        }),
      },
    },
    async (req, reply) => {
      await assertRbac(
        {
          user_id: req.user!.id,
          school_role: req.user!.schoolRole,
          action: 'school_material.manage',
          resource_type: 'school_material',
        },
        req.log,
      );

      const modCheck = await db.query(
        `SELECT 1 FROM club.school_didactic_modules WHERE id = $1 AND status = 'active'`,
        [req.body.module_id],
      );
      if (modCheck.rows.length === 0) {
        throw new AppError(404, 'MODULE_NOT_FOUND', 'Active school didactic module not found.');
      }

      const publishedAt = req.body.visibility === 'published' ? new Date().toISOString() : null;
      const { rows } = await db.query(
        `INSERT INTO club.school_didactic_materials
           (module_id, title, description, content_body, external_url, target_level,
            is_required_for_level_up, visibility, status, published_at, created_by, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'active', $9, $10, $10)
         RETURNING *`,
        [
          req.body.module_id,
          req.body.title.trim(),
          req.body.description,
          req.body.content_body,
          req.body.external_url ?? null,
          req.body.target_level,
          req.body.is_required_for_level_up,
          req.body.visibility,
          publishedAt,
          req.user!.id,
        ],
      );

      await emitAuditLog(
        {
          actorId: req.user!.id,
          action: 'school_didactic_material.created',
          resourceType: 'school_material',
          resourceId: String(rows[0].id),
          metadata: {
            module_id: req.body.module_id,
            visibility: req.body.visibility,
            target_level: req.body.target_level,
          },
        },
        req.log,
      );

      return reply.code(201).send({ material: serializeDates(rows[0]) });
    },
  );

  r.get(
    '/api/v1/school-materials/:materialId',
    {
      schema: {
        tags: ['School Didactics'],
        summary: 'Get a Layer 1 material with attached files (auto-marks in_progress for students)',
        params: z.object({ materialId: z.string().uuid() }),
      },
    },
    async (req) => {
      const { rows } = await db.query<{
        id: string;
        visibility: 'draft' | 'published';
      } & Record<string, unknown>>(
        `SELECT sm.*, mod.title AS module_title
         FROM club.school_didactic_materials sm
         JOIN club.school_didactic_modules mod ON mod.id = sm.module_id
         WHERE sm.id = $1 AND sm.status = 'active' AND mod.status = 'active'`,
        [req.params.materialId],
      );
      if (rows.length === 0) {
        throw new AppError(404, 'MATERIAL_NOT_FOUND', 'School didactic material not found.');
      }
      const material = rows[0];

      if (material.visibility !== 'published') {
        await assertRbac(
          {
            user_id: req.user!.id,
            school_role: req.user!.schoolRole,
            action: 'school_material.manage',
            resource_type: 'school_material',
            resource_id: material.id,
          },
          req.log,
        );
      }

      // Per nxenesit, hapja e udhezuesit regjistron automatikisht first_opened_at (status = 'in_progress')
      let myProgress = null;
      if (material.visibility === 'published' && req.user!.schoolRole === 'Nxenes') {
        myProgress = await recordSchoolMaterialProgress(req.user!.id, material.id, 'open');
      } else {
        const progRes = await db.query(
          `SELECT status, first_opened_at, last_opened_at, completed_at
           FROM club.student_school_material_progress
           WHERE user_id = $1 AND school_material_id = $2`,
          [req.user!.id, material.id],
        );
        myProgress = progRes.rows[0] ? serializeDates(progRes.rows[0]) : null;
      }

      const filesRes = await db.query(
        `SELECT id, logical_file_key, version_seq, original_filename, mime_type,
                size_bytes::text AS size_bytes, storage_version_id, created_at
         FROM club.stored_files
         WHERE owner_type = 'school_material' AND owner_id = $1 AND upload_status = 'available'
         ORDER BY version_seq DESC, created_at DESC`,
        [material.id],
      );

      return {
        material: serializeDates(material),
        my_progress: myProgress,
        files: filesRes.rows.map((f) => ({
          ...f,
          size_bytes: Number(f.size_bytes),
          created_at: new Date(f.created_at as string).toISOString(),
        })),
      };
    },
  );

  r.patch(
    '/api/v1/school-materials/:materialId',
    {
      schema: {
        tags: ['School Didactics'],
        summary: 'Update a Layer 1 general school didactic material',
        params: z.object({ materialId: z.string().uuid() }),
        body: z.object({
          module_id: z.string().uuid().optional(),
          title: z.string().min(2).max(255).optional(),
          description: z.string().optional(),
          content_body: z.string().optional(),
          external_url: z
            .string()
            .url()
            .refine((u) => /^https?:\/\//i.test(u), 'URL must use http or https')
            .nullable()
            .optional(),
          target_level: TargetLevelSchema.optional(),
          is_required_for_level_up: z.boolean().optional(),
          visibility: z.enum(['draft', 'published']).optional(),
        }),
      },
    },
    async (req) => {
      await assertRbac(
        {
          user_id: req.user!.id,
          school_role: req.user!.schoolRole,
          action: 'school_material.manage',
          resource_type: 'school_material',
          resource_id: req.params.materialId,
        },
        req.log,
      );

      if (req.body.module_id) {
        const modCheck = await db.query(
          `SELECT 1 FROM club.school_didactic_modules WHERE id = $1 AND status = 'active'`,
          [req.body.module_id],
        );
        if (modCheck.rows.length === 0) {
          throw new AppError(404, 'MODULE_NOT_FOUND', 'Active school didactic module not found.');
        }
      }

      const { rows } = await db.query(
        `UPDATE club.school_didactic_materials
         SET module_id = COALESCE($2, module_id),
             title = COALESCE($3, title),
             description = COALESCE($4, description),
             content_body = COALESCE($5, content_body),
             external_url = CASE WHEN $6::boolean THEN $7::text ELSE external_url END,
             target_level = COALESCE($8, target_level),
             is_required_for_level_up = COALESCE($9, is_required_for_level_up),
             visibility = COALESCE($10, visibility),
             published_at = CASE
               WHEN $10 = 'published' THEN COALESCE(published_at, NOW())
               WHEN $10 = 'draft' THEN NULL
               ELSE published_at
             END,
             updated_by = $11
         WHERE id = $1 AND status = 'active'
         RETURNING *`,
        [
          req.params.materialId,
          req.body.module_id ?? null,
          req.body.title?.trim() ?? null,
          req.body.description ?? null,
          req.body.content_body ?? null,
          req.body.external_url !== undefined,
          req.body.external_url ?? null,
          req.body.target_level ?? null,
          req.body.is_required_for_level_up ?? null,
          req.body.visibility ?? null,
          req.user!.id,
        ],
      );
      if (rows.length === 0) {
        throw new AppError(404, 'MATERIAL_NOT_FOUND', 'School didactic material not found.');
      }

      await emitAuditLog(
        {
          actorId: req.user!.id,
          action: 'school_didactic_material.updated',
          resourceType: 'school_material',
          resourceId: req.params.materialId,
          metadata: { fields: Object.keys(req.body) },
        },
        req.log,
      );

      return { material: serializeDates(rows[0]) };
    },
  );

  r.delete(
    '/api/v1/school-materials/:materialId',
    {
      schema: {
        tags: ['School Didactics'],
        summary: 'Archive (soft-delete) a Layer 1 general school didactic material',
        params: z.object({ materialId: z.string().uuid() }),
      },
    },
    async (req) => {
      await assertRbac(
        {
          user_id: req.user!.id,
          school_role: req.user!.schoolRole,
          action: 'school_material.manage',
          resource_type: 'school_material',
          resource_id: req.params.materialId,
        },
        req.log,
      );

      const { rows } = await db.query(
        `UPDATE club.school_didactic_materials
         SET status = 'archived', updated_by = $2
         WHERE id = $1 AND status = 'active'
         RETURNING id`,
        [req.params.materialId, req.user!.id],
      );
      if (rows.length === 0) {
        throw new AppError(404, 'MATERIAL_NOT_FOUND', 'School didactic material not found.');
      }

      await emitAuditLog(
        {
          actorId: req.user!.id,
          action: 'school_didactic_material.archived',
          resourceType: 'school_material',
          resourceId: req.params.materialId,
        },
        req.log,
      );

      return { ok: true };
    },
  );

  r.get(
    '/api/v1/school-materials/:materialId/download',
    {
      schema: {
        tags: ['School Didactics'],
        summary: 'Generate Presigned GET URL for latest file of a Layer 1 material (tracks open)',
        params: z.object({ materialId: z.string().uuid() }),
      },
    },
    async (req) => {
      const matRes = await db.query<{ id: string; visibility: string }>(
        `SELECT sm.id, sm.visibility
         FROM club.school_didactic_materials sm
         JOIN club.school_didactic_modules mod ON mod.id = sm.module_id
         WHERE sm.id = $1 AND sm.status = 'active' AND mod.status = 'active'`,
        [req.params.materialId],
      );
      if (matRes.rows.length === 0) {
        throw new AppError(404, 'MATERIAL_NOT_FOUND', 'School didactic material not found.');
      }
      if (matRes.rows[0].visibility !== 'published') {
        await assertRbac(
          {
            user_id: req.user!.id,
            school_role: req.user!.schoolRole,
            action: 'school_material.manage',
            resource_type: 'school_material',
            resource_id: req.params.materialId,
          },
          req.log,
        );
      }

      const fileRes = await db.query<{
        id: string;
        storage_bucket: string;
        storage_object_key: string;
        storage_version_id: string | null;
        original_filename: string;
        mime_type: string;
        size_bytes: string;
      }>(
        `SELECT id, storage_bucket, storage_object_key, storage_version_id,
                original_filename, mime_type, size_bytes::text
         FROM club.stored_files
         WHERE owner_type = 'school_material' AND owner_id = $1 AND upload_status = 'available'
         ORDER BY version_seq DESC, created_at DESC
         LIMIT 1`,
        [req.params.materialId],
      );
      if (fileRes.rows.length === 0) {
        throw new AppError(404, 'FILE_NOT_FOUND', 'No uploaded file attached to this material.');
      }
      const file = fileRes.rows[0];

      // Regjistro hapjen (in_progress) kur nxenesi shkarkon skedarin e Shtreses 1
      if (matRes.rows[0].visibility === 'published' && req.user!.schoolRole === 'Nxenes') {
        await recordSchoolMaterialProgress(req.user!.id, req.params.materialId, 'open');
      }

      const settings = await fetchDynamicSettings(req.user!.rawToken, req.log);
      const downloadUrl = await signPresignedGetUrl({
        bucket: file.storage_bucket,
        objectKey: file.storage_object_key,
        versionId: file.storage_version_id,
        downloadFilename: file.original_filename,
        expiresInSeconds: settings.presigned_get_ttl_seconds,
      });

      return {
        file_id: file.id,
        filename: file.original_filename,
        mime_type: file.mime_type,
        size_bytes: Number(file.size_bytes),
        version_id: file.storage_version_id,
        download_url: downloadUrl,
        expires_in_seconds: settings.presigned_get_ttl_seconds,
      };
    },
  );

  // Hapi 1 i gjurmimit: sheno hapjen / leximin e nisur (p.sh. per linqe te jashtme)
  r.post(
    '/api/v1/school-materials/:materialId/open',
    {
      schema: {
        tags: ['School Didactics'],
        summary: 'Record first_opened_at / last_opened_at (status=in_progress) for a Layer 1 material',
        params: z.object({ materialId: z.string().uuid() }),
      },
    },
    async (req) => {
      const matRes = await db.query<{ id: string }>(
        `SELECT sm.id
         FROM club.school_didactic_materials sm
         JOIN club.school_didactic_modules mod ON mod.id = sm.module_id
         WHERE sm.id = $1 AND sm.status = 'active' AND mod.status = 'active' AND sm.visibility = 'published'`,
        [req.params.materialId],
      );
      if (matRes.rows.length === 0) {
        throw new AppError(404, 'MATERIAL_NOT_FOUND', 'Published school didactic material not found.');
      }

      const progress = await recordSchoolMaterialProgress(req.user!.id, req.params.materialId, 'open');
      return { progress };
    },
  );

  // Hapi 2 i gjurmimit: konfirmimi eksplicit "Sheno si te lexuar / te perfunduar"
  r.post(
    '/api/v1/school-materials/:materialId/complete',
    {
      schema: {
        tags: ['School Didactics'],
        summary: 'Explicitly mark a Layer 1 general didactic material as completed',
        params: z.object({ materialId: z.string().uuid() }),
      },
    },
    async (req) => {
      const matRes = await db.query<{ id: string }>(
        `SELECT sm.id
         FROM club.school_didactic_materials sm
         JOIN club.school_didactic_modules mod ON mod.id = sm.module_id
         WHERE sm.id = $1 AND sm.status = 'active' AND mod.status = 'active' AND sm.visibility = 'published'`,
        [req.params.materialId],
      );
      if (matRes.rows.length === 0) {
        throw new AppError(404, 'MATERIAL_NOT_FOUND', 'Published school didactic material not found.');
      }

      const progress = await recordSchoolMaterialProgress(req.user!.id, req.params.materialId, 'complete');
      // Pas perfundimit te nje materiali te Shtreses 1, verifiko promocionin Easy -> Medium ne klubet aktive
      const promotedClubs =
        req.user!.schoolRole === 'Nxenes'
          ? await tryAutoPromoteUserAcrossActiveClubs(req.user!.id, req.log)
          : [];
      return { progress, promoted_clubs: promotedClubs };
    },
  );
}
