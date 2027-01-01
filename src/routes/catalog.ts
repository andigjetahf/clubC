import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { CLUB_TEACHER_ELIGIBLE_ROLES } from '../lib/club-access.js';
import { db } from '../lib/clients.js';
import { AppError } from '../lib/errors.js';
import {
  assertRbac,
  dispatchNotification,
  emitAuditLog,
  fetchDynamicSettings,
  fetchUsersBatch,
} from '../lib/internal-clients.js';
import {
  enforceStudentProjectQuota,
  fetchDepartmentHeadOrAdminFallbackIds,
  getDepartmentById,
  isDepartmentHeadForUser,
  resolveEffectiveDepartmentLimits,
} from '../lib/departments.js';
import { getStudentClubLevel, hasRequiredLevel } from '../lib/level-engine.js';
import { ensureProjectGates } from '../lib/project-manual.js';
import { authenticateRequest } from '../plugins/jwt-auth.js';
import {
  CatalogMatchStatusSchema,
  CatalogTargetTierSchema,
  CatalogTopicStatusSchema,
} from '../schemas/common.js';

function serializeTopic(row: Record<string, unknown>) {
  const out: Record<string, unknown> = { ...row };
  for (const field of ['reviewed_at', 'created_at', 'updated_at']) {
    if (out[field] !== undefined && out[field] !== null) {
      out[field] = new Date(out[field] as string).toISOString();
    }
  }
  return out;
}

function serializeMatch(row: Record<string, unknown>) {
  const out: Record<string, unknown> = { ...row };
  for (const field of ['mentor_confirmed_at', 'dept_reviewed_at', 'created_at', 'updated_at']) {
    if (out[field] !== undefined && out[field] !== null) {
      out[field] = new Date(out[field] as string).toISOString();
    }
  }
  return out;
}

export async function catalogRoutes(app: FastifyInstance): Promise<void> {
  const r = app.withTypeProvider<ZodTypeProvider>();
  r.addHook('preHandler', authenticateRequest);

  // ===========================================================================
  // 1. Banka e Strukturuar e Temave Publike (/api/v1/catalog-topics)
  // ===========================================================================
  r.get(
    '/api/v1/catalog-topics',
    {
      schema: {
        tags: ['Project Catalog'],
        summary: 'List published project catalog topics (staff/proposers also see own pending/draft)',
        querystring: z.object({
          target_tier: CatalogTargetTierSchema.optional(),
          status: CatalogTopicStatusSchema.optional(),
          domain_category: z.string().max(64).optional(),
          department_id: z.string().uuid().optional(),
        }),
      },
    },
    async (req) => {
      const isAdmin = req.user!.schoolRole === 'Admin';
      const isShef = req.user!.schoolRole === 'Shef_Departamenti';
      const params: unknown[] = [];
      const filters: string[] = [];

      if (isAdmin) {
        if (req.query.status) {
          params.push(req.query.status);
          filters.push(`t.status = $${params.length}`);
        }
      } else if (isShef) {
        // Shef_Departamenti lexon temat published globalisht, por radha pending_approval
        // dhe temat e papublikuara kufizohen te departamentet qe ai drejton (ose propozimet e veta).
        params.push(req.user!.id);
        const uidIdx = params.length;
        if (req.query.status) {
          params.push(req.query.status);
          const statusIdx = params.length;
          if (req.query.status === 'published') {
            filters.push(`t.status = $${statusIdx}`);
          } else {
            filters.push(
              `t.status = $${statusIdx} AND ((d.head_user_id = $${uidIdx}::uuid AND d.is_active = TRUE) OR t.proposed_by = $${uidIdx}::uuid)`,
            );
          }
        } else {
          filters.push(
            `(t.status = 'published' OR (d.head_user_id = $${uidIdx}::uuid AND d.is_active = TRUE) OR t.proposed_by = $${uidIdx}::uuid)`,
          );
        }
      } else {
        params.push(req.user!.id);
        if (req.query.status) {
          params.push(req.query.status);
          filters.push(`t.status = $${params.length} AND (t.status = 'published' OR t.proposed_by = $${params.length - 1}::uuid)`);
        } else {
          filters.push(`(t.status = 'published' OR t.proposed_by = $1::uuid)`);
        }
      }

      if (req.query.target_tier) {
        params.push(req.query.target_tier);
        filters.push(`t.target_tier = $${params.length}`);
      }
      if (req.query.domain_category) {
        params.push(req.query.domain_category);
        filters.push(`t.domain_category = $${params.length}`);
      }
      if (req.query.department_id) {
        params.push(req.query.department_id);
        filters.push(`t.department_id = $${params.length}::uuid`);
      }

      const whereSql = filters.length > 0 ? `WHERE ${filters.join(' AND ')}` : '';
      const { rows } = await db.query<Record<string, unknown> & { proposed_by: string; max_parallel_teams: number; approved_matches_count: number }>(
        `SELECT t.*,
                d.name AS department_name,
                d.code AS department_code,
                (SELECT COUNT(*)::int FROM club.project_catalog_matches m
                 WHERE m.topic_id = t.id AND m.status = 'approved') AS approved_matches_count,
                (SELECT COUNT(*)::int FROM club.project_catalog_matches m
                 WHERE m.topic_id = t.id AND m.status IN ('pending_mentor', 'pending_dept')) AS pending_matches_count
         FROM club.project_catalog_topics t
         JOIN club.departments d ON d.id = t.department_id
         ${whereSql}
         ORDER BY
           CASE t.status
             WHEN 'pending_approval' THEN 1
             WHEN 'published' THEN 2
             WHEN 'draft' THEN 3
             ELSE 4
           END,
           t.created_at DESC`,
        params,
      );

      const proposers = await fetchUsersBatch(
        rows.map((row) => row.proposed_by),
        req.log,
      );

      return {
        items: rows.map((row) => ({
          ...serializeTopic(row),
          slots_remaining: Math.max(0, Number(row.max_parallel_teams) - Number(row.approved_matches_count)),
          proposer: proposers.get(row.proposed_by) ?? null,
        })),
      };
    },
  );

  r.post(
    '/api/v1/catalog-topics',
    {
      schema: {
        tags: ['Project Catalog'],
        summary: 'Publish a catalog topic (staff) or propose one (Hard/Legendary students)',
        body: z.object({
          department_id: z.string().uuid(),
          title: z.string().min(4).max(255),
          summary: z.string().max(600).default(''),
          description: z.string().max(6000).default(''),
          domain_category: z.string().min(2).max(64).default('Të tjera'),
          suggested_club_lineage_id: z.string().uuid().nullable().optional(),
          target_tier: CatalogTargetTierSchema.default('legendary'),
          required_skills: z.array(z.string().min(1).max(64)).max(20).default([]),
          max_team_size: z.number().int().min(1).max(6).default(4),
          max_parallel_teams: z.number().int().min(1).max(50).default(1),
          publish_immediately: z.boolean().default(true),
          academic_year_id: z.string().uuid().nullable().optional(),
        }),
      },
    },
    async (req, reply) => {
      const dept = await getDepartmentById(req.body.department_id, db, { requireActive: true });
      const isDeptHeadForDept = await isDepartmentHeadForUser(dept.id, req.user!);
      const isStaff = CLUB_TEACHER_ELIGIBLE_ROLES.has(req.user!.schoolRole);
      if (req.body.target_tier === 'hard' && req.body.max_team_size > 5) {
        throw new AppError(
          422,
          'INVALID_TEAM_SIZE',
          'Temat e nivelit Hard mbështesin maksimumi 5 nxënës në ekip (Legendary deri në 6).',
        );
      }

      // Vendimi #43.11: Shef_Departamenti krijon/publikon tema vetem per departamentin e vet
      if (req.user!.schoolRole === 'Shef_Departamenti' && !isDeptHeadForDept) {
        throw new AppError(
          403,
          'DEPARTMENT_SCOPE_FORBIDDEN',
          'Si Shef Departamenti, mund të krijoni ose publikoni tema katalogu vetëm për departamentet që drejtoni.',
        );
      }

      let initialStatus: 'draft' | 'pending_approval' | 'published';

      if (isStaff) {
        await assertRbac(
          {
            user_id: req.user!.id,
            school_role: req.user!.schoolRole,
            action: req.body.publish_immediately ? 'catalog.publish' : 'catalog.propose',
            resource_type: 'catalog_topic',
            is_department_head: isDeptHeadForDept,
          },
          req.log,
        );
        initialStatus = req.body.publish_immediately ? 'published' : 'draft';
      } else {
        // Nxenesit duhet te kene arritur te pakten nivelin Hard ne te pakten nje klub per te propozuar teme
        const hardCheck = await db.query(
          `SELECT 1 FROM club.student_club_levels
           WHERE user_id = $1 AND current_level IN ('hard', 'legendary')
           LIMIT 1`,
          [req.user!.id],
        );
        if (hardCheck.rows.length === 0) {
          throw new AppError(
            403,
            'LEVEL_REQUIRED',
            'Vetëm nxënësit e nivelit Hard ose Legendary mund të propozojnë tema për Katalogun Publik.',
          );
        }
        initialStatus = 'pending_approval';
      }

      const seqRes = await db.query<{ seq: string }>(
        `SELECT nextval('club.catalog_topic_code_seq')::text AS seq`,
      );
      const code = `CAT-${new Date().getUTCFullYear()}-${seqRes.rows[0].seq.padStart(3, '0')}`;

      const { rows } = await db.query<Record<string, unknown>>(
        `INSERT INTO club.project_catalog_topics
           (code, department_id, title, summary, description, domain_category, suggested_club_lineage_id,
            target_tier, required_skills, max_team_size, max_parallel_teams,
            proposed_by, proposer_type, status, academic_year_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
         RETURNING *`,
        [
          code,
          dept.id,
          req.body.title.trim(),
          req.body.summary.trim(),
          req.body.description.trim(),
          req.body.domain_category.trim(),
          req.body.suggested_club_lineage_id ?? null,
          req.body.target_tier,
          req.body.required_skills.map((s) => s.trim()).filter(Boolean),
          req.body.max_team_size,
          req.body.max_parallel_teams,
          req.user!.id,
          isStaff ? 'staff' : 'student',
          initialStatus,
          req.body.academic_year_id ?? null,
        ],
      );
      const topic = rows[0];

      if (initialStatus === 'pending_approval') {
        const deptHeads = await fetchDepartmentHeadOrAdminFallbackIds(dept.id, req.log);
        await dispatchNotification(
          {
            recipientUserIds: deptHeads,
            category: 'catalog_match',
            title: `Temë e re e propozuar në Katalog: ${code}`,
            body: `${req.user!.name} propozoi temën "${req.body.title.trim()}" për shqyrtim departamental.`,
            payload: { topic_id: String(topic.id), code },
          },
          req.log,
        );
      }

      await emitAuditLog(
        {
          actorId: req.user!.id,
          action: 'catalog_topic.created',
          resourceType: 'catalog_topic',
          resourceId: String(topic.id),
          metadata: { code, status: initialStatus, proposer_type: isStaff ? 'staff' : 'student' },
        },
        req.log,
      );

      return reply.code(201).send({ topic: serializeTopic(topic) });
    },
  );

  r.get(
    '/api/v1/catalog-topics/:topicId',
    {
      schema: {
        tags: ['Project Catalog'],
        summary: 'Get details of a single catalog topic',
        params: z.object({ topicId: z.string().uuid() }),
      },
    },
    async (req) => {
      const { rows } = await db.query<Record<string, unknown> & { department_id: string; status: string; proposed_by: string; max_parallel_teams: number; approved_matches_count: number }>(
        `SELECT t.*,
                d.name AS department_name,
                d.code AS department_code,
                (SELECT COUNT(*)::int FROM club.project_catalog_matches m
                 WHERE m.topic_id = t.id AND m.status = 'approved') AS approved_matches_count,
                (SELECT COUNT(*)::int FROM club.project_catalog_matches m
                 WHERE m.topic_id = t.id AND m.status IN ('pending_mentor', 'pending_dept')) AS pending_matches_count
         FROM club.project_catalog_topics t
         JOIN club.departments d ON d.id = t.department_id
         WHERE t.id = $1`,
        [req.params.topicId],
      );
      if (rows.length === 0) {
        throw new AppError(404, 'CATALOG_TOPIC_NOT_FOUND', 'Tema nuk u gjet në katalog.');
      }
      const topic = rows[0];
      const isTopicDeptHeadOrAdmin =
        req.user!.schoolRole === 'Admin' ||
        (await isDepartmentHeadForUser(topic.department_id, req.user!));
      if (topic.status !== 'published' && topic.proposed_by !== req.user!.id && !isTopicDeptHeadOrAdmin) {
        throw new AppError(403, 'FORBIDDEN', 'Kjo temë nuk është publikuar ende.');
      }
      return {
        topic: {
          ...serializeTopic(topic),
          slots_remaining: Math.max(0, Number(topic.max_parallel_teams) - Number(topic.approved_matches_count)),
        },
      };
    },
  );

  r.patch(
    '/api/v1/catalog-topics/:topicId',
    {
      schema: {
        tags: ['Project Catalog'],
        summary: 'Update a catalog topic (owner while draft/rejected, or Shef_Departamenti/Admin)',
        params: z.object({ topicId: z.string().uuid() }),
        body: z.object({
          department_id: z.string().uuid().optional(),
          title: z.string().min(4).max(255).optional(),
          summary: z.string().max(600).optional(),
          description: z.string().max(6000).optional(),
          domain_category: z.string().min(2).max(64).optional(),
          target_tier: CatalogTargetTierSchema.optional(),
          required_skills: z.array(z.string().min(1).max(64)).max(20).optional(),
          max_team_size: z.number().int().min(1).max(6).optional(),
          max_parallel_teams: z.number().int().min(1).max(50).optional(),
          status: z.enum(['draft', 'published', 'archived']).optional(),
        }),
      },
    },
    async (req) => {
      const existingRes = await db.query<{
        id: string;
        department_id: string;
        proposed_by: string;
        status: string;
        target_tier: 'hard' | 'legendary';
        max_team_size: number;
      }>(
        `SELECT id, department_id, proposed_by, status, target_tier, max_team_size
         FROM club.project_catalog_topics
         WHERE id = $1`,
        [req.params.topicId],
      );
      if (existingRes.rows.length === 0) {
        throw new AppError(404, 'CATALOG_TOPIC_NOT_FOUND', 'Tema nuk u gjet.');
      }
      const existing = existingRes.rows[0];
      const isDeptHeadForTopic = await isDepartmentHeadForUser(existing.department_id, req.user!);
      const isTopicDeptManager = req.user!.schoolRole === 'Admin' || isDeptHeadForTopic;

      if (
        req.body.department_id !== undefined &&
        req.body.department_id !== existing.department_id
      ) {
        if (req.user!.schoolRole !== 'Admin') {
          throw new AppError(
            403,
            'FORBIDDEN',
            'Vetëm Admin mund ta zhvendosë temën në një departament tjetër.',
          );
        }
        await getDepartmentById(req.body.department_id, db, { requireActive: true });
      }

      // Kontrolli RBAC ne routeC (catalog.match_approve vetem per Shefin e ketij departamenti / Admin)
      await assertRbac(
        {
          user_id: req.user!.id,
          school_role: req.user!.schoolRole,
          action: isTopicDeptManager ? 'catalog.match_approve' : 'catalog.propose',
          resource_type: 'catalog_topic',
          resource_id: existing.id,
          is_department_head: isDeptHeadForTopic,
        },
        req.log,
      );

      // Propozuesit (Nxenes / Mesues ose Shef i departamentit tjeter) modifikojne vetem temen e tyre draft/rejected
      if (!isTopicDeptManager) {
        if (existing.proposed_by !== req.user!.id) {
          throw new AppError(403, 'FORBIDDEN', 'Nuk mund të modifikoni këtë temë.');
        }
        if (existing.status !== 'draft' && existing.status !== 'rejected') {
          throw new AppError(
            409,
            'TOPIC_LOCKED',
            'Temat e dërguara për miratim, të publikuara ose të arkivuara mund të modifikohen vetëm nga Shefi i Departamentit përkatës ose Admin.',
          );
        }
        if (req.body.status === 'published' || req.body.status === 'archived') {
          throw new AppError(
            403,
            'FORBIDDEN',
            'Vetëm Shefi i Departamentit ose Admin mund ta publikojnë ose arkivojnë temën në këtë hap.',
          );
        }
      }

      // Ri-valido kufirin e ekipit sipas target_tier pas bashkimit me vlerat ekzistuese
      const nextTier = req.body.target_tier ?? existing.target_tier;
      const nextMaxTeamSize = req.body.max_team_size ?? existing.max_team_size;
      if (nextTier === 'hard' && nextMaxTeamSize > 5) {
        throw new AppError(
          422,
          'INVALID_TEAM_SIZE',
          'Temat e nivelit Hard nuk mund të kenë ekip më të madh se 5 nxënës.',
        );
      }

      const { rows } = await db.query(
        `UPDATE club.project_catalog_topics
         SET department_id = COALESCE($2::uuid, department_id),
             title = COALESCE($3, title),
             summary = COALESCE($4, summary),
             description = COALESCE($5, description),
             domain_category = COALESCE($6, domain_category),
             target_tier = COALESCE($7, target_tier),
             required_skills = COALESCE($8, required_skills),
             max_team_size = COALESCE($9, max_team_size),
             max_parallel_teams = COALESCE($10, max_parallel_teams),
             status = COALESCE($11, status)
         WHERE id = $1
         RETURNING *`,
        [
          existing.id,
          req.body.department_id ?? null,
          req.body.title?.trim() ?? null,
          req.body.summary !== undefined ? req.body.summary.trim() : null,
          req.body.description !== undefined ? req.body.description.trim() : null,
          req.body.domain_category?.trim() ?? null,
          req.body.target_tier ?? null,
          req.body.required_skills ?? null,
          req.body.max_team_size ?? null,
          req.body.max_parallel_teams ?? null,
          req.body.status ?? null,
        ],
      );
      return { topic: serializeTopic(rows[0]) };
    },
  );

  r.delete(
    '/api/v1/catalog-topics/:topicId',
    {
      schema: {
        tags: ['Project Catalog'],
        summary: 'Archive a catalog topic (soft-delete)',
        params: z.object({ topicId: z.string().uuid() }),
      },
    },
    async (req) => {
      const topicRes = await db.query<{ department_id: string }>(
        `SELECT department_id FROM club.project_catalog_topics WHERE id = $1`,
        [req.params.topicId],
      );
      if (topicRes.rows.length === 0) {
        throw new AppError(404, 'CATALOG_TOPIC_NOT_FOUND', 'Tema nuk u gjet.');
      }
      await assertRbac(
        {
          user_id: req.user!.id,
          school_role: req.user!.schoolRole,
          action: 'catalog.match_approve',
          resource_type: 'catalog_topic',
          resource_id: req.params.topicId,
          is_department_head: await isDepartmentHeadForUser(topicRes.rows[0].department_id, req.user!),
        },
        req.log,
      );
      await db.query(
        `UPDATE club.project_catalog_topics SET status = 'archived' WHERE id = $1`,
        [req.params.topicId],
      );
      return { ok: true };
    },
  );

  // Miratim/Refuzim i temave te propozuara nga nxenesit (Shef_Departamenti / Admin)
  r.post(
    '/api/v1/catalog-topics/:topicId/review',
    {
      schema: {
        tags: ['Project Catalog'],
        summary: 'Approve or reject a student-proposed catalog topic',
        params: z.object({ topicId: z.string().uuid() }),
        body: z.object({
          decision: z.enum(['approve', 'reject']),
          review_note: z.string().max(1000).default(''),
        }),
      },
    },
    async (req) => {
      // Separation of Duties + verifikim i departamentit te temes (Shefi i departamentit perkates ose Admin)
      const topicCheckRes = await db.query<{ department_id: string; proposed_by: string; status: string }>(
        `SELECT department_id, proposed_by, status FROM club.project_catalog_topics WHERE id = $1`,
        [req.params.topicId],
      );
      if (topicCheckRes.rows.length === 0) {
        throw new AppError(404, 'CATALOG_TOPIC_NOT_FOUND', 'Tema nuk u gjet.');
      }
      await assertRbac(
        {
          user_id: req.user!.id,
          school_role: req.user!.schoolRole,
          action: 'catalog.match_approve',
          resource_type: 'catalog_topic',
          resource_id: req.params.topicId,
          is_department_head: await isDepartmentHeadForUser(topicCheckRes.rows[0].department_id, req.user!),
        },
        req.log,
      );
      const note = req.body.review_note.trim();
      if (req.body.decision === 'reject' && !note) {
        throw new AppError(400, 'REVIEW_NOTE_REQUIRED', 'Shënimi është i detyrueshëm kur refuzohet një temë.');
      }
      if (topicCheckRes.rows[0].status !== 'pending_approval') {
        throw new AppError(409, 'INVALID_STATUS_TRANSITION', 'Tema nuk është në pritje miratimi.');
      }
      if (
        req.user!.schoolRole !== 'Admin' &&
        topicCheckRes.rows[0].proposed_by === req.user!.id
      ) {
        throw new AppError(
          403,
          'SELF_APPROVAL_FORBIDDEN',
          'Nuk mund të miratoni ose refuzoni temën që e keni propozuar vetë.',
        );
      }

      const nextStatus = req.body.decision === 'approve' ? 'published' : 'rejected';
      const { rows } = await db.query<Record<string, unknown> & { proposed_by: string; title: string; code: string }>(
        `UPDATE club.project_catalog_topics
         SET status = $2,
             reviewed_by = $3,
             reviewed_at = NOW(),
             review_note = $4
         WHERE id = $1 AND status = 'pending_approval'
         RETURNING *`,
        [req.params.topicId, nextStatus, req.user!.id, note],
      );
      if (rows.length === 0) {
        throw new AppError(409, 'INVALID_STATUS_TRANSITION', 'Tema nuk është në pritje miratimi.');
      }
      const topic = rows[0];
      await dispatchNotification(
        {
          recipientUserIds: [topic.proposed_by],
          category: 'catalog_match',
          title:
            req.body.decision === 'approve'
              ? `Tema juaj u publikua në katalog: ${topic.code}`
              : `Tema juaj u refuzua: ${topic.code}`,
          body:
            req.body.decision === 'approve'
              ? `Tema "${topic.title}" u aprovua dhe u publikua në Katalogun Publik.`
              : `Tema "${topic.title}" u refuzua. Arsyeja: ${note}`,
          payload: { topic_id: req.params.topicId, decision: req.body.decision },
        },
        req.log,
      );
      return { topic: serializeTopic(topic) };
    },
  );

  // ===========================================================================
  // 2. Mekanizmi "Match" (pending_mentor -> pending_dept -> approved + krijim projekti)
  // ===========================================================================
  r.get(
    '/api/v1/catalog-matches',
    {
      schema: {
        tags: ['Project Catalog'],
        summary: 'List catalog match applications visible to the current user',
        querystring: z.object({
          status: CatalogMatchStatusSchema.optional(),
          topic_id: z.string().uuid().optional(),
          club_id: z.string().uuid().optional(),
        }),
      },
    },
    async (req) => {
      const isAdmin = req.user!.schoolRole === 'Admin';
      const isShef = req.user!.schoolRole === 'Shef_Departamenti';
      const params: unknown[] = [];
      const filters: string[] = [];

      // Vendimi #43.7: Match-i i drejtohet Shefit te departamentit te temes (td.head_user_id).
      // Per radhen pending_dept, Shef_Departamenti sheh vetem Match-et ku ai drejton departamentin e temes.
      if (!isAdmin) {
        params.push(req.user!.id);
        const uidIdx = params.length;
        if (isShef && req.query.status === 'pending_dept') {
          filters.push(`(td.head_user_id = $${uidIdx}::uuid AND td.is_active = TRUE)`);
        } else {
          filters.push(
            `(
               m.lead_student_id = $${uidIdx}::uuid
               OR $${uidIdx}::uuid = ANY(m.proposed_member_ids)
               OR $${uidIdx}::uuid = ANY(m.proposed_mentor_ids)
               OR EXISTS (
                 SELECT 1 FROM club.club_members cm
                 WHERE cm.club_id = m.club_id
                   AND cm.user_id = $${uidIdx}::uuid
                   AND cm.status = 'active'
                   AND cm.member_role = 'primary_teacher'
               )
               ${isShef ? `OR (td.head_user_id = $${uidIdx}::uuid AND td.is_active = TRUE) OR (cd.head_user_id = $${uidIdx}::uuid AND cd.is_active = TRUE)` : ''}
             )`,
          );
        }
      }
      if (req.query.status) {
        params.push(req.query.status);
        filters.push(`m.status = $${params.length}`);
      }
      if (req.query.topic_id) {
        params.push(req.query.topic_id);
        filters.push(`m.topic_id = $${params.length}`);
      }
      if (req.query.club_id) {
        params.push(req.query.club_id);
        filters.push(`m.club_id = $${params.length}`);
      }

      const whereSql = filters.length > 0 ? `WHERE ${filters.join(' AND ')}` : '';
      const { rows } = await db.query<
        Record<string, unknown> & {
          lead_student_id: string;
          proposed_member_ids: string[];
          proposed_mentor_ids: string[];
          topic_department_head_id?: string | null;
        }
      >(
        `SELECT m.*,
                t.code AS topic_code,
                t.title AS topic_title,
                t.target_tier AS topic_target_tier,
                t.department_id AS topic_department_id,
                td.name AS topic_department_name,
                td.head_user_id AS topic_department_head_id,
                c.name AS club_name,
                c.department_id AS club_department_id,
                cd.name AS club_department_name
         FROM club.project_catalog_matches m
         JOIN club.project_catalog_topics t ON t.id = m.topic_id
         JOIN club.departments td ON td.id = t.department_id
         JOIN club.clubs c ON c.id = m.club_id
         JOIN club.departments cd ON cd.id = c.department_id
         ${whereSql}
         ORDER BY
           CASE m.status
             WHEN 'pending_mentor' THEN 1
             WHEN 'pending_dept' THEN 2
             ELSE 3
           END,
           m.created_at DESC`,
        params,
      );

      const allUserIds = rows.flatMap((row) => [
        row.lead_student_id,
        ...(row.proposed_member_ids ?? []),
        ...(row.proposed_mentor_ids ?? []),
      ]);
      const profiles = await fetchUsersBatch(allUserIds, req.log);

      return {
        items: rows.map((row) => ({
          ...serializeMatch(row),
          // Flag per UI-ne (Hapi D2): vetem Shefi i departamentit te temes ose Admin mund ta miratoje departamentalisht
          can_dept_review:
            isAdmin || (isShef && row.topic_department_head_id === req.user!.id),
          lead_student: profiles.get(row.lead_student_id) ?? null,
          proposed_members: (row.proposed_member_ids ?? []).map((id) => profiles.get(id) ?? null).filter(Boolean),
          proposed_mentors: (row.proposed_mentor_ids ?? []).map((id) => profiles.get(id) ?? null).filter(Boolean),
        })),
      };
    },
  );

  // Aplikimi Match per nje teme te publikuar (kerkon nivel hard ose legendary + >= 1 mentor aktiv te klubit)
  r.post(
    '/api/v1/catalog-topics/:topicId/matches',
    {
      schema: {
        tags: ['Project Catalog'],
        summary: 'Apply (Match) for a published catalog topic with a team and >= 1 club mentor',
        params: z.object({ topicId: z.string().uuid() }),
        body: z.object({
          club_id: z.string().uuid(),
          proposed_member_ids: z.array(z.string().uuid()).max(5).default([]),
          proposed_mentor_ids: z.array(z.string().uuid()).min(1).max(4),
          motivation_text: z.string().min(10).max(4000),
          implementation_plan: z.string().max(4000).default(''),
        }),
      },
    },
    async (req, reply) => {
      // Admin nuk lejohet te aplikoje vete si lead_student_id ne Match
      if (req.user!.schoolRole !== 'Nxenes') {
        throw new AppError(403, 'ONLY_STUDENTS_APPLY', 'Vetëm nxënësit mund të aplikojnë (Match) për tema të katalogut.');
      }

      // Verifiko klubin dhe kontrollo lejen catalog.match_apply ne routeC (zbaton Archived Guard)
      const clubRes = await db.query<{
        id: string;
        academic_year_id: string;
        department_id: string;
        name: string;
        club_lineage_id: string;
        status: 'draft' | 'pending_approval' | 'active' | 'rejected' | 'archived';
      }>(
        `SELECT id, academic_year_id, department_id, name, club_lineage_id, status
         FROM club.clubs WHERE id = $1`,
        [req.body.club_id],
      );
      if (clubRes.rows.length === 0) {
        throw new AppError(404, 'CLUB_NOT_FOUND', 'Klubi nuk u gjet.');
      }
      const club = clubRes.rows[0];
      await assertRbac(
        {
          user_id: req.user!.id,
          school_role: req.user!.schoolRole,
          action: 'catalog.match_apply',
          resource_type: 'catalog_match',
          resource_id: req.params.topicId,
          club_id: club.id,
          club_status: club.status,
        },
        req.log,
      );

      const topicRes = await db.query<{
        id: string;
        code: string;
        title: string;
        target_tier: 'hard' | 'legendary';
        status: string;
        max_team_size: number;
        max_parallel_teams: number;
        approved_matches_count: number;
      }>(
        `SELECT t.id, t.code, t.title, t.target_tier, t.status, t.max_team_size, t.max_parallel_teams,
                (SELECT COUNT(*)::int FROM club.project_catalog_matches m
                 WHERE m.topic_id = t.id AND m.status = 'approved') AS approved_matches_count
         FROM club.project_catalog_topics t
         WHERE t.id = $1`,
        [req.params.topicId],
      );
      if (topicRes.rows.length === 0) {
        throw new AppError(404, 'CATALOG_TOPIC_NOT_FOUND', 'Tema nuk u gjet.');
      }
      const topic = topicRes.rows[0];
      if (topic.status !== 'published') {
        throw new AppError(409, 'TOPIC_NOT_PUBLISHED', 'Aplikimi Match lejohet vetëm për temat e publikuara.');
      }
      if (topic.approved_matches_count >= topic.max_parallel_teams) {
        throw new AppError(
          409,
          'TOPIC_SLOTS_FULL',
          'Kjo temë ka plotësuar kuotën maksimale të ekipeve të aprovuara dhe nuk pranon më aplikime.',
        );
      }

      if (club.status !== 'active') {
        throw new AppError(409, 'CLUB_NOT_ACTIVE', 'Klubi duhet të jetë aktiv për të hapur një Match.');
      }

      // Dedupliko anetaret (hiq lead_student_id nga proposed_member_ids)
      const uniqueMembers = Array.from(
        new Set(req.body.proposed_member_ids.filter((id) => id !== req.user!.id)),
      );
      const uniqueMentors = Array.from(new Set(req.body.proposed_mentor_ids));
      const totalTeamSize = 1 + uniqueMembers.length;
      const tierMaxCap = topic.target_tier === 'hard' ? 5 : 6;
      const effectiveMaxTeam = Math.min(topic.max_team_size, tierMaxCap);
      if (totalTeamSize > effectiveMaxTeam) {
        throw new AppError(
          422,
          'INVALID_TEAM_SIZE',
          `Madhësia e ekipit (${totalTeamSize}) tejkalon limitin e kësaj teme (${effectiveMaxTeam}).`,
        );
      }

      // Verifiko qe aplikuesi eshte anetar aktiv me nivel Hard ose Legendary
      if (req.user!.schoolRole === 'Nxenes') {
        const leadMem = await db.query<{ member_role: string }>(
          `SELECT member_role FROM club.club_members
           WHERE club_id = $1 AND user_id = $2 AND status = 'active'`,
          [club.id, req.user!.id],
        );
        if (leadMem.rows.length === 0) {
          throw new AppError(403, 'NOT_CLUB_MEMBER', 'Duhet të jeni anëtar aktiv i klubit të zgjedhur.');
        }
        const leadLevel = await getStudentClubLevel(db, req.user!.id, club.club_lineage_id);
        if (!hasRequiredLevel(leadLevel.current_level, 'hard')) {
          throw new AppError(
            403,
            'LEVEL_REQUIRED',
            `Për të aplikuar (Match) në Katalogun Publik kërkohet të paktën niveli "hard" (niveli juaj aktual: "${leadLevel.current_level}").`,
          );
        }
      }

      // Verifiko anetaret e propozuar te ekipit (nxenes aktiv me nivel Hard+)
      for (const memberId of uniqueMembers) {
        const memRes = await db.query<{ member_role: string }>(
          `SELECT member_role FROM club.club_members
           WHERE club_id = $1 AND user_id = $2 AND status = 'active'`,
          [club.id, memberId],
        );
        if (
          memRes.rows.length === 0 ||
          (memRes.rows[0].member_role !== 'student' && memRes.rows[0].member_role !== 'coordinator')
        ) {
          throw new AppError(422, 'INVALID_TEAM_MEMBER', 'Të gjithë anëtarët e ekipit duhet të jenë nxënës aktivë të klubit.');
        }
        const lvl = await getStudentClubLevel(db, memberId, club.club_lineage_id);
        if (!hasRequiredLevel(lvl.current_level, 'hard')) {
          throw new AppError(
            403,
            'TEAM_MEMBER_LEVEL_REQUIRED',
            'Çdo anëtar i propozuar i ekipit duhet të ketë të paktën nivelin "hard" në këtë klub.',
          );
        }
      }

      // Verifiko mentoret e propozuar (mesues aktiv primary_teacher/mentor ne kete klub)
      for (const mentorId of uniqueMentors) {
        const mRes = await db.query<{ member_role: string }>(
          `SELECT member_role FROM club.club_members
           WHERE club_id = $1 AND user_id = $2 AND status = 'active'`,
          [club.id, mentorId],
        );
        if (
          mRes.rows.length === 0 ||
          (mRes.rows[0].member_role !== 'mentor' && mRes.rows[0].member_role !== 'primary_teacher')
        ) {
          throw new AppError(
            422,
            'INVALID_MENTOR_MEMBER',
            'Mentorët e propozuar duhet të jenë mësues aktivë (Mentor ose Primar) të klubit të zgjedhur.',
          );
        }
      }

      // Verifiko kuoten max_projects_per_student te departamentit per aplikuesin dhe cdo anetar te propozuar
      const globalSettings = await fetchDynamicSettings(req.user!.rawToken, req.log);
      const clubDept = await getDepartmentById(club.department_id, db);
      const deptLimits = resolveEffectiveDepartmentLimits(clubDept, globalSettings);
      const quotaClient = await db.connect();
      try {
        for (const studentId of [req.user!.id, ...uniqueMembers]) {
          await enforceStudentProjectQuota(quotaClient, {
            userId: studentId,
            academicYearId: club.academic_year_id,
            departmentId: club.department_id,
            maxProjectsPerStudent: deptLimits.max_projects_per_student,
            actorIsSelf: studentId === req.user!.id,
          });
        }
      } finally {
        quotaClient.release();
      }

      const { rows } = await db.query<Record<string, unknown>>(
        `INSERT INTO club.project_catalog_matches
           (topic_id, club_id, lead_student_id, proposed_member_ids, proposed_mentor_ids,
            motivation_text, implementation_plan, status)
         VALUES ($1, $2, $3, $4::uuid[], $5::uuid[], $6, $7, 'pending_mentor')
         RETURNING *`,
        [
          topic.id,
          club.id,
          req.user!.id,
          uniqueMembers,
          uniqueMentors,
          req.body.motivation_text.trim(),
          req.body.implementation_plan.trim(),
        ],
      );
      const match = rows[0];

      await dispatchNotification(
        {
          recipientUserIds: uniqueMentors,
          category: 'catalog_match',
          title: `Kërkesë mentorimi Match: ${topic.code}`,
          body: `${req.user!.name} aplikoi për temën "${topic.title}" (${club.name}) dhe ju propozoi si mentor.`,
          payload: { match_id: String(match.id), topic_id: topic.id, club_id: club.id },
        },
        req.log,
      );
      await emitAuditLog(
        {
          actorId: req.user!.id,
          action: 'catalog_match.applied',
          resourceType: 'catalog_match',
          resourceId: String(match.id),
          metadata: { topic_id: topic.id, club_id: club.id, mentor_count: uniqueMentors.length },
        },
        req.log,
      );

      return reply.code(201).send({ match: serializeMatch(match) });
    },
  );

  // Hapi 1 i Match: Konfirmimi i mentorit (pending_mentor -> pending_dept ose rejected)
  r.post(
    '/api/v1/catalog-matches/:matchId/mentor-review',
    {
      schema: {
        tags: ['Project Catalog'],
        summary: 'Confirm or reject mentor participation on a catalog match application',
        params: z.object({ matchId: z.string().uuid() }),
        body: z.object({
          decision: z.enum(['confirm', 'reject']),
          note: z.string().max(1000).default(''),
        }),
      },
    },
    async (req) => {
      const note = req.body.note.trim();
      if (req.body.decision === 'reject' && !note) {
        throw new AppError(400, 'REVIEW_NOTE_REQUIRED', 'Shënimi është i detyrueshëm kur refuzohet Match-i.');
      }

      const client = await db.connect();
      let updated: Record<string, unknown>;
      let matchMeta: {
        id: string;
        topic_id: string;
        topic_department_id: string;
        club_id: string;
        club_department_id: string;
        lead_student_id: string;
        topic_code: string;
        topic_title: string;
      };
      try {
        await client.query('BEGIN');
        const mRes = await client.query<{
          id: string;
          topic_id: string;
          topic_department_id: string;
          club_id: string;
          club_department_id: string;
          lead_student_id: string;
          proposed_mentor_ids: string[];
          status: string;
          topic_code: string;
          topic_title: string;
        }>(
          `SELECT m.*,
                  t.code AS topic_code,
                  t.title AS topic_title,
                  t.department_id AS topic_department_id,
                  c.department_id AS club_department_id
           FROM club.project_catalog_matches m
           JOIN club.project_catalog_topics t ON t.id = m.topic_id
           JOIN club.clubs c ON c.id = m.club_id
           WHERE m.id = $1
           FOR UPDATE OF m`,
          [req.params.matchId],
        );
        if (mRes.rows.length === 0) {
          throw new AppError(404, 'MATCH_NOT_FOUND', 'Aplikimi Match nuk u gjet.');
        }
        const m = mRes.rows[0];
        if (m.status !== 'pending_mentor') {
          throw new AppError(409, 'INVALID_STATUS_TRANSITION', `Aplikimi nuk është në pritje të mentorit (aktual: ${m.status}).`);
        }
        if (
          req.user!.schoolRole !== 'Admin' &&
          !m.proposed_mentor_ids.includes(req.user!.id)
        ) {
          throw new AppError(403, 'FORBIDDEN', 'Vetëm mentorët e propozuar ose Admin mund ta konfirmojnë këtë Match.');
        }

        matchMeta = {
          id: m.id,
          topic_id: m.topic_id,
          topic_department_id: m.topic_department_id,
          club_id: m.club_id,
          club_department_id: m.club_department_id,
          lead_student_id: m.lead_student_id,
          topic_code: m.topic_code,
          topic_title: m.topic_title,
        };
        const nextStatus = req.body.decision === 'confirm' ? 'pending_dept' : 'rejected';
        const { rows } = await client.query(
          `UPDATE club.project_catalog_matches
           SET status = $2,
               mentor_confirmed_by = $3,
               mentor_confirmed_at = NOW(),
               mentor_review_note = $4
           WHERE id = $1
           RETURNING *`,
          [m.id, nextStatus, req.user!.id, note],
        );
        updated = rows[0];
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }

      if (req.body.decision === 'confirm') {
        // Vendimi #43.7: Match-i i drejtohet Shefit te departamentit te temes;
        // Shefi i departamentit te klubit njoftohet si CC kur departamentet ndryshojne.
        const topicDeptHeads = await fetchDepartmentHeadOrAdminFallbackIds(matchMeta.topic_department_id, req.log);
        await dispatchNotification(
          {
            recipientUserIds: topicDeptHeads,
            category: 'catalog_match',
            title: `Match gati për aprovim: ${matchMeta.topic_code}`,
            body: `Mentori ${req.user!.name} konfirmoi kapacitetin për temën "${matchMeta.topic_title}". Pret aprovimin tuaj departamental.`,
            payload: { match_id: matchMeta.id, topic_id: matchMeta.topic_id, club_id: matchMeta.club_id },
          },
          req.log,
        );
        if (matchMeta.club_department_id !== matchMeta.topic_department_id) {
          const clubDeptHeads = await fetchDepartmentHeadOrAdminFallbackIds(matchMeta.club_department_id, req.log);
          const ccRecipients = clubDeptHeads.filter((id) => !topicDeptHeads.includes(id));
          if (ccRecipients.length > 0) {
            await dispatchNotification(
              {
                recipientUserIds: ccRecipients,
                category: 'catalog_match',
                title: `[Informim CC] Match ndër-departamental: ${matchMeta.topic_code}`,
                body: `Një ekip i klubit në departamentin tuaj aplikoi për temën "${matchMeta.topic_title}" (shqyrtohet nga departamenti i temës).`,
                payload: { match_id: matchMeta.id, topic_id: matchMeta.topic_id, club_id: matchMeta.club_id, cc: true },
              },
              req.log,
            );
          }
        }
      } else {
        await dispatchNotification(
          {
            recipientUserIds: [matchMeta.lead_student_id],
            category: 'catalog_match',
            title: `Match-i u refuzua nga mentori: ${matchMeta.topic_code}`,
            body: `Mentori ${req.user!.name} refuzoi aplikimin për "${matchMeta.topic_title}". Arsyeja: ${note}`,
            payload: { match_id: matchMeta.id, topic_id: matchMeta.topic_id },
          },
          req.log,
        );
      }
      await emitAuditLog(
        {
          actorId: req.user!.id,
          action: req.body.decision === 'confirm' ? 'catalog_match.mentor_confirmed' : 'catalog_match.mentor_rejected',
          resourceType: 'catalog_match',
          resourceId: matchMeta.id,
          metadata: { topic_id: matchMeta.topic_id, club_id: matchMeta.club_id },
        },
        req.log,
      );
      return { match: serializeMatch(updated) };
    },
  );

  // Hapi 2 i Match: Aprovimi i Shef_Departamenti -> krijon automatikisht projektin Legendary
  // dhe ben auto-promovim te kontrolluar hard -> legendary (me audit log) per nxenesit Hard
  r.post(
    '/api/v1/catalog-matches/:matchId/dept-review',
    {
      schema: {
        tags: ['Project Catalog'],
        summary: 'Approve/reject catalog match (on approve: creates Legendary project & promotes Hard->Legendary)',
        params: z.object({ matchId: z.string().uuid() }),
        body: z.object({
          decision: z.enum(['approve', 'reject']),
          note: z.string().max(1000).default(''),
        }),
      },
    },
    async (req) => {
      // Vendimi #43.7: aprovimi i Match-it i takon vetem Shefit te departamentit te temes ose Admin
      const matchDeptRes = await db.query<{ topic_department_id: string }>(
        `SELECT t.department_id AS topic_department_id
         FROM club.project_catalog_matches m
         JOIN club.project_catalog_topics t ON t.id = m.topic_id
         WHERE m.id = $1`,
        [req.params.matchId],
      );
      if (matchDeptRes.rows.length === 0) {
        throw new AppError(404, 'MATCH_NOT_FOUND', 'Aplikimi Match nuk u gjet.');
      }
      await assertRbac(
        {
          user_id: req.user!.id,
          school_role: req.user!.schoolRole,
          action: 'catalog.match_approve',
          resource_type: 'catalog_match',
          resource_id: req.params.matchId,
          is_department_head: await isDepartmentHeadForUser(
            matchDeptRes.rows[0].topic_department_id,
            req.user!,
          ),
        },
        req.log,
      );
      const note = req.body.note.trim();
      if (req.body.decision === 'reject' && !note) {
        throw new AppError(400, 'REVIEW_NOTE_REQUIRED', 'Shënimi është i detyrueshëm kur refuzohet Match-i.');
      }

      const client = await db.connect();
      let updatedMatch: Record<string, unknown>;
      let createdProjectId: string | null = null;
      let promotedUserIds: string[] = [];
      let notifyAllRecipients: string[] = [];
      let topicTitle = '';
      let topicCode = '';
      let clubId = '';

      try {
        await client.query('BEGIN');
        const mRes = await client.query<{
          id: string;
          topic_id: string;
          club_id: string;
          lead_student_id: string;
          proposed_member_ids: string[];
          proposed_mentor_ids: string[];
          mentor_confirmed_by: string | null;
          status: string;
        }>(
          `SELECT * FROM club.project_catalog_matches WHERE id = $1 FOR UPDATE`,
          [req.params.matchId],
        );
        if (mRes.rows.length === 0) {
          throw new AppError(404, 'MATCH_NOT_FOUND', 'Aplikimi Match nuk u gjet.');
        }
        const match = mRes.rows[0];
        if (match.status !== 'pending_dept') {
          throw new AppError(
            409,
            'INVALID_STATUS_TRANSITION',
            `Match-i nuk është në pritje të miratimit departamental (aktual: ${match.status}).`,
          );
        }
        // Separation of Duties: aplikuesi ose mentori konfirmues i Match-it nuk mund ta miratoje departamentalisht (pervec Admin)
        if (
          req.user!.schoolRole !== 'Admin' &&
          (match.lead_student_id === req.user!.id ||
            match.proposed_mentor_ids.includes(req.user!.id) ||
            match.mentor_confirmed_by === req.user!.id)
        ) {
          throw new AppError(
            403,
            'SELF_APPROVAL_FORBIDDEN',
            'Nuk mund të miratoni departamentalisht një aplikim Match ku jeni aplikues ose mentor.',
          );
        }
        clubId = match.club_id;

        const tRes = await client.query<{
          id: string;
          code: string;
          title: string;
          description: string;
          target_tier: 'hard' | 'legendary';
          max_team_size: number;
          max_parallel_teams: number;
        }>(
          `SELECT id, code, title, description, target_tier, max_team_size, max_parallel_teams
           FROM club.project_catalog_topics
           WHERE id = $1
           FOR UPDATE`,
          [match.topic_id],
        );
        const topic = tRes.rows[0];
        topicTitle = topic.title;
        topicCode = topic.code;

        if (req.body.decision === 'reject') {
          const { rows } = await client.query(
            `UPDATE club.project_catalog_matches
             SET status = 'rejected',
                 dept_reviewed_by = $2,
                 dept_reviewed_at = NOW(),
                 dept_review_note = $3
             WHERE id = $1
             RETURNING *`,
            [match.id, req.user!.id, note],
          );
          updatedMatch = rows[0];
          notifyAllRecipients = Array.from(
            new Set([match.lead_student_id, ...match.proposed_member_ids, ...match.proposed_mentor_ids]),
          );
        } else {
          // Ri-verifiko kuoten e temes nen FOR UPDATE
          const countRes = await client.query<{ count: string }>(
            `SELECT COUNT(*)::text AS count
             FROM club.project_catalog_matches
             WHERE topic_id = $1 AND status = 'approved'`,
            [topic.id],
          );
          if (Number(countRes.rows[0].count) >= topic.max_parallel_teams) {
            throw new AppError(
              409,
              'TOPIC_SLOTS_FULL',
              'Kuota maksimale e ekipeve për këtë temë u plotësua ndërkohë.',
            );
          }

          const cRes = await client.query<{
            id: string;
            academic_year_id: string;
            department_id: string;
            club_lineage_id: string;
            status: string;
          }>(
            `SELECT id, academic_year_id, department_id, club_lineage_id, status FROM club.clubs WHERE id = $1`,
            [match.club_id],
          );
          if (cRes.rows.length === 0 || cRes.rows[0].status !== 'active') {
            throw new AppError(409, 'CLUB_NOT_ACTIVE', 'Klubi nuk është aktiv.');
          }
          const club = cRes.rows[0];

          const teamStudents = Array.from(new Set([match.lead_student_id, ...match.proposed_member_ids]));
          const mentors = Array.from(
            new Set([
              ...match.proposed_mentor_ids,
              ...(match.mentor_confirmed_by ? [match.mentor_confirmed_by] : []),
            ]),
          );
          const isIndividual = teamStudents.length === 1;

          // Ri-verifiko kuoten max_projects_per_student per cdo nxenes te ekipit nen transaksion
          const matchGlobalSettings = await fetchDynamicSettings(req.user!.rawToken, req.log);
          const matchClubDept = await getDepartmentById(club.department_id, client);
          const matchDeptLimits = resolveEffectiveDepartmentLimits(matchClubDept, matchGlobalSettings);
          for (const studentId of teamStudents) {
            await enforceStudentProjectQuota(client, {
              userId: studentId,
              academicYearId: club.academic_year_id,
              departmentId: club.department_id,
              maxProjectsPerStudent: matchDeptLimits.max_projects_per_student,
            });
          }

          // Ri-verifiko anetaresine aktive te ekipit dhe te mentoreve ne momentin e aprovimit
          const activeStudentsRes = await client.query<{ user_id: string }>(
            `SELECT user_id FROM club.club_members
             WHERE club_id = $1
               AND user_id = ANY($2::uuid[])
               AND status = 'active'
               AND member_role IN ('student', 'coordinator')`,
            [club.id, teamStudents],
          );
          if (activeStudentsRes.rows.length !== teamStudents.length) {
            throw new AppError(
              409,
              'INVALID_TEAM_MEMBER',
              'Një ose më shumë nxënës të aplikimit Match nuk janë më anëtarë aktivë të klubit.',
            );
          }

          const activeMentorsRes = await client.query<{ user_id: string }>(
            `SELECT user_id FROM club.club_members
             WHERE club_id = $1
               AND user_id = ANY($2::uuid[])
               AND status = 'active'
               AND member_role IN ('primary_teacher', 'mentor')`,
            [club.id, mentors],
          );
          if (activeMentorsRes.rows.length !== mentors.length) {
            throw new AppError(
              409,
              'INVALID_MENTOR',
              'Një ose më shumë mentorë të aplikimit Match nuk janë më aktivë në këtë klub.',
            );
          }

          // Krijo projektin Legendary/Hard te lidhur me temen e katalogut
          const projRes = await client.query<{ id: string }>(
            `INSERT INTO club.projects
               (club_id, academic_year_id, title, description, project_type,
                project_tier, origin_type, catalog_topic_id, catalog_reference_text,
                min_team_size, max_team_size, visibility, current_status, created_by)
             VALUES ($1, $2, $3, $4, $5, $6, 'public_catalog', $7, $8, $9, $10, 'school_public', 'draft', $11)
             RETURNING id`,
            [
              club.id,
              club.academic_year_id,
              topic.title,
              topic.description,
              isIndividual ? 'individual' : 'group',
              topic.target_tier,
              topic.id,
              `${topic.code} — ${topic.title}`,
              isIndividual ? 1 : topic.target_tier === 'legendary' ? 1 : 2,
              isIndividual
                ? 1
                : Math.min(
                    topic.target_tier === 'hard' ? 5 : 6,
                    Math.max(teamStudents.length, topic.max_team_size),
                  ),
              match.lead_student_id,
            ],
          );
          createdProjectId = projRes.rows[0].id;

          // Inicializo automatikisht portat G1–G6 per projektin Hard/Legendary te krijuar nga Match
          await ensureProjectGates(client, createdProjectId);

          // Shto nxenesin aplikues si leader, te tjeret si member, dhe mentoret si mentor
          await client.query(
            `INSERT INTO club.project_members (project_id, user_id, team_role) VALUES ($1, $2, 'leader')`,
            [createdProjectId, match.lead_student_id],
          );
          for (const memberId of teamStudents.filter((id) => id !== match.lead_student_id)) {
            await client.query(
              `INSERT INTO club.project_members (project_id, user_id, team_role) VALUES ($1, $2, 'member')`,
              [createdProjectId, memberId],
            );
          }
          for (const mentorId of mentors) {
            await client.query(
              `INSERT INTO club.project_members (project_id, user_id, team_role)
               VALUES ($1, $2, 'mentor')
               ON CONFLICT (project_id, user_id) DO NOTHING`,
              [createdProjectId, mentorId],
            );
          }

          // Opsioni (a): auto-promovim i kontrolluar Hard -> Legendary gjate aprovimit te Match-it
          if (topic.target_tier === 'legendary') {
            for (const studentId of teamStudents) {
              const lvl = await getStudentClubLevel(client, studentId, club.club_lineage_id);
              if (lvl.current_level === 'hard') {
                await client.query(
                  `INSERT INTO club.student_club_levels
                     (user_id, club_lineage_id, current_level, unlocked_medium_at, unlocked_hard_at, unlocked_legendary_at, last_promoted_by)
                   VALUES ($1, $2, 'legendary', NOW(), NOW(), NOW(), $3)
                   ON CONFLICT (user_id, club_lineage_id) DO UPDATE
                   SET current_level = 'legendary',
                       unlocked_legendary_at = COALESCE(club.student_club_levels.unlocked_legendary_at, NOW()),
                       last_promoted_by = $3,
                       updated_at = NOW()`,
                  [studentId, club.club_lineage_id, req.user!.id],
                );
                await client.query(
                  `INSERT INTO club.level_promotion_logs
                     (user_id, club_lineage_id, club_id, from_level, to_level, promotion_mode, actor_id, evidence_snapshot, note)
                   VALUES ($1, $2, $3, 'hard', 'legendary', 'catalog_match_approved', $4, $5::jsonb, $6)`,
                  [
                    studentId,
                    club.club_lineage_id,
                    club.id,
                    req.user!.id,
                    JSON.stringify({ match_id: match.id, topic_id: topic.id, project_id: createdProjectId }),
                    `Auto-promovim i kontrolluar pas aprovimit të Match-it për temën ${topic.code}.`,
                  ],
                );
                promotedUserIds.push(studentId);
              }
            }
          }

          const { rows } = await client.query(
            `UPDATE club.project_catalog_matches
             SET status = 'approved',
                 dept_reviewed_by = $2,
                 dept_reviewed_at = NOW(),
                 dept_review_note = $3,
                 created_project_id = $4
             WHERE id = $1
             RETURNING *`,
            [match.id, req.user!.id, note, createdProjectId],
          );
          updatedMatch = rows[0];
          notifyAllRecipients = Array.from(new Set([...teamStudents, ...mentors]));
        }

        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }

      if (notifyAllRecipients.length > 0) {
        await dispatchNotification(
          {
            recipientUserIds: notifyAllRecipients,
            category: 'catalog_match',
            title:
              req.body.decision === 'approve'
                ? `Match u aprovua — Projekti u krijua: ${topicCode}`
                : `Match u refuzua: ${topicCode}`,
            body:
              req.body.decision === 'approve'
                ? `Match-i për temën "${topicTitle}" u aprovua nga ${req.user!.name} dhe projekti u krijua automatikisht.`
                : `Match-i për temën "${topicTitle}" u refuzua. Arsyeja: ${note}`,
            payload: { match_id: req.params.matchId, club_id: clubId, project_id: createdProjectId },
          },
          req.log,
        );
      }

      if (promotedUserIds.length > 0) {
        await dispatchNotification(
          {
            recipientUserIds: promotedUserIds,
            category: 'level_progression',
            title: 'Urime! U promovuat në nivelin Legendary',
            body: `Pas aprovimit të Match-it për temën "${topicTitle}", niveli juaj u ngrit automatikisht nga Hard në Legendary.`,
            payload: { club_id: clubId, project_id: createdProjectId, to_level: 'legendary' },
          },
          req.log,
        );
      }

      await emitAuditLog(
        {
          actorId: req.user!.id,
          action: req.body.decision === 'approve' ? 'catalog_match.approved' : 'catalog_match.rejected',
          resourceType: 'catalog_match',
          resourceId: req.params.matchId,
          metadata: { club_id: clubId, created_project_id: createdProjectId, promoted_count: promotedUserIds.length },
        },
        req.log,
      );

      return {
        match: serializeMatch(updatedMatch),
        created_project_id: createdProjectId,
        promoted_user_ids: promotedUserIds,
      };
    },
  );

  // Anulimi nga nxenesi aplikues kur eshte ende pending_mentor ose pending_dept
  r.post(
    '/api/v1/catalog-matches/:matchId/cancel',
    {
      schema: {
        tags: ['Project Catalog'],
        summary: 'Cancel a pending catalog match application (by applicant or Admin)',
        params: z.object({ matchId: z.string().uuid() }),
      },
    },
    async (req) => {
      const mRes = await db.query<{ id: string; lead_student_id: string; status: string }>(
        `SELECT id, lead_student_id, status FROM club.project_catalog_matches WHERE id = $1`,
        [req.params.matchId],
      );
      if (mRes.rows.length === 0) {
        throw new AppError(404, 'MATCH_NOT_FOUND', 'Aplikimi Match nuk u gjet.');
      }
      const m = mRes.rows[0];
      if (m.lead_student_id !== req.user!.id && req.user!.schoolRole !== 'Admin') {
        throw new AppError(403, 'FORBIDDEN', 'Vetëm aplikuesi ose Admin mund ta anulojë këtë Match.');
      }
      if (m.status !== 'pending_mentor' && m.status !== 'pending_dept') {
        throw new AppError(409, 'INVALID_STATUS_TRANSITION', 'Vetëm aplikimet në pritje mund të anulohen.');
      }
      const { rows } = await db.query(
        `UPDATE club.project_catalog_matches SET status = 'cancelled' WHERE id = $1 RETURNING *`,
        [m.id],
      );
      return { match: serializeMatch(rows[0]) };
    },
  );
}
