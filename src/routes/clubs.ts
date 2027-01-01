import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import type pg from 'pg';
import { z } from 'zod';
import {
  CLUB_TEACHER_ELIGIBLE_ROLES,
  OVERSIGHT_SCHOOL_ROLES,
  canViewUnpublishedClub,
} from '../lib/club-access.js';
import { db } from '../lib/clients.js';
import { AppError } from '../lib/errors.js';
import {
  assertRbac,
  batchCheckRbac,
  dispatchNotification,
  emitAuditLog,
  fetchClubAssignments,
  fetchDynamicSettings,
  fetchUserByIdStrict,
  fetchUserByUsername,
  fetchUsersBatch,
  invalidateUserClubsCache,
  memberRoleToRouteCode,
  revokeClubRoleAssignment,
  syncClubRoleAssignment,
  type MemberRoleDb,
  type UserSummary,
} from '../lib/internal-clients.js';
import {
  fetchDepartmentHeadOrAdminFallbackIds,
  getDepartmentById,
  isDepartmentHeadForUser,
  resolveEffectiveDepartmentLimits,
} from '../lib/departments.js';
import { captureClubStatsSnapshot, captureEquipmentSnapshot } from '../lib/club-snapshots.js';
import { getStudentClubLevel, hasRequiredLevel } from '../lib/level-engine.js';
import { enforceStudentEnrollmentPolicy } from '../lib/student-policy.js';
import { deleteStoredObjectQuietly } from '../lib/storage.js';
import { authenticateRequest, requireRoles } from '../plugins/jwt-auth.js';
import {
  ClubStatusSchema,
  EnrollmentModeSchema,
  PaginationQuerySchema,
} from '../schemas/common.js';

type ClubRow = {
  id: string;
  academic_year_id: string;
  academic_year_status: 'planned' | 'active' | 'archived';
  academic_year_code: string;
  club_lineage_id: string;
  previous_club_id: string | null;
  is_rollover: boolean;
  rollover_note: string;
  slug: string;
  name: string;
  description: string;
  category: string;
  department_id: string;
  department_name?: string;
  department_code?: string;
  enrollment_mode: 'open' | 'approval' | 'closed';
  max_members: number | null;
  status: 'draft' | 'pending_approval' | 'active' | 'rejected' | 'archived';
  created_by: string;
  reviewed_by: string | null;
  reviewed_at: string | null;
  review_note: string;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
};

async function loadClubWithYear(
  clubId: string,
  client: pg.Pool | pg.PoolClient = db,
  forUpdate = false,
): Promise<ClubRow> {
  const lock = forUpdate ? 'FOR UPDATE OF c' : '';
  const { rows } = await client.query<ClubRow>(
    `SELECT c.id, c.academic_year_id, ay.status AS academic_year_status, ay.code AS academic_year_code,
            c.club_lineage_id, c.previous_club_id, c.is_rollover, c.rollover_note,
            c.slug, c.name, c.description, c.category, c.department_id,
            d.name AS department_name, d.code AS department_code,
            c.enrollment_mode, c.max_members,
            c.status, c.created_by, c.reviewed_by, c.reviewed_at, c.review_note,
            c.archived_at, c.created_at, c.updated_at
     FROM club.clubs c
     JOIN club.academic_years ay ON ay.id = c.academic_year_id
     JOIN club.departments d ON d.id = c.department_id
     WHERE c.id = $1
     ${lock}`,
    [clubId],
  );
  if (rows.length === 0) {
    throw new AppError(404, 'CLUB_NOT_FOUND', 'Club not found.');
  }
  return rows[0];
}

function serializeClub(c: Record<string, unknown>) {
  return {
    ...c,
    reviewed_at: c.reviewed_at ? new Date(c.reviewed_at as string).toISOString() : null,
    archived_at: c.archived_at ? new Date(c.archived_at as string).toISOString() : null,
    created_at: c.created_at ? new Date(c.created_at as string).toISOString() : undefined,
    updated_at: c.updated_at ? new Date(c.updated_at as string).toISOString() : undefined,
  };
}

/**
 * Njofton Shefin e Departamentit te klubit (me fallback te Admin kur mungon ose eshte jo-aktiv ne AD)
 * kur nje klub dergohet ose ridergohet per miratim.
 */
async function notifyDepartmentHeadsOfPendingClub(
  club: { id: string; name: string; department_id: string },
  teacherName: string,
  isResubmit: boolean,
  log: Parameters<typeof fetchDepartmentHeadOrAdminFallbackIds>[1],
): Promise<void> {
  const reviewers = await fetchDepartmentHeadOrAdminFallbackIds(club.department_id, log);
  if (reviewers.length === 0) {
    log.warn({ clubId: club.id, departmentId: club.department_id }, 'No active department head or Admin found to notify for pending club approval.');
    return;
  }
  await dispatchNotification(
    {
      recipientUserIds: reviewers,
      category: 'club_approval',
      title: isResubmit
        ? `Klub i ridërguar për miratim: ${club.name}`
        : `Klub i ri në pritje miratimi: ${club.name}`,
      body: isResubmit
        ? `${teacherName} e përditësoi dhe e ridërgoi klubin "${club.name}" për miratim.`
        : `${teacherName} krijoi klubin "${club.name}" dhe pret miratimin tuaj.`,
      payload: { club_id: club.id, status: 'pending_approval', is_resubmit: isResubmit },
    },
    log,
  );
}

/**
 * Kthen ID-te unike te te gjithe anetareve aktive te klubeve te dhena,
 * per te invaliduar cache-in `auth:user_clubs:<userId>` ne authC (Redis DB 2).
 */
async function getActiveMemberUserIdsForClubs(clubIds: string[]): Promise<string[]> {
  if (clubIds.length === 0) return [];
  const { rows } = await db.query<{ user_id: string }>(
    `SELECT DISTINCT user_id
     FROM club.club_members
     WHERE club_id = ANY($1::uuid[]) AND status = 'active'`,
    [clubIds],
  );
  return rows.map((row) => row.user_id);
}

export async function clubRoutes(app: FastifyInstance): Promise<void> {
  const r = app.withTypeProvider<ZodTypeProvider>();
  r.addHook('preHandler', authenticateRequest);

  // --- Academic Years ---
  r.get(
    '/api/v1/academic-years',
    {
      schema: {
        tags: ['Academic Years'],
        summary: 'List academic years',
      },
    },
    async () => {
      const { rows } = await db.query(
        `SELECT id, code, starts_on::text AS starts_on, ends_on::text AS ends_on, status, created_at
         FROM club.academic_years
         ORDER BY starts_on DESC`,
      );
      return {
        items: rows.map((row) => ({
          ...row,
          created_at: new Date(row.created_at as string).toISOString(),
        })),
      };
    },
  );

  r.post(
    '/api/v1/academic-years',
    {
      preHandler: [requireRoles(['Admin'])],
      schema: {
        tags: ['Academic Years'],
        summary: 'Create a new academic year (e.g. 2027-2028)',
        body: z.object({
          code: z.string().min(4).max(32),
          starts_on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
          ends_on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        }),
      },
    },
    async (req, reply) => {
      if (req.body.ends_on <= req.body.starts_on) {
        throw new AppError(400, 'INVALID_DATES', 'ends_on must be after starts_on.');
      }
      const { rows } = await db.query(
        `INSERT INTO club.academic_years (code, starts_on, ends_on, status)
         VALUES ($1, $2::date, $3::date, 'planned')
         RETURNING id, code, starts_on::text AS starts_on, ends_on::text AS ends_on, status, created_at`,
        [req.body.code.trim(), req.body.starts_on, req.body.ends_on],
      );
      await emitAuditLog(
        {
          actorId: req.user!.id,
          action: 'academic_year.created',
          resourceType: 'academic_year',
          resourceId: String(rows[0].id),
          metadata: { code: req.body.code },
        },
        req.log,
      );
      return reply.code(201).send({
        academic_year: {
          ...rows[0],
          created_at: new Date(rows[0].created_at as string).toISOString(),
        },
      });
    },
  );

  r.post(
    '/api/v1/academic-years/:id/activate',
    {
      preHandler: [requireRoles(['Admin'])],
      schema: {
        tags: ['Academic Years'],
        summary: 'Activate an academic year (archives any previously active year and its clubs)',
        params: z.object({ id: z.string().uuid() }),
      },
    },
    async (req) => {
      const client = await db.connect();
      try {
        await client.query('BEGIN');

        const targetRes = await client.query<{ id: string; code: string; status: string }>(
          `SELECT id, code, status FROM club.academic_years WHERE id = $1 FOR UPDATE`,
          [req.params.id],
        );
        if (targetRes.rows.length === 0) {
          throw new AppError(404, 'ACADEMIC_YEAR_NOT_FOUND', 'Academic year not found.');
        }
        if (targetRes.rows[0].status === 'archived') {
          throw new AppError(409, 'ACADEMIC_YEAR_ARCHIVED', 'Cannot reactivate an archived academic year.');
        }

        // Arkivo cdo vit tjeter aktiv dhe klubet e tij
        const prevActive = await client.query<{ id: string }>(
          `UPDATE club.academic_years
           SET status = 'archived'
           WHERE status = 'active' AND id <> $1
           RETURNING id`,
          [req.params.id],
        );
        let archivedClubIds: string[] = [];
        if (prevActive.rows.length > 0) {
          const archivedRes = await client.query<{ id: string }>(
            `UPDATE club.clubs
             SET status = 'archived', archived_at = NOW()
             WHERE academic_year_id = ANY($1::uuid[]) AND status <> 'archived'
             RETURNING id`,
            [prevActive.rows.map((p) => p.id)],
          );
          archivedClubIds = archivedRes.rows.map((c) => c.id);
        }

        // Klubet e vitit qe po aktivizohet mund te behen menjehere te dukshme ne /auth/me
        const activatedClubIdsRes = await client.query<{ id: string }>(
          `SELECT id FROM club.clubs WHERE academic_year_id = $1`,
          [req.params.id],
        );
        const affectedClubIds = Array.from(
          new Set([...archivedClubIds, ...activatedClubIdsRes.rows.map((c) => c.id)]),
        );

        const { rows } = await client.query(
          `UPDATE club.academic_years
           SET status = 'active'
           WHERE id = $1
           RETURNING id, code, starts_on::text AS starts_on, ends_on::text AS ends_on, status, created_at`,
          [req.params.id],
        );

        await client.query('COMMIT');
        // Invalido cache-in auth:user_clubs per anetaret e klubeve te arkivuara/aktivizuara
        const affectedUsers = await getActiveMemberUserIdsForClubs(affectedClubIds);
        await invalidateUserClubsCache(affectedUsers, req.log);
        await emitAuditLog(
          {
            actorId: req.user!.id,
            action: 'academic_year.activated',
            resourceType: 'academic_year',
            resourceId: req.params.id,
            metadata: { archived_previous_years: prevActive.rows.map((p) => p.id) },
          },
          req.log,
        );
        return {
          academic_year: {
            ...rows[0],
            created_at: new Date(rows[0].created_at as string).toISOString(),
          },
        };
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    },
  );

  r.post(
    '/api/v1/academic-years/:id/archive',
    {
      preHandler: [requireRoles(['Admin'])],
      schema: {
        tags: ['Academic Years'],
        summary: 'Archive academic year and freeze all its clubs as read-only',
        params: z.object({ id: z.string().uuid() }),
      },
    },
    async (req) => {
      const client = await db.connect();
      try {
        await client.query('BEGIN');

        const targetRes = await client.query(
          `UPDATE club.academic_years
           SET status = 'archived'
           WHERE id = $1
           RETURNING id, code, starts_on::text AS starts_on, ends_on::text AS ends_on, status, created_at`,
          [req.params.id],
        );
        if (targetRes.rows.length === 0) {
          throw new AppError(404, 'ACADEMIC_YEAR_NOT_FOUND', 'Academic year not found.');
        }

        const archivedClubs = await client.query<{ id: string }>(
          `UPDATE club.clubs
           SET status = 'archived', archived_at = NOW()
           WHERE academic_year_id = $1 AND status <> 'archived'
           RETURNING id`,
          [req.params.id],
        );

        await client.query('COMMIT');
        // Invalido cache-in auth:user_clubs per te gjithe anetaret e klubeve te vitit te arkivuar
        const affectedUsers = await getActiveMemberUserIdsForClubs(
          archivedClubs.rows.map((c) => c.id),
        );
        await invalidateUserClubsCache(affectedUsers, req.log);
        await emitAuditLog(
          {
            actorId: req.user!.id,
            action: 'academic_year.archived',
            resourceType: 'academic_year',
            resourceId: req.params.id,
            metadata: { archived_club_count: archivedClubs.rows.length },
          },
          req.log,
        );
        return {
          academic_year: {
            ...targetRes.rows[0],
            created_at: new Date(targetRes.rows[0].created_at as string).toISOString(),
          },
          archived_club_count: archivedClubs.rows.length,
        };
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    },
  );

  // --- Ndryshim i vitit shkollor (vetem kur status = 'planned' dhe pa klube/projekte) ---
  r.patch(
    '/api/v1/academic-years/:id',
    {
      preHandler: [requireRoles(['Admin'])],
      schema: {
        tags: ['Academic Years'],
        summary: 'Update a planned academic year (code, starts_on, ends_on)',
        params: z.object({ id: z.string().uuid() }),
        body: z
          .object({
            code: z.string().trim().min(4).max(32).optional(),
            starts_on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
            ends_on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
          })
          .refine(
            (d) => d.code !== undefined || d.starts_on !== undefined || d.ends_on !== undefined,
            { message: 'Provide at least one field to update.' },
          ),
      },
    },
    async (req) => {
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        const yearRes = await client.query<{
          id: string;
          code: string;
          starts_on: string;
          ends_on: string;
          status: 'planned' | 'active' | 'archived';
        }>(
          `SELECT id, code, starts_on::text AS starts_on, ends_on::text AS ends_on, status
           FROM club.academic_years
           WHERE id = $1
           FOR UPDATE`,
          [req.params.id],
        );
        if (yearRes.rows.length === 0) {
          throw new AppError(404, 'ACADEMIC_YEAR_NOT_FOUND', 'Academic year not found.');
        }
        const existing = yearRes.rows[0];
        if (existing.status !== 'planned') {
          throw new AppError(
            409,
            'YEAR_NOT_PLANNED',
            'Only planned academic years can be edited.',
          );
        }

        // Blloko ndryshimin nese viti ka tashme klube ose projekte te lidhura
        const usageRes = await client.query<{ count: string }>(
          `SELECT (
             (SELECT COUNT(*) FROM club.clubs WHERE academic_year_id = $1) +
             (SELECT COUNT(*) FROM club.projects WHERE academic_year_id = $1)
           )::text AS count`,
          [existing.id],
        );
        if (Number(usageRes.rows[0].count) > 0) {
          throw new AppError(
            409,
            'YEAR_NOT_EMPTY',
            'Cannot edit an academic year that already has clubs or projects.',
          );
        }

        const nextStart = req.body.starts_on ?? existing.starts_on;
        const nextEnd = req.body.ends_on ?? existing.ends_on;
        if (nextStart >= nextEnd) {
          throw new AppError(400, 'INVALID_DATE_RANGE', 'ends_on must be after starts_on.');
        }

        const { rows } = await client.query(
          `UPDATE club.academic_years
           SET code = COALESCE($2, code),
               starts_on = COALESCE($3::date, starts_on),
               ends_on = COALESCE($4::date, ends_on)
           WHERE id = $1
           RETURNING id, code, starts_on::text AS starts_on, ends_on::text AS ends_on, status, created_at`,
          [existing.id, req.body.code ?? null, req.body.starts_on ?? null, req.body.ends_on ?? null],
        );
        await client.query('COMMIT');

        await emitAuditLog(
          {
            actorId: req.user!.id,
            action: 'academic_year.updated',
            resourceType: 'academic_year',
            resourceId: existing.id,
            metadata: req.body,
          },
          req.log,
        );
        return {
          academic_year: {
            ...rows[0],
            created_at: new Date(rows[0].created_at as string).toISOString(),
          },
        };
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    },
  );

  // --- Fshirje e vitit shkollor (vetem kur status = 'planned' dhe pa klube/projekte) ---
  r.delete(
    '/api/v1/academic-years/:id',
    {
      preHandler: [requireRoles(['Admin'])],
      schema: {
        tags: ['Academic Years'],
        summary: 'Delete an empty planned academic year (Admin only)',
        params: z.object({ id: z.string().uuid() }),
      },
    },
    async (req) => {
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        const yearRes = await client.query<{
          id: string;
          code: string;
          status: 'planned' | 'active' | 'archived';
        }>(
          `SELECT id, code, status FROM club.academic_years WHERE id = $1 FOR UPDATE`,
          [req.params.id],
        );
        if (yearRes.rows.length === 0) {
          throw new AppError(404, 'ACADEMIC_YEAR_NOT_FOUND', 'Academic year not found.');
        }
        const existing = yearRes.rows[0];
        if (existing.status !== 'planned') {
          throw new AppError(
            409,
            'YEAR_NOT_PLANNED',
            'Only planned academic years can be deleted. Active years must be archived.',
          );
        }

        const usageRes = await client.query<{ count: string }>(
          `SELECT (
             (SELECT COUNT(*) FROM club.clubs WHERE academic_year_id = $1) +
             (SELECT COUNT(*) FROM club.projects WHERE academic_year_id = $1)
           )::text AS count`,
          [existing.id],
        );
        if (Number(usageRes.rows[0].count) > 0) {
          throw new AppError(
            409,
            'YEAR_NOT_EMPTY',
            'Cannot delete an academic year that has clubs or projects attached.',
          );
        }

        await client.query(`DELETE FROM club.academic_years WHERE id = $1`, [existing.id]);
        await client.query('COMMIT');

        await emitAuditLog(
          {
            actorId: req.user!.id,
            action: 'academic_year.deleted',
            resourceType: 'academic_year',
            resourceId: existing.id,
            metadata: { code: existing.code },
          },
          req.log,
        );
        return { ok: true };
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    },
  );

  // --- Clubs ---
  r.get(
    '/api/v1/clubs',
    {
      schema: {
        tags: ['Clubs'],
        summary: 'List clubs filtered by academic year, category, status, search, or mine=true',
        querystring: PaginationQuerySchema.extend({
          academic_year_id: z.string().uuid().optional(),
          department_id: z.string().uuid().optional(),
          status: ClubStatusSchema.optional(),
          category: z.string().optional(),
          q: z.string().optional(),
          search: z.string().optional(),
          mine: z
            .union([z.boolean(), z.enum(['true', 'false'])])
            .optional()
            .transform((v) => v === true || v === 'true'),
        }),
      },
    },
    async (req) => {
      const params: unknown[] = [];
      const conditions: string[] = [];

      if (req.query.academic_year_id) {
        params.push(req.query.academic_year_id);
        conditions.push(`c.academic_year_id = $${params.length}::uuid`);
      }
      if (req.query.department_id) {
        params.push(req.query.department_id);
        conditions.push(`c.department_id = $${params.length}::uuid`);
      }
      if (req.query.status) {
        params.push(req.query.status);
        conditions.push(`c.status = $${params.length}`);
      }
      if (req.query.category) {
        params.push(req.query.category);
        conditions.push(`c.category = $${params.length}`);
      }
      const searchText = (req.query.q ?? req.query.search ?? '').trim();
      if (searchText) {
        params.push(`%${searchText}%`);
        conditions.push(`(c.name ILIKE $${params.length} OR c.description ILIKE $${params.length})`);
      }
      if (req.query.mine) {
        params.push(req.user!.id);
        conditions.push(
          `EXISTS (SELECT 1 FROM club.club_members cm WHERE cm.club_id = c.id AND cm.user_id = $${params.length}::uuid AND cm.status = 'active')`,
        );
      }

      // Klubet e papublikuara (draft/pending_approval/rejected) jane te dukshme vetem per
      // rolet mbikqyrese, krijuesin ose stafin e klubit. Per Shef_Departamenti, klubet
      // pending_approval kufizohen rreptesisht te departamentet qe ai drejton (radha e miratimit).
      if (!OVERSIGHT_SCHOOL_ROLES.has(req.user!.schoolRole)) {
        params.push(req.user!.id);
        const uidIdx = params.length;
        conditions.push(
          `(c.status IN ('active', 'archived') OR c.created_by = $${uidIdx}::uuid OR EXISTS (
              SELECT 1 FROM club.club_members cm_draft
              WHERE cm_draft.club_id = c.id
                AND cm_draft.user_id = $${uidIdx}::uuid
                AND cm_draft.status = 'active'
                AND cm_draft.member_role IN ('primary_teacher', 'mentor', 'coordinator')
            ))`,
        );
      } else if (req.user!.schoolRole === 'Shef_Departamenti') {
        params.push(req.user!.id);
        const uidIdx = params.length;
        conditions.push(
          `(c.status <> 'pending_approval' OR (d.head_user_id = $${uidIdx}::uuid AND d.is_active = TRUE) OR c.created_by = $${uidIdx}::uuid)`,
        );
      }

      const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
      const offset = (req.query.page - 1) * req.query.limit;

      const [itemsRes, totalRes] = await Promise.all([
        db.query(
          `SELECT c.id, c.academic_year_id, ay.code AS academic_year_code, ay.status AS academic_year_status,
                  c.club_lineage_id, c.previous_club_id, c.is_rollover, c.rollover_note,
                  c.slug, c.name, c.description, c.category, c.department_id,
                  d.name AS department_name, d.code AS department_code,
                  c.enrollment_mode, c.max_members,
                  c.status, c.created_by, c.reviewed_by, c.reviewed_at, c.review_note,
                  c.archived_at, c.created_at, c.updated_at,
                  (SELECT COUNT(*)::int FROM club.club_members m
                   WHERE m.club_id = c.id AND m.status = 'active' AND m.member_role IN ('student','coordinator')) AS active_student_count,
                  (SELECT r.status FROM club.club_reports r
                   WHERE r.club_id = c.id AND r.academic_year_id = c.academic_year_id AND r.report_type = 'start_of_year'
                   ORDER BY r.created_at DESC LIMIT 1) AS start_of_year_report_status
           FROM club.clubs c
           JOIN club.academic_years ay ON ay.id = c.academic_year_id
           JOIN club.departments d ON d.id = c.department_id
           ${whereClause}
           ORDER BY c.created_at DESC
           LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
          [...params, req.query.limit, offset],
        ),
        db.query<{ count: string }>(
          `SELECT COUNT(*)::text AS count
           FROM club.clubs c
           JOIN club.departments d ON d.id = c.department_id
           ${whereClause}`,
          params,
        ),
      ]);

      return {
        items: itemsRes.rows.map((row) => serializeClub(row)),
        total: Number(totalRes.rows[0].count),
        page: req.query.page,
        limit: req.query.limit,
      };
    },
  );

  r.post(
    '/api/v1/clubs',
    {
      schema: {
        tags: ['Clubs'],
        summary: 'Create a new club and register creator in routeC + club_members',
        body: z.object({
          academic_year_id: z.string().uuid(),
          department_id: z.string().uuid(),
          slug: z.string().min(2).max(128).regex(/^[a-z0-9-]+$/),
          name: z.string().min(2).max(200),
          description: z.string().default(''),
          category: z.string().max(64).default('general'),
          enrollment_mode: EnrollmentModeSchema.default('approval'),
          max_members: z.number().int().positive().nullable().optional(),
          // Per Mesues: default true -> pending_approval; false -> draft; Admin -> gjithmone active
          submit_for_approval: z.boolean().default(true),
        }),
      },
    },
    async (req, reply) => {
      await assertRbac(
        {
          user_id: req.user!.id,
          school_role: req.user!.schoolRole,
          action: 'club.create',
          resource_type: 'club',
        },
        req.log,
      );

      // Admin krijon direkt klub 'active'; Mesues -> 'pending_approval' ose 'draft'
      const initialStatus: ClubRow['status'] =
        req.user!.schoolRole === 'Admin'
          ? 'active'
          : req.body.submit_for_approval
            ? 'pending_approval'
            : 'draft';

      const client = await db.connect();
      try {
        await client.query('BEGIN');

        const yearRes = await client.query<{ status: string }>(
          `SELECT status FROM club.academic_years WHERE id = $1`,
          [req.body.academic_year_id],
        );
        if (yearRes.rows.length === 0) {
          throw new AppError(404, 'ACADEMIC_YEAR_NOT_FOUND', 'Academic year not found.');
        }
        if (yearRes.rows[0].status === 'archived') {
          throw new AppError(409, 'ACADEMIC_YEAR_ARCHIVED', 'Cannot create clubs in an archived academic year.');
        }

        // Verifiko qe departamenti i zgjedhur ekziston dhe eshte aktiv
        const dept = await getDepartmentById(req.body.department_id, client, { requireActive: true });

        const clubId = crypto.randomUUID();
        const clubRes = await client.query<{ id: string } & Record<string, unknown>>(
          `INSERT INTO club.clubs
             (id, club_lineage_id, academic_year_id, department_id, slug, name, description, category, enrollment_mode, max_members, status, created_by)
           VALUES ($1, $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
           RETURNING *`,
          [
            clubId,
            req.body.academic_year_id,
            dept.id,
            req.body.slug,
            req.body.name.trim(),
            req.body.description,
            req.body.category,
            req.body.enrollment_mode,
            req.body.max_members ?? null,
            initialStatus,
            req.user!.id,
          ],
        );
        const club = clubRes.rows[0];

        // Krijuesi merr rolin zyrtar 'primary_teacher' (Mesues_Primar ne routeC)
        await client.query(
          `INSERT INTO club.club_members (club_id, user_id, member_role, status, joined_via, added_by)
           VALUES ($1, $2, 'primary_teacher', 'active', 'manual', $2)`,
          [club.id, req.user!.id],
        );

        await client.query('COMMIT');

        // Sinkronizo me routeC VETEM pas COMMIT qe te shmangen te dhena fantazme
        try {
          await syncClubRoleAssignment(
            {
              clubId: club.id,
              userId: req.user!.id,
              roleCode: 'Mesues_Primar',
              grantedBy: req.user!.id,
            },
            req.log,
          );
        } catch (syncErr) {
          req.log.error(
            { err: syncErr, clubId: club.id, userId: req.user!.id },
            'CRITICAL: routeC sync failed after club creation; running compensating delete.',
          );
          await emitAuditLog(
            {
              actorId: req.user!.id,
              action: 'club.rbac_sync_failed',
              resourceType: 'club',
              resourceId: club.id,
              metadata: { operation: 'club_create', user_id: req.user!.id },
            },
            req.log,
          );
          await db
            .query(`DELETE FROM club.clubs WHERE id = $1`, [club.id])
            .catch((compErr) => {
              req.log.error(
                { err: compErr, clubId: club.id },
                'CRITICAL: compensating delete failed after routeC sync error.',
              );
            });
          throw syncErr;
        }

        // Invalido cache-in e krijuesit qe klubi i ri te shfaqet menjehere ne /auth/me
        await invalidateUserClubsCache([req.user!.id], req.log);

        // Nese klubi shkon direkt ne pritje miratimi, njofto Shefin e Departamentit perkates
        if (initialStatus === 'pending_approval') {
          await notifyDepartmentHeadsOfPendingClub(
            { id: club.id, name: req.body.name.trim(), department_id: req.body.department_id },
            req.user!.name,
            false,
            req.log,
          );
        }

        await emitAuditLog(
          {
            actorId: req.user!.id,
            action: 'club.created',
            resourceType: 'club',
            resourceId: club.id,
            metadata: {
              name: req.body.name,
              enrollment_mode: req.body.enrollment_mode,
              status: initialStatus,
            },
          },
          req.log,
        );
        return reply.code(201).send({ club: serializeClub(club) });
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    },
  );

  r.get(
    '/api/v1/clubs/:clubId',
    {
      schema: {
        tags: ['Clubs'],
        summary: 'Get club details',
        params: z.object({ clubId: z.string().uuid() }),
      },
    },
    async (req) => {
      const club = await loadClubWithYear(req.params.clubId);

      // Klubet e papublikuara mbrohen nga leximi i paautorizuar (404 per te shmangur zbulimin e ID-se)
      const allowed = await canViewUnpublishedClub(club, req.user!);
      if (!allowed) {
        throw new AppError(404, 'CLUB_NOT_FOUND', 'Club not found.');
      }

      const countRes = await db.query<{
        students: number;
        teachers: number;
        pending_requests: number;
        equipment_count: number;
        start_of_year_report_status: string | null;
      }>(
        `SELECT
           (SELECT COUNT(*)::int FROM club.club_members WHERE club_id = $1 AND status = 'active' AND member_role IN ('student','coordinator')) AS students,
           (SELECT COUNT(*)::int FROM club.club_members WHERE club_id = $1 AND status = 'active' AND member_role IN ('primary_teacher','mentor')) AS teachers,
           (SELECT COUNT(*)::int FROM club.enrollment_requests WHERE club_id = $1 AND status = 'pending') AS pending_requests,
           (SELECT COUNT(*)::int FROM club.club_equipment WHERE club_lineage_id = $2 AND status = 'active') AS equipment_count,
           (SELECT r.status FROM club.club_reports r
            WHERE r.club_id = $1 AND r.academic_year_id = $3 AND r.report_type = 'start_of_year'
            ORDER BY r.created_at DESC LIMIT 1) AS start_of_year_report_status`,
        [club.id, club.club_lineage_id, club.academic_year_id],
      );
      const [dept, globalSettings] = await Promise.all([
        getDepartmentById(club.department_id),
        fetchDynamicSettings(req.user!.rawToken, req.log),
      ]);
      const effectiveLimits = resolveEffectiveDepartmentLimits(dept, globalSettings);

      return {
        club: serializeClub({
          ...club,
          department_limits: effectiveLimits,
          active_student_count: countRes.rows[0].students,
          teacher_count: countRes.rows[0].teachers,
          pending_requests_count: countRes.rows[0].pending_requests,
          equipment_count: countRes.rows[0].equipment_count,
          start_of_year_report_status: countRes.rows[0].start_of_year_report_status,
        }),
      };
    },
  );

  // Kthen lejet efektive te perdoruesit aktual ne kete klub (perfshire overrides allow/deny
  // te Koordinator_Klubi dhe lejen club.approve per Shef_Departamenti/Admin).
  r.get(
    '/api/v1/clubs/:clubId/my-permissions',
    {
      schema: {
        tags: ['Clubs'],
        summary: 'Get effective RBAC permissions for the current user within a club',
        params: z.object({ clubId: z.string().uuid() }),
      },
    },
    async (req) => {
      const club = await loadClubWithYear(req.params.clubId);

      // Klubet e papublikuara mbrohen njesoj si ne GET /clubs/:clubId
      const allowed = await canViewUnpublishedClub(club, req.user!);
      if (!allowed) {
        throw new AppError(404, 'CLUB_NOT_FOUND', 'Club not found.');
      }

      const actions = [
        { action: 'club.manage', resource_type: 'club' as const },
        { action: 'club.approve', resource_type: 'club' as const },
        { action: 'member.manage', resource_type: 'club' as const },
        { action: 'member.approve', resource_type: 'club' as const },
        { action: 'coordinator.assign', resource_type: 'club' as const },
        { action: 'module.manage', resource_type: 'module' as const },
        { action: 'material.upload', resource_type: 'material' as const },
        { action: 'material.publish', resource_type: 'material' as const },
        { action: 'material.approve', resource_type: 'material' as const },
        { action: 'material.delete', resource_type: 'material' as const },
        { action: 'material.read_draft', resource_type: 'material' as const },
        { action: 'project.evaluate', resource_type: 'submission' as const },
        { action: 'project.evaluate_final', resource_type: 'submission' as const },
        { action: 'project.dept_approve', resource_type: 'project' as const },
        { action: 'student.policy_manage', resource_type: 'system' as const },
        { action: 'equipment.manage', resource_type: 'equipment' as const },
        { action: 'equipment.update_status', resource_type: 'equipment' as const },
        { action: 'club_report.draft', resource_type: 'report' as const },
        { action: 'club_report.submit', resource_type: 'report' as const },
        { action: 'club_report.review', resource_type: 'report' as const },
        { action: 'club.rollover', resource_type: 'club' as const },
        { action: 'school_material.manage', resource_type: 'school_material' as const },
        { action: 'material_progress.read_all', resource_type: 'material' as const },
        { action: 'school_quiz.manage', resource_type: 'quiz' as const },
        { action: 'club_quiz.manage', resource_type: 'quiz' as const },
        { action: 'club_quiz.draft', resource_type: 'quiz' as const },
        { action: 'level.promote', resource_type: 'level' as const },
        { action: 'level.read_all', resource_type: 'level' as const },
        { action: 'purchase_order.create', resource_type: 'purchase_order' as const },
        { action: 'purchase_order.verify', resource_type: 'purchase_order' as const },
        { action: 'purchase_order.dept_approve', resource_type: 'purchase_order' as const },
        { action: 'purchase_order.order', resource_type: 'purchase_order' as const },
        { action: 'purchase_order.confirm_delivery', resource_type: 'purchase_order' as const },
        { action: 'equipment.reserve', resource_type: 'equipment_reservation' as const },
        { action: 'equipment.reservation_review', resource_type: 'equipment_reservation' as const },
        { action: 'equipment.reservation_return', resource_type: 'equipment_reservation' as const },
        { action: 'catalog.publish', resource_type: 'catalog_topic' as const },
        { action: 'catalog.propose', resource_type: 'catalog_topic' as const },
        { action: 'catalog.match_apply', resource_type: 'catalog_match' as const },
        { action: 'catalog.match_approve', resource_type: 'catalog_match' as const },
        { action: 'project.gate_review', resource_type: 'project_gate' as const },
        { action: 'project.commission_manage', resource_type: 'project_commission' as const },
        { action: 'project.commission_evaluate', resource_type: 'project_commission' as const },
      ];

      const isDeptHead = await isDepartmentHeadForUser(club.department_id, req.user!);
      const decisions = await batchCheckRbac(
        actions.map((item) => ({
          user_id: req.user!.id,
          school_role: req.user!.schoolRole,
          action: item.action,
          resource_type: item.resource_type,
          club_id: club.id,
          club_status: club.status,
          is_department_head: isDeptHead,
        })),
        req.log,
      );

      const permissions: Record<string, boolean> = {};
      let effectiveClubRole: string | null = null;
      actions.forEach((item, index) => {
        const decision = decisions[index];
        permissions[item.action] = Boolean(decision?.allowed);
        if (!effectiveClubRole && decision?.effective_club_role) {
          effectiveClubRole = decision.effective_club_role;
        }
      });

      return {
        club_id: club.id,
        club_status: club.status,
        effective_club_role: effectiveClubRole,
        permissions,
      };
    },
  );

  r.patch(
    '/api/v1/clubs/:clubId',
    {
      schema: {
        tags: ['Clubs'],
        summary: 'Update club settings (Admin or owning teacher; blocked when archived)',
        params: z.object({ clubId: z.string().uuid() }),
        body: z.object({
          name: z.string().min(2).max(200).optional(),
          description: z.string().optional(),
          category: z.string().max(64).optional(),
          department_id: z.string().uuid().optional(),
          enrollment_mode: EnrollmentModeSchema.optional(),
          max_members: z.number().int().positive().nullable().optional(),
        }),
      },
    },
    async (req) => {
      const club = await loadClubWithYear(req.params.clubId);
      await assertRbac(
        {
          user_id: req.user!.id,
          school_role: req.user!.schoolRole,
          action: 'club.manage',
          resource_type: 'club',
          club_id: club.id,
          club_status: club.status,
        },
        req.log,
      );

      // Ndryshimi i department_id lejohet vetem per Admin (Vendimi #43.10)
      if (req.body.department_id !== undefined && req.body.department_id !== club.department_id) {
        if (req.user!.schoolRole !== 'Admin') {
          throw new AppError(
            403,
            'FORBIDDEN',
            'Vetëm Admin mund të ndryshojë departamentin e një klubi ekzistues.',
          );
        }
        await getDepartmentById(req.body.department_id, db, { requireActive: true });
      }

      const { rows } = await db.query(
        `UPDATE club.clubs
         SET name = COALESCE($2, name),
             description = COALESCE($3, description),
             category = COALESCE($4, category),
             department_id = COALESCE($5::uuid, department_id),
             enrollment_mode = COALESCE($6, enrollment_mode),
             max_members = CASE WHEN $7::boolean THEN $8::integer ELSE max_members END
         WHERE id = $1
         RETURNING *`,
        [
          club.id,
          req.body.name?.trim() ?? null,
          req.body.description ?? null,
          req.body.category ?? null,
          req.body.department_id ?? null,
          req.body.enrollment_mode ?? null,
          req.body.max_members !== undefined,
          req.body.max_members ?? null,
        ],
      );

      // Nese ndryshohet emri, kategoria ose departamenti, pastro cache-in auth:user_clubs per anetaret aktive
      if (
        req.body.name !== undefined ||
        req.body.category !== undefined ||
        req.body.department_id !== undefined
      ) {
        const memberIds = await getActiveMemberUserIdsForClubs([club.id]);
        await invalidateUserClubsCache(memberIds, req.log);
      }

      await emitAuditLog(
        {
          actorId: req.user!.id,
          action: 'club.updated',
          resourceType: 'club',
          resourceId: club.id,
          metadata: req.body,
        },
        req.log,
      );
      return { club: serializeClub(rows[0]) };
    },
  );

  // --- Fshirje fizike e klubit (pa historik / ose para aprovimit) ---
  r.delete(
    '/api/v1/clubs/:clubId',
    {
      schema: {
        tags: ['Clubs'],
        summary: 'Delete a club without activity (draft/pending/rejected, or empty active by Admin)',
        params: z.object({ clubId: z.string().uuid() }),
      },
    },
    async (req) => {
      const client = await db.connect();
      let affectedMemberIds: string[] = [];
      let filesToCleanup: Array<{ storage_bucket: string; storage_object_key: string }> = [];
      let clubMeta: { id: string; name: string; status: string } | null = null;

      try {
        await client.query('BEGIN');
        const club = await loadClubWithYear(req.params.clubId, client, true);
        clubMeta = { id: club.id, name: club.name, status: club.status };

        // Archived Guard + leja club.manage (Admin ose Mesues_Primar i ketij klubi)
        await assertRbac(
          {
            user_id: req.user!.id,
            school_role: req.user!.schoolRole,
            action: 'club.manage',
            resource_type: 'club',
            club_id: club.id,
            club_status: club.status,
          },
          req.log,
        );

        // Mesues_Primar mund ta fshije klubin vetem kur nuk eshte aprovuar ende
        if (club.status === 'active' && req.user!.schoolRole !== 'Admin') {
          throw new AppError(
            403,
            'CLUB_DELETE_FORBIDDEN',
            'Only Admin can delete an active club. Teachers can only delete clubs before approval or archive active clubs.',
          );
        }

        // Blloko fshirjen kur klubi ka histori ne modulet e reja (PO, rezervime, raporte, Match).
        // Perjashtim i kontrolluar: klubet 'pending_approval'/'draft' te krijuara nga rollover-i mund
        // te fshihen nese kane vetem raportin automatik 'start_of_year' ende ne status 'draft'.
        const allowOnlyDraftStartReport =
          club.status === 'pending_approval' || club.status === 'draft';
        const moduleHistoryRes = await client.query<{
          purchase_orders_count: string;
          reservations_count: string;
          reports_count: string;
          catalog_matches_count: string;
        }>(
          `SELECT
             (SELECT COUNT(*) FROM club.purchase_orders WHERE club_id = $1)::text AS purchase_orders_count,
             (SELECT COUNT(*) FROM club.equipment_reservations WHERE club_id = $1)::text AS reservations_count,
             (SELECT COUNT(*) FROM club.club_reports
              WHERE club_id = $1
                AND NOT ($2::boolean AND report_type = 'start_of_year' AND status = 'draft'))::text AS reports_count,
             (SELECT COUNT(*) FROM club.project_catalog_matches WHERE club_id = $1)::text AS catalog_matches_count`,
          [club.id, allowOnlyDraftStartReport],
        );
        const mh = moduleHistoryRes.rows[0];
        if (
          Number(mh.purchase_orders_count) > 0 ||
          Number(mh.reservations_count) > 0 ||
          Number(mh.reports_count) > 0 ||
          Number(mh.catalog_matches_count) > 0
        ) {
          throw new AppError(
            409,
            'CLUB_HAS_ACTIVITY',
            'Cannot delete a club that has purchase orders, equipment reservations, reports, or catalog match applications. Archive the club instead.',
          );
        }

        // Per klubet aktive, kontrollo qe nuk kane materiale aktive ose dorezime jo-draft
        if (club.status === 'active') {
          const activityRes = await client.query<{
            active_materials: string;
            submitted_projects: string;
          }>(
            `SELECT
               (SELECT COUNT(*) FROM club.materials WHERE club_id = $1 AND status != 'archived')::text AS active_materials,
               (SELECT COUNT(*)
                FROM club.project_submissions ps
                JOIN club.projects p ON p.id = ps.project_id
                WHERE p.club_id = $1 AND ps.status IN ('submitted', 'approved', 'evaluated', 'needs_revision'))::text AS submitted_projects`,
            [club.id],
          );
          const { active_materials, submitted_projects } = activityRes.rows[0];
          if (Number(active_materials) > 0 || Number(submitted_projects) > 0) {
            throw new AppError(
              409,
              'CLUB_HAS_ACTIVITY',
              'Cannot delete a club that has active materials or submitted/evaluated project work. Archive the club instead.',
            );
          }
        }

        const membersRes = await client.query<{ user_id: string }>(
          `SELECT user_id FROM club.club_members WHERE club_id = $1`,
          [club.id],
        );
        affectedMemberIds = membersRes.rows.map((m) => m.user_id);

        // Mblidh vetem objektet ne MinIO qe nuk ndahen me asnje klub tjeter (p.sh. pas rollover-it)
        const filesRes = await client.query<{
          storage_bucket: string;
          storage_object_key: string;
        }>(
          `SELECT DISTINCT sf.storage_bucket, sf.storage_object_key
           FROM club.stored_files sf
           WHERE sf.club_id = $1
             AND NOT EXISTS (
               SELECT 1 FROM club.stored_files other_sf
               WHERE other_sf.storage_bucket = sf.storage_bucket
                 AND other_sf.storage_object_key = sf.storage_object_key
                 AND other_sf.club_id IS DISTINCT FROM $1
                 AND other_sf.upload_status = 'available'
             )`,
          [club.id],
        );
        filesToCleanup = filesRes.rows;

        await client.query(`DELETE FROM club.clubs WHERE id = $1`, [club.id]);
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }

      // Revoko caktimet ne routeC (skeme e ndare pa FK) ne menyre best-effort
      for (const memberUserId of affectedMemberIds) {
        try {
          // Parametri i pritur nga revokeClubRoleAssignment eshte actorId (jo revokedBy)
          await revokeClubRoleAssignment(
            {
              clubId: clubMeta!.id,
              userId: memberUserId,
              actorId: req.user!.id,
            },
            req.log,
          );
        } catch (err) {
          req.log.warn(
            { err, clubId: clubMeta!.id, userId: memberUserId },
            'Failed to revoke routeC role after club deletion (non-blocking).',
          );
        }
      }

      // Pastro cache-in e anetareve ne Redis DB 2 dhe objektet e mbetura ne MinIO
      await invalidateUserClubsCache(affectedMemberIds, req.log);
      for (const f of filesToCleanup) {
        await deleteStoredObjectQuietly(f.storage_bucket, f.storage_object_key);
      }

      await emitAuditLog(
        {
          actorId: req.user!.id,
          action: 'club.deleted',
          resourceType: 'club',
          resourceId: clubMeta!.id,
          metadata: {
            name: clubMeta!.name,
            previous_status: clubMeta!.status,
            removed_members: affectedMemberIds.length,
            cleaned_files: filesToCleanup.length,
          },
        },
        req.log,
      );
      return { ok: true };
    },
  );

  // --- Dergim/Ridergim i klubit per miratim (draft/rejected -> pending_approval) ---
  r.post(
    '/api/v1/clubs/:clubId/submit-for-approval',
    {
      schema: {
        tags: ['Clubs'],
        summary: 'Submit a draft or rejected club for department head approval',
        params: z.object({ clubId: z.string().uuid() }),
      },
    },
    async (req) => {
      const client = await db.connect();
      let club: ClubRow;
      let isResubmit = false;
      let updatedClub: Record<string, unknown>;
      try {
        await client.query('BEGIN');
        club = await loadClubWithYear(req.params.clubId, client, true);
        await assertRbac(
          {
            user_id: req.user!.id,
            school_role: req.user!.schoolRole,
            action: 'club.manage',
            resource_type: 'club',
            club_id: club.id,
            club_status: club.status,
          },
          req.log,
        );

        if (club.status !== 'draft' && club.status !== 'rejected') {
          throw new AppError(
            409,
            'INVALID_STATUS_TRANSITION',
            `Only draft or rejected clubs can be submitted for approval (current: ${club.status}).`,
          );
        }

        isResubmit = club.status === 'rejected';
        const { rows } = await client.query(
          `UPDATE club.clubs
           SET status = 'pending_approval'
           WHERE id = $1
           RETURNING *`,
          [club.id],
        );
        updatedClub = rows[0];
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }

      // Invalido cache-in qe statusi i ri te pasqyrohet menjehere ne /auth/me
      const memberIds = await getActiveMemberUserIdsForClubs([club.id]);
      await invalidateUserClubsCache(memberIds, req.log);

      await notifyDepartmentHeadsOfPendingClub(
        { id: club.id, name: club.name, department_id: club.department_id },
        req.user!.name,
        isResubmit,
        req.log,
      );

      await emitAuditLog(
        {
          actorId: req.user!.id,
          action: isResubmit ? 'club.resubmitted_for_approval' : 'club.submitted_for_approval',
          resourceType: 'club',
          resourceId: club.id,
          metadata: { previous_status: club.status },
        },
        req.log,
      );

      return { club: serializeClub(updatedClub) };
    },
  );

  // --- Miratimi ose refuzimi i klubit nga Shef_Departamenti / Admin ---
  r.post(
    '/api/v1/clubs/:clubId/review',
    {
      schema: {
        tags: ['Clubs'],
        summary: 'Approve (-> active) or reject (-> rejected with required note) a pending club',
        params: z.object({ clubId: z.string().uuid() }),
        body: z.object({
          decision: z.enum(['approved', 'rejected']),
          review_note: z.string().max(1000).optional(),
        }),
      },
    },
    async (req) => {
      const note = (req.body.review_note ?? '').trim();
      if (req.body.decision === 'rejected' && note.length === 0) {
        throw new AppError(
          400,
          'REVIEW_NOTE_REQUIRED',
          'A review note is required when rejecting/returning a club for revision.',
        );
      }

      const nextStatus: ClubRow['status'] =
        req.body.decision === 'approved' ? 'active' : 'rejected';

      const client = await db.connect();
      let club: ClubRow;
      let updatedClub: Record<string, unknown>;
      try {
        await client.query('BEGIN');
        // Lock rreshti FOR UPDATE qe dy miratime/refuzime njekohesisht te mos perplasen
        club = await loadClubWithYear(req.params.clubId, client, true);
        const isDeptHead = await isDepartmentHeadForUser(club.department_id, req.user!, client);
        await assertRbac(
          {
            user_id: req.user!.id,
            school_role: req.user!.schoolRole,
            action: 'club.approve',
            resource_type: 'club',
            club_id: club.id,
            club_status: club.status,
            is_department_head: isDeptHead,
          },
          req.log,
        );

        if (club.status !== 'pending_approval') {
          throw new AppError(
            409,
            'INVALID_STATUS_TRANSITION',
            `Only clubs in pending_approval status can be reviewed (current: ${club.status}).`,
          );
        }

        // Separation of Duties: krijuesi i klubit nuk mund ta miratoje/refuzoje vete (pervec Admin)
        if (req.user!.schoolRole !== 'Admin' && club.created_by === req.user!.id) {
          throw new AppError(
            403,
            'SELF_APPROVAL_FORBIDDEN',
            'Nuk mund të miratoni ose refuzoni klubin që e keni krijuar vetë.',
          );
        }

        // Per klubet e bartura (rollover), Raporti i Fillimit te Vitit eshte i detyrueshem para miratimit
        if (club.is_rollover && req.body.decision === 'approved') {
          const repRes = await client.query<{ id: string; status: string }>(
            `SELECT id, status FROM club.club_reports
             WHERE club_id = $1
               AND academic_year_id = $2
               AND report_type = 'start_of_year'
               AND status IN ('submitted', 'approved')
             ORDER BY created_at DESC
             LIMIT 1
             FOR UPDATE`,
            [club.id, club.academic_year_id],
          );
          if (repRes.rows.length === 0) {
            throw new AppError(
              409,
              'START_OF_YEAR_REPORT_REQUIRED',
              'Për klubet e bartura në vitin e ri duhet të dorëzohet Raporti i Fillimit të Vitit para se të miratohet riaktivizimi.',
            );
          }
          // Nese raporti eshte ende 'submitted', aprovohet bashke me klubin per te shmangur dy miratime
          if (repRes.rows[0].status === 'submitted') {
            await client.query(
              `UPDATE club.club_reports
               SET status = 'approved',
                   reviewed_by = $2,
                   reviewed_at = NOW(),
                   review_note = $3,
                   updated_by = $2
               WHERE id = $1`,
              [repRes.rows[0].id, req.user!.id, note],
            );
          }
        }

        const { rows } = await client.query(
          `UPDATE club.clubs
           SET status = $2,
               reviewed_by = $3,
               reviewed_at = NOW(),
               review_note = $4
           WHERE id = $1
           RETURNING *`,
          [club.id, nextStatus, req.user!.id, note],
        );
        updatedClub = rows[0];
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }

      const memberIds = await getActiveMemberUserIdsForClubs([club.id]);
      await invalidateUserClubsCache(memberIds, req.log);

      // Njofto mesuesin primar / krijuesin e klubit me kategorine 'club_approval'
      const primaryTeachers = await db.query<{ user_id: string }>(
        `SELECT user_id FROM club.club_members
         WHERE club_id = $1 AND status = 'active' AND member_role = 'primary_teacher'`,
        [club.id],
      );
      const recipients = Array.from(
        new Set([club.created_by, ...primaryTeachers.rows.map((t) => t.user_id)]),
      );

      await dispatchNotification(
        {
          recipientUserIds: recipients,
          category: 'club_approval',
          title:
            req.body.decision === 'approved'
              ? `Klubi u aprovua: ${club.name}`
              : `Klubi u kthye për rishikim: ${club.name}`,
          body:
            req.body.decision === 'approved'
              ? `Klubi "${club.name}" u aprovua dhe tani është aktiv për regjistrimin e nxënësve.${note ? ` Shënim: ${note}` : ''}`
              : `Klubi "${club.name}" u kthye për rishikim. Komenti: ${note}`,
          payload: { club_id: club.id, decision: req.body.decision, status: nextStatus },
        },
        req.log,
      );

      await emitAuditLog(
        {
          actorId: req.user!.id,
          action: req.body.decision === 'approved' ? 'club.approved' : 'club.rejected',
          resourceType: 'club',
          resourceId: club.id,
          metadata: { decision: req.body.decision, review_note: note },
        },
        req.log,
      );

      return { club: serializeClub(updatedClub) };
    },
  );

  r.post(
    '/api/v1/clubs/:clubId/archive',
    {
      schema: {
        tags: ['Clubs'],
        summary: 'Archive a club (becomes read-only)',
        params: z.object({ clubId: z.string().uuid() }),
      },
    },
    async (req) => {
      const club = await loadClubWithYear(req.params.clubId);
      await assertRbac(
        {
          user_id: req.user!.id,
          school_role: req.user!.schoolRole,
          action: 'club.manage',
          resource_type: 'club',
          club_id: club.id,
          club_status: club.status,
        },
        req.log,
      );

      const { rows } = await db.query(
        `UPDATE club.clubs
         SET status = 'archived', archived_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [club.id],
      );

      // Pastro cache-in auth:user_clubs qe statusi 'archived' te reflektohet menjehere ne /auth/me
      const memberIds = await getActiveMemberUserIdsForClubs([club.id]);
      await invalidateUserClubsCache(memberIds, req.log);

      await emitAuditLog(
        {
          actorId: req.user!.id,
          action: 'club.archived',
          resourceType: 'club',
          resourceId: club.id,
        },
        req.log,
      );
      return { club: serializeClub(rows[0]) };
    },
  );

  // --- Bartja (Rollover) e klubit ekzistues ne nje vit te ri shkollor (planned/active) ---
  // Kopjon stafin (primary_teacher & mentor), modulet dhe materialet didaktike (pa nxenesit).
  // Klubi i ri nis ne status 'pending_approval' me nje draft Raport Fillimi Viti te paraplotësuar.
  r.post(
    '/api/v1/clubs/:clubId/rollover',
    {
      schema: {
        tags: ['Clubs'],
        summary: 'Roll over an existing club into a new academic year (copies staff & curriculum, requires start_of_year report)',
        params: z.object({ clubId: z.string().uuid() }),
        body: z.object({
          target_academic_year_id: z.string().uuid(),
          name: z.string().min(2).max(200).optional(),
          description: z.string().optional(),
          enrollment_mode: EnrollmentModeSchema.optional(),
          max_members: z.number().int().positive().nullable().optional(),
          rollover_note: z.string().max(1500).default(''),
        }),
      },
    },
    async (req, reply) => {
      const sourceClub = await loadClubWithYear(req.params.clubId);
      await assertRbac(
        {
          user_id: req.user!.id,
          school_role: req.user!.schoolRole,
          action: 'club.rollover',
          resource_type: 'club',
          club_id: sourceClub.id,
          club_status: sourceClub.status,
        },
        req.log,
      );

      if (req.body.target_academic_year_id === sourceClub.academic_year_id) {
        throw new AppError(
          400,
          'SAME_ACADEMIC_YEAR',
          'Viti shkollor i synuar duhet të jetë i ndryshëm nga viti aktual i klubit.',
        );
      }

      const newClubId = crypto.randomUUID();
      let newClubRow: Record<string, unknown>;
      let starterReportId = '';
      let copiedStaff: Array<{ user_id: string; member_role: MemberRoleDb }> = [];
      let copiedModulesCount = 0;
      let copiedMaterialsCount = 0;
      let copiedFilesCount = 0;

      const client = await db.connect();
      try {
        await client.query('BEGIN');

        const targetYearRes = await client.query<{ id: string; code: string; status: string }>(
          `SELECT id, code, status FROM club.academic_years WHERE id = $1`,
          [req.body.target_academic_year_id],
        );
        if (targetYearRes.rows.length === 0) {
          throw new AppError(404, 'ACADEMIC_YEAR_NOT_FOUND', 'Academic year not found.');
        }
        const targetYear = targetYearRes.rows[0];
        if (targetYear.status === 'archived') {
          throw new AppError(
            409,
            'ACADEMIC_YEAR_ARCHIVED',
            'Nuk mund të bartet një klub në një vit shkollor të arkivuar.',
          );
        }

        // Pengo bartjen e dyfishte te te njejtit club_lineage_id ne te njejtin vit shkollor
        const existingRollover = await client.query(
          `SELECT id FROM club.clubs
           WHERE club_lineage_id = $1 AND academic_year_id = $2
           LIMIT 1`,
          [sourceClub.club_lineage_id, targetYear.id],
        );
        if (existingRollover.rows.length > 0) {
          throw new AppError(
            409,
            'CLUB_ALREADY_ROLLED_OVER',
            'Ky klub është bartur tashmë në vitin e zgjedhur shkollor.',
          );
        }

        const clubRes = await client.query<{ id: string } & Record<string, unknown>>(
          `INSERT INTO club.clubs
             (id, club_lineage_id, previous_club_id, is_rollover, rollover_note,
              academic_year_id, department_id, slug, name, description, category, enrollment_mode,
              max_members, status, created_by)
           VALUES ($1, $2, $3, TRUE, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'pending_approval', $13)
           RETURNING *`,
          [
            newClubId,
            sourceClub.club_lineage_id,
            sourceClub.id,
            req.body.rollover_note.trim(),
            targetYear.id,
            sourceClub.department_id,
            sourceClub.slug,
            req.body.name?.trim() ?? sourceClub.name,
            req.body.description ?? sourceClub.description,
            sourceClub.category,
            req.body.enrollment_mode ?? sourceClub.enrollment_mode,
            req.body.max_members !== undefined ? req.body.max_members : sourceClub.max_members,
            req.user!.id,
          ],
        );
        newClubRow = clubRes.rows[0];

        // (a) Kopjo stafin aktiv: primary_teacher dhe mentor (jo nxenesit / koordinatoret)
        const staffRes = await client.query<{ user_id: string; member_role: MemberRoleDb }>(
          `SELECT user_id, member_role
           FROM club.club_members
           WHERE club_id = $1 AND status = 'active' AND member_role IN ('primary_teacher', 'mentor')`,
          [sourceClub.id],
        );
        copiedStaff = staffRes.rows;
        if (!copiedStaff.some((s) => s.member_role === 'primary_teacher')) {
          copiedStaff.push({ user_id: req.user!.id, member_role: 'primary_teacher' });
        }
        for (const member of copiedStaff) {
          await client.query(
            `INSERT INTO club.club_members (club_id, user_id, member_role, status, joined_via, added_by)
             VALUES ($1, $2, $3, 'active', 'manual', $4)`,
            [newClubId, member.user_id, member.member_role, req.user!.id],
          );
        }

        // (b) Kopjo modulet dhe materialet didaktike jo-te-arkivuara si te editueshme
        const oldModulesRes = await client.query<{
          id: string;
          title: string;
          description: string;
          sort_order: number;
        }>(
          `SELECT id, title, description, sort_order
           FROM club.modules
           WHERE club_id = $1
           ORDER BY sort_order ASC, created_at ASC`,
          [sourceClub.id],
        );
        const moduleIdMap = new Map<string, string>();
        for (const oldMod of oldModulesRes.rows) {
          const newModId = crypto.randomUUID();
          await client.query(
            `INSERT INTO club.modules (id, club_id, title, description, sort_order, created_by)
             VALUES ($1, $2, $3, $4, $5, $6)`,
            [newModId, newClubId, oldMod.title, oldMod.description, oldMod.sort_order, req.user!.id],
          );
          moduleIdMap.set(oldMod.id, newModId);
        }
        copiedModulesCount = oldModulesRes.rows.length;

        // Kopjo vetem materialet active dhe pending_approval (perjashto 'rejected')
        const oldMatsRes = await client.query<{
          id: string;
          material_lineage_id: string;
          module_id: string;
          title: string;
          description: string;
          visibility: 'club_only' | 'school_public' | 'draft' | 'scheduled';
          external_url: string | null;
          target_level: string;
          is_required_for_level_up: boolean;
        }>(
          `SELECT id, material_lineage_id, module_id, title, description, visibility, external_url,
                  target_level, is_required_for_level_up
           FROM club.materials
           WHERE club_id = $1 AND status IN ('active', 'pending_approval')`,
          [sourceClub.id],
        );

        for (const oldMat of oldMatsRes.rows) {
          const targetModuleId = moduleIdMap.get(oldMat.module_id);
          if (!targetModuleId) continue;
          const newMatId = crypto.randomUUID();
          // club_only bartet si 'club_only' aktiv; school_public/draft/scheduled barten si 'draft'
          const nextVisibility = oldMat.visibility === 'club_only' ? 'club_only' : 'draft';
          const nextPublishedAt = nextVisibility === 'club_only' ? new Date().toISOString() : null;

          await client.query(
            `INSERT INTO club.materials
               (id, material_lineage_id, club_id, module_id, title, description, visibility, target_visibility,
                publish_at, published_at, external_url, target_level, is_required_for_level_up,
                uploaded_by, status, review_note)
             VALUES ($1, $2, $3, $4, $5, $6, $7, 'club_only', NULL, $8, $9, $10, $11, $12, 'active', '')`,
            [
              newMatId,
              oldMat.material_lineage_id,
              newClubId,
              targetModuleId,
              oldMat.title,
              oldMat.description,
              nextVisibility,
              nextPublishedAt,
              oldMat.external_url,
              oldMat.target_level,
              oldMat.is_required_for_level_up,
              req.user!.id,
            ],
          );
          copiedMaterialsCount++;

          // Klono vetem metadaten e skedarit te disponueshem (zero dublikim bajtesh ne MinIO; versionId i pandryshueshem)
          const oldFilesRes = await client.query<{
            original_filename: string;
            mime_type: string;
            size_bytes: string;
            checksum_sha256: string | null;
            storage_bucket: string;
            storage_object_key: string;
            storage_version_id: string | null;
          }>(
            `SELECT DISTINCT ON (logical_file_key)
                    original_filename, mime_type, size_bytes::text, checksum_sha256,
                    storage_bucket, storage_object_key, storage_version_id
             FROM club.stored_files
             WHERE owner_type = 'material' AND owner_id = $1 AND upload_status = 'available'
             ORDER BY logical_file_key, version_seq DESC`,
            [oldMat.id],
          );
          for (const f of oldFilesRes.rows) {
            await client.query(
              `INSERT INTO club.stored_files
                 (club_id, owner_type, owner_id, logical_file_key, version_seq,
                  original_filename, mime_type, size_bytes, checksum_sha256,
                  storage_bucket, storage_object_key, storage_version_id, upload_status, uploaded_by)
               VALUES ($1, 'material', $2, $3, 1, $4, $5, $6, $7, $8, $9, $10, 'available', $11)`,
              [
                newClubId,
                newMatId,
                crypto.randomUUID(),
                f.original_filename,
                f.mime_type,
                f.size_bytes,
                f.checksum_sha256,
                f.storage_bucket,
                f.storage_object_key,
                f.storage_version_id,
                req.user!.id,
              ],
            );
            copiedFilesCount++;
          }
        }

        // Krijo nje draft fillestar te Raportit te Fillimit te Vitit me snapshot nga viti i kaluar
        const [statsSnapshot, equipmentSnapshot] = await Promise.all([
          captureClubStatsSnapshot(client, sourceClub.id),
          captureEquipmentSnapshot(client, sourceClub.club_lineage_id),
        ]);
        const repRes = await client.query<{ id: string }>(
          `INSERT INTO club.club_reports
             (club_id, academic_year_id, report_type, period_label, title, summary,
              stats_snapshot, equipment_snapshot, status, created_by, updated_by)
           VALUES ($1, $2, 'start_of_year', 'Fillimi i Vitit', $3, $4,
                   $5::jsonb, $6::jsonb, 'draft', $7, $7)
           RETURNING id`,
          [
            newClubId,
            targetYear.id,
            `Raport Fillimi Viti — ${targetYear.code}`,
            req.body.rollover_note.trim(),
            JSON.stringify(statsSnapshot),
            JSON.stringify(equipmentSnapshot),
            req.user!.id,
          ],
        );
        starterReportId = repRes.rows[0].id;

        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }

      // Sinkronizo stafin e kopjuar ne routeC; nese deshton, kryej kompensim
      const syncedUsers: string[] = [];
      try {
        for (const member of copiedStaff) {
          await syncClubRoleAssignment(
            {
              clubId: newClubId,
              userId: member.user_id,
              roleCode: memberRoleToRouteCode(member.member_role),
              grantedBy: req.user!.id,
            },
            req.log,
          );
          syncedUsers.push(member.user_id);
        }
      } catch (syncErr) {
        req.log.error(
          { err: syncErr, newClubId, sourceClubId: sourceClub.id },
          'CRITICAL: routeC sync failed during club rollover; running compensating delete.',
        );
        for (const uid of syncedUsers) {
          await revokeClubRoleAssignment(
            { clubId: newClubId, userId: uid, actorId: req.user!.id },
            req.log,
          ).catch(() => undefined);
        }
        await db.query(`DELETE FROM club.clubs WHERE id = $1`, [newClubId]).catch(() => undefined);
        throw syncErr;
      }

      await invalidateUserClubsCache(
        copiedStaff.map((s) => s.user_id),
        req.log,
      );

      await emitAuditLog(
        {
          actorId: req.user!.id,
          action: 'club.rolled_over',
          resourceType: 'club',
          resourceId: newClubId,
          metadata: {
            source_club_id: sourceClub.id,
            club_lineage_id: sourceClub.club_lineage_id,
            target_academic_year_id: req.body.target_academic_year_id,
            copied_staff: copiedStaff.length,
            copied_modules: copiedModulesCount,
            copied_materials: copiedMaterialsCount,
            copied_file_refs: copiedFilesCount,
            starter_report_id: starterReportId,
          },
        },
        req.log,
      );

      return reply.code(201).send({
        club: serializeClub(newClubRow),
        starter_report_id: starterReportId,
        copied: {
          staff: copiedStaff.length,
          modules: copiedModulesCount,
          materials: copiedMaterialsCount,
          file_refs: copiedFilesCount,
        },
      });
    },
  );

  // --- Enrollment & Members (Anti-Race Condition with FOR UPDATE) ---
  r.post(
    '/api/v1/clubs/:clubId/join',
    {
      schema: {
        tags: ['Enrollment'],
        summary: 'Join directly (open) or submit enrollment request (approval)',
        params: z.object({ clubId: z.string().uuid() }),
        body: z.object({ student_note: z.string().max(500).optional() }).optional(),
      },
    },
    async (req, reply) => {
      const userId = req.user!.id;
      const settings = await fetchDynamicSettings(req.user!.rawToken, req.log);

      const preClub = await loadClubWithYear(req.params.clubId);
      await assertRbac(
        {
          user_id: userId,
          school_role: req.user!.schoolRole,
          action: 'member.join',
          resource_type: 'club',
          club_id: preClub.id,
          club_status: preClub.status,
        },
        req.log,
      );

      const client = await db.connect();
      try {
        await client.query('BEGIN');
        const club = await loadClubWithYear(req.params.clubId, client, true);

        if (club.status === 'archived') {
          throw new AppError(409, 'CLUB_ARCHIVED', 'This club is archived and read-only.');
        }
        if (club.status !== 'active') {
          throw new AppError(409, 'CLUB_NOT_ACTIVE', 'This club is not currently active.');
        }
        if (club.academic_year_status !== 'active') {
          throw new AppError(409, 'ACADEMIC_YEAR_NOT_ACTIVE', 'This academic year is not active.');
        }
        if (club.enrollment_mode === 'closed') {
          throw new AppError(409, 'ENROLLMENT_CLOSED', 'Enrollment for this club is closed.');
        }

        const alreadyMember = await client.query(
          `SELECT 1 FROM club.club_members WHERE club_id = $1 AND user_id = $2 AND status = 'active'`,
          [club.id, userId],
        );
        if (alreadyMember.rows.length > 0) {
          throw new AppError(409, 'ALREADY_MEMBER', 'You are already an active member of this club.');
        }

        // Kontrollo kapacitetin e klubit (vetem nxenes/koordinator)
        if (club.max_members !== null) {
          const capRes = await client.query<{ count: string }>(
            `SELECT COUNT(*)::text AS count
             FROM club.club_members
             WHERE club_id = $1 AND status = 'active' AND member_role IN ('student','coordinator')`,
            [club.id],
          );
          if (Number(capRes.rows[0].count) >= club.max_members) {
            throw new AppError(409, 'CLUB_FULL', 'This club has reached its maximum capacity.');
          }
        }

        // Kontrollo politiken kumulative (total shkolle + kufiri i departamentit)
        const joinDept = await getDepartmentById(club.department_id, client);
        const joinLimits = resolveEffectiveDepartmentLimits(joinDept, settings);
        await enforceStudentEnrollmentPolicy(client, {
          userId,
          academicYearId: club.academic_year_id,
          globalMaxClubs: settings.max_clubs_per_student,
          departmentId: club.department_id,
          departmentMaxClubs: joinLimits.max_clubs_per_student,
          departmentName: joinDept.name,
          actorIsSelf: true,
        });

        if (club.enrollment_mode === 'open') {
          const memberRes = await client.query<{ id: string } & Record<string, unknown>>(
            `INSERT INTO club.club_members (club_id, user_id, member_role, status, joined_via, added_by)
             VALUES ($1, $2, 'student', 'active', 'self', $2)
             RETURNING *`,
            [club.id, userId],
          );
          const createdMembership = memberRes.rows[0];
          await client.query('COMMIT');

          // Sinkronizo me routeC pas COMMIT me rollback kompensues nese deshton
          try {
            await syncClubRoleAssignment(
              { clubId: club.id, userId, roleCode: 'Nxenes', grantedBy: userId },
              req.log,
            );
          } catch (syncErr) {
            req.log.error(
              { err: syncErr, clubId: club.id, userId },
              'CRITICAL: routeC sync failed after open join; running compensating delete.',
            );
            await emitAuditLog(
              {
                actorId: userId,
                action: 'club.rbac_sync_failed',
                resourceType: 'club',
                resourceId: club.id,
                metadata: { operation: 'open_join', user_id: userId },
              },
              req.log,
            );
            await db
              .query(`DELETE FROM club.club_members WHERE id = $1`, [createdMembership.id])
              .catch((compErr) => {
                req.log.error(
                  { err: compErr, membershipId: createdMembership.id },
                  'CRITICAL: compensating delete failed after open join routeC sync error.',
                );
              });
            throw syncErr;
          }

          // Invalido cache-in e nxenesit te sapo regjistruar (modaliteti open)
          await invalidateUserClubsCache([userId], req.log);

          const teachers = await db.query<{ user_id: string }>(
            `SELECT user_id FROM club.club_members
             WHERE club_id = $1 AND status = 'active' AND member_role IN ('primary_teacher','mentor')`,
            [club.id],
          );
          await dispatchNotification(
            {
              recipientUserIds: teachers.rows.map((t) => t.user_id),
              category: 'enrollment',
              title: `Anëtar i ri në ${club.name}`,
              body: `${req.user!.name} u regjistrua në klubin "${club.name}".`,
              payload: { club_id: club.id, user_id: userId },
            },
            req.log,
          );

          return reply.code(201).send({ mode: 'joined', membership: createdMembership });
        }

        // enrollment_mode === 'approval'
        const reqRes = await client.query(
          `INSERT INTO club.enrollment_requests (club_id, user_id, student_note, status)
           VALUES ($1, $2, $3, 'pending')
           RETURNING *`,
          [club.id, userId, req.body?.student_note ?? ''],
        );
        await client.query('COMMIT');

        const teachers = await db.query<{ user_id: string }>(
          `SELECT user_id FROM club.club_members
           WHERE club_id = $1 AND status = 'active' AND member_role IN ('primary_teacher','mentor')`,
          [club.id],
        );
        await dispatchNotification(
          {
            recipientUserIds: teachers.rows.map((t) => t.user_id),
            category: 'enrollment',
            title: `Kërkesë e re regjistrimi: ${club.name}`,
            body: `${req.user!.name} dërgoi kërkesë për t'u bashkuar me klubin "${club.name}".`,
            payload: { club_id: club.id, request_id: reqRes.rows[0].id, user_id: userId },
          },
          req.log,
        );

        return reply.code(202).send({ mode: 'pending_approval', request: reqRes.rows[0] });
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    },
  );

  r.get(
    '/api/v1/clubs/:clubId/members',
    {
      schema: {
        tags: ['Members'],
        summary: 'List active club members enriched with AD profiles',
        params: z.object({ clubId: z.string().uuid() }),
      },
    },
    async (req) => {
      const club = await loadClubWithYear(req.params.clubId);
      await assertRbac(
        {
          user_id: req.user!.id,
          school_role: req.user!.schoolRole,
          action: 'club.read',
          resource_type: 'club',
          club_id: club.id,
          club_status: club.status,
          visibility: 'club_only',
        },
        req.log,
      );

      const { rows } = await db.query<{
        id: string;
        club_id: string;
        user_id: string;
        member_role: MemberRoleDb;
        status: string;
        joined_via: string;
        joined_at: string;
      }>(
        `SELECT id, club_id, user_id, member_role, status, joined_via, joined_at
         FROM club.club_members
         WHERE club_id = $1 AND status = 'active'
         ORDER BY CASE member_role
           WHEN 'primary_teacher' THEN 1
           WHEN 'mentor' THEN 2
           WHEN 'coordinator' THEN 3
           ELSE 4
         END, joined_at ASC`,
        [club.id],
      );

      const [profiles, assignments] = await Promise.all([
        fetchUsersBatch(rows.map((m) => m.user_id), req.log),
        // Ngarko lejet e deleguara te koordinatorit nga routeC (degradim i qete nese mungon)
        fetchClubAssignments(club.id, req.log),
      ]);
      return {
        members: rows.map((m) => {
          const assignment = assignments?.get(m.user_id);
          const delegatedPermissions =
            m.member_role === 'coordinator' && assignment
              ? assignment.overrides
                  .filter((o) => o.effect === 'allow' && o.is_delegable)
                  .map((o) => o.permission_code)
              : [];
          return {
            ...m,
            joined_at: new Date(m.joined_at).toISOString(),
            user: profiles.get(m.user_id) ?? null,
            delegated_permissions: delegatedPermissions,
          };
        }),
      };
    },
  );

  r.post(
    '/api/v1/clubs/:clubId/members',
    {
      schema: {
        tags: ['Members'],
        summary: 'Manually add a member to a club (Admin or club teacher) by user_id (UUID) or username',
        params: z.object({ clubId: z.string().uuid() }),
        // Pranon si user_id (UUID), ashtu edhe username (ose tekst jo-UUID te user_id qe zgjidhet permes authC)
        body: z
          .object({
            user_id: z.string().trim().min(1).max(128).optional(),
            username: z.string().trim().min(1).max(128).optional(),
            member_role: z
              .enum(['primary_teacher', 'mentor', 'coordinator', 'student'])
              .default('student'),
          })
          .refine((data) => Boolean(data.user_id || data.username), {
            message: 'Duhet të jepet user_id (UUID) ose username.',
            path: ['user_id'],
          }),
      },
    },
    async (req, reply) => {
      // Zgjidh identifikuesin e perdoruesit: UUID direkt, ose username permes authC
      let targetUserId: string;
      let resolvedProfile: UserSummary | null = null;
      const rawUserId = req.body.user_id?.trim();
      const rawUsername = req.body.username?.trim();

      if (rawUserId && z.string().uuid().safeParse(rawUserId).success) {
        targetUserId = rawUserId;
      } else {
        const lookupUsername = rawUsername || rawUserId || '';
        const resolvedUser = await fetchUserByUsername(lookupUsername, req.log);
        if (!resolvedUser) {
          throw new AppError(
            404,
            'USER_NOT_FOUND',
            `Përdoruesi "${lookupUsername}" nuk u gjet. Kontrolloni username-in ose zgjidheni nga lista e kërkimit.`,
          );
        }
        if (!resolvedUser.is_active) {
          throw new AppError(
            409,
            'USER_INACTIVE',
            `Përdoruesi "${resolvedUser.username}" është i çaktivizuar dhe nuk mund të shtohet në klub.`,
          );
        }
        targetUserId = resolvedUser.id;
        resolvedProfile = resolvedUser;
      }

      // Per rolet mesues (primary_teacher / mentor), verifiko school_role real nga authC (AD)
      const isTeacherRole =
        req.body.member_role === 'primary_teacher' || req.body.member_role === 'mentor';
      if (isTeacherRole) {
        if (!resolvedProfile) {
          resolvedProfile = await fetchUserByIdStrict(targetUserId, req.log);
        }
        if (!resolvedProfile) {
          throw new AppError(
            404,
            'USER_NOT_FOUND',
            'Përdoruesi i zgjedhur nuk u gjet në authC.',
          );
        }
        if (!resolvedProfile.is_active) {
          throw new AppError(
            409,
            'USER_INACTIVE',
            `Përdoruesi "${resolvedProfile.username}" është i çaktivizuar.`,
          );
        }
        if (!CLUB_TEACHER_ELIGIBLE_ROLES.has(resolvedProfile.school_role)) {
          throw new AppError(
            422,
            'INVALID_TEACHER_ROLE',
            'Vetëm anëtarët e stafit (Mësues, Shef Departamenti, Zyra Mësimore, Drejtoria, Admin) mund të shtohen si Mësues Primar ose Mentor.',
          );
        }
      }

      const settings = await fetchDynamicSettings(req.user!.rawToken, req.log);
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        const club = await loadClubWithYear(req.params.clubId, client, true);
        await assertRbac(
          {
            user_id: req.user!.id,
            school_role: req.user!.schoolRole,
            action: 'member.manage',
            resource_type: 'club',
            club_id: club.id,
            club_status: club.status,
          },
          req.log,
        );

        if (req.body.member_role !== 'primary_teacher' && req.body.member_role !== 'mentor') {
          if (club.max_members !== null) {
            const capRes = await client.query<{ count: string }>(
              `SELECT COUNT(*)::text AS count
               FROM club.club_members
               WHERE club_id = $1 AND status = 'active' AND member_role IN ('student','coordinator')`,
              [club.id],
            );
            if (Number(capRes.rows[0].count) >= club.max_members) {
              throw new AppError(409, 'CLUB_FULL', 'Club has reached its maximum capacity.');
            }
          }

          // Kontrollo politiken kumulative (total shkolle + kufiri i departamentit)
          const addDept = await getDepartmentById(club.department_id, client);
          const addLimits = resolveEffectiveDepartmentLimits(addDept, settings);
          await enforceStudentEnrollmentPolicy(client, {
            userId: targetUserId,
            academicYearId: club.academic_year_id,
            globalMaxClubs: settings.max_clubs_per_student,
            departmentId: club.department_id,
            departmentMaxClubs: addLimits.max_clubs_per_student,
            departmentName: addDept.name,
            actorIsSelf: false,
          });

          // Rregulli i Bllokut 1: nje nxenes duhet te jete te pakten Medium per t'u emeruar Koordinator_Klubi
          if (req.body.member_role === 'coordinator') {
            const lvl = await getStudentClubLevel(client, targetUserId, club.club_lineage_id);
            if (!hasRequiredLevel(lvl.current_level, 'medium')) {
              throw new AppError(
                422,
                'COORDINATOR_LEVEL_REQUIRED',
                'Një nxënës duhet të ketë arritur të paktën nivelin Medium në këtë klub për t’u emëruar Koordinator Klubi.',
              );
            }
          }
        }

        const { rows } = await client.query<{ id: string } & Record<string, unknown>>(
          `INSERT INTO club.club_members (club_id, user_id, member_role, status, joined_via, added_by)
           VALUES ($1, $2, $3, 'active', 'manual', $4)
           RETURNING *`,
          [club.id, targetUserId, req.body.member_role, req.user!.id],
        );
        const createdMember = rows[0];

        await client.query('COMMIT');

        // Sinkronizo me routeC VETEM pas COMMIT me rollback kompensues nese deshton
        try {
          await syncClubRoleAssignment(
            {
              clubId: club.id,
              userId: targetUserId,
              roleCode: memberRoleToRouteCode(req.body.member_role),
              grantedBy: req.user!.id,
            },
            req.log,
          );
        } catch (syncErr) {
          req.log.error(
            { err: syncErr, clubId: club.id, userId: targetUserId },
            'CRITICAL: routeC sync failed after manual member add; running compensating delete.',
          );
          await emitAuditLog(
            {
              actorId: req.user!.id,
              action: 'club.rbac_sync_failed',
              resourceType: 'club',
              resourceId: club.id,
              metadata: { operation: 'member_add', user_id: targetUserId, member_role: req.body.member_role },
            },
            req.log,
          );
          await db
            .query(`DELETE FROM club.club_members WHERE id = $1`, [createdMember.id])
            .catch((compErr) => {
              req.log.error(
                { err: compErr, membershipId: createdMember.id },
                'CRITICAL: compensating delete failed after manual member add routeC sync error.',
              );
            });
          throw syncErr;
        }

        // Invalido cache-in e anetarit te shtuar manualisht ne Redis DB 2
        await invalidateUserClubsCache([targetUserId], req.log);

        // Dergo njoftim in-app perdoruesit te shtuar ne klub
        await dispatchNotification(
          {
            recipientUserIds: [targetUserId],
            category: 'enrollment',
            title: `U shtuat në klubin ${club.name}`,
            body: `Tani jeni anëtar aktiv i klubit "${club.name}" me rolin "${req.body.member_role}".`,
            payload: { club_id: club.id, member_role: req.body.member_role, joined_via: 'manual' },
          },
          req.log,
        );

        await emitAuditLog(
          {
            actorId: req.user!.id,
            action: 'club.member_added',
            resourceType: 'club',
            resourceId: club.id,
            metadata: { user_id: targetUserId, member_role: req.body.member_role },
          },
          req.log,
        );
        return reply.code(201).send({ member: createdMember });
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    },
  );

  r.delete(
    '/api/v1/clubs/:clubId/members/:userId',
    {
      schema: {
        tags: ['Members'],
        summary: 'Remove a member from a club and revoke role in routeC',
        params: z.object({ clubId: z.string().uuid(), userId: z.string().uuid() }),
      },
    },
    async (req) => {
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        const club = await loadClubWithYear(req.params.clubId, client, true);
        await assertRbac(
          {
            user_id: req.user!.id,
            school_role: req.user!.schoolRole,
            action: 'member.manage',
            resource_type: 'club',
            club_id: club.id,
            club_status: club.status,
          },
          req.log,
        );

        // Lock te gjithe anetaret aktive per te garantuar te pakten 1 primary_teacher aktiv
        const activeMembersRes = await client.query<{
          id: string;
          user_id: string;
          member_role: MemberRoleDb;
        }>(
          `SELECT id, user_id, member_role
           FROM club.club_members
           WHERE club_id = $1 AND status = 'active'
           FOR UPDATE`,
          [club.id],
        );
        const targetMember = activeMembersRes.rows.find((m) => m.user_id === req.params.userId);
        if (!targetMember) {
          throw new AppError(404, 'MEMBER_NOT_FOUND', 'Active club member not found.');
        }

        if (targetMember.member_role === 'primary_teacher') {
          const primaryCount = activeMembersRes.rows.filter(
            (m) => m.member_role === 'primary_teacher',
          ).length;
          if (primaryCount <= 1) {
            throw new AppError(
              409,
              'LAST_PRIMARY_TEACHER',
              'Klubi duhet të ruajë të paktën një Mësues Primar aktiv. Transferoni rolin te një mësues tjetër fillimisht.',
            );
          }
        }

        await client.query(
          `UPDATE club.club_members
           SET status = 'removed', left_at = NOW()
           WHERE id = $1`,
          [targetMember.id],
        );
        const removedMembershipId = targetMember.id;

        await client.query('COMMIT');

        // Revoko rolin ne routeC VETEM pas COMMIT me rollback kompensues nese deshton
        try {
          await revokeClubRoleAssignment(
            { clubId: club.id, userId: req.params.userId, actorId: req.user!.id },
            req.log,
          );
        } catch (syncErr) {
          req.log.error(
            { err: syncErr, clubId: club.id, userId: req.params.userId },
            'CRITICAL: routeC revoke failed after member removal; restoring membership.',
          );
          await emitAuditLog(
            {
              actorId: req.user!.id,
              action: 'club.rbac_sync_failed',
              resourceType: 'club',
              resourceId: club.id,
              metadata: { operation: 'member_remove', user_id: req.params.userId },
            },
            req.log,
          );
          await db
            .query(
              `UPDATE club.club_members SET status = 'active', left_at = NULL WHERE id = $1`,
              [removedMembershipId],
            )
            .catch((compErr) => {
              req.log.error(
                { err: compErr, membershipId: removedMembershipId },
                'CRITICAL: compensating restore failed after routeC revoke error.',
              );
            });
          throw syncErr;
        }

        // Invalido cache-in e anetarit te hequr nga klubi ne Redis DB 2
        await invalidateUserClubsCache([req.params.userId], req.log);
        await emitAuditLog(
          {
            actorId: req.user!.id,
            action: 'club.member_removed',
            resourceType: 'club',
            resourceId: club.id,
            metadata: { user_id: req.params.userId },
          },
          req.log,
        );
        return { ok: true };
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    },
  );

  r.patch(
    '/api/v1/clubs/:clubId/members/:userId/role',
    {
      schema: {
        tags: ['Members'],
        summary: 'Promote/demote member (e.g. Koordinator_Klubi) and sync delegated overrides in routeC',
        params: z.object({ clubId: z.string().uuid(), userId: z.string().uuid() }),
        body: z.object({
          member_role: z.enum(['primary_teacher', 'mentor', 'coordinator', 'student']),
          delegated_permissions: z.array(z.string().min(1).max(96)).optional(),
        }),
      },
    },
    async (req) => {
      // Kontrolli RBAC dhe Archived Guard ekzekutohet i pari perpara cdo thirrjeje tjeter te rrjetit
      const precheckClub = await loadClubWithYear(req.params.clubId);
      await assertRbac(
        {
          user_id: req.user!.id,
          school_role: req.user!.schoolRole,
          action: 'coordinator.assign',
          resource_type: 'club',
          club_id: precheckClub.id,
          club_status: precheckClub.status,
        },
        req.log,
      );

      // Kontroll paraprak (jashte transaksionit DB): nese po caktohet primary_teacher / mentor,
      // verifiko qe perdoruesi eshte aktiv dhe ka school_role te lejuar nga AD
      const promotingToTeacher =
        req.body.member_role === 'primary_teacher' || req.body.member_role === 'mentor';
      if (promotingToTeacher) {
        const targetProfile = await fetchUserByIdStrict(req.params.userId, req.log);
        if (!targetProfile) {
          throw new AppError(404, 'USER_NOT_FOUND', 'Përdoruesi i zgjedhur nuk u gjet në authC.');
        }
        if (!targetProfile.is_active) {
          throw new AppError(
            409,
            'USER_INACTIVE',
            `Përdoruesi "${targetProfile.username}" është i çaktivizuar.`,
          );
        }
        if (!CLUB_TEACHER_ELIGIBLE_ROLES.has(targetProfile.school_role)) {
          throw new AppError(
            422,
            'INVALID_TEACHER_ROLE',
            'Vetëm anëtarët e stafit (Mësues, Shef Departamenti, Zyra Mësimore, Drejtoria, Admin) mund të marrin rolin Mësues Primar ose Mentor.',
          );
        }
      }

      // Kur PATCH nuk dergon delegated_permissions per nje coordinator, ruaj overrides ekzistuese
      // nga routeC (fail-closed me 503 nese routeC nuk pergjigjet, qe te mos fshihen aksidentalisht)
      let overrides: Array<{ permission_code: string; effect: 'allow' | 'deny' }> = [];
      let effectiveDelegatedLog: string[] = [];
      if (req.body.member_role === 'coordinator') {
        if (req.body.delegated_permissions !== undefined) {
          const uniquePerms = Array.from(new Set(req.body.delegated_permissions));
          overrides = uniquePerms.map((code) => ({
            permission_code: code,
            effect: 'allow' as const,
          }));
          effectiveDelegatedLog = uniquePerms;
        } else {
          const currentAssignments = await fetchClubAssignments(req.params.clubId, req.log);
          if (currentAssignments === null) {
            throw new AppError(
              503,
              'RBAC_UNAVAILABLE',
              'Nuk mund të lexohen lejet ekzistuese të koordinatorit nga routeC.',
            );
          }
          const existingAssignment = currentAssignments.get(req.params.userId);
          if (existingAssignment) {
            overrides = existingAssignment.overrides.map((o) => ({
              permission_code: o.permission_code,
              effect: o.effect,
            }));
            effectiveDelegatedLog = existingAssignment.overrides
              .filter((o) => o.effect === 'allow')
              .map((o) => o.permission_code);
          }
        }
      }

      const settings = await fetchDynamicSettings(req.user!.rawToken, req.log);
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        const club = await loadClubWithYear(req.params.clubId, client, true);
        await assertRbac(
          {
            user_id: req.user!.id,
            school_role: req.user!.schoolRole,
            action: 'coordinator.assign',
            resource_type: 'club',
            club_id: club.id,
            club_status: club.status,
          },
          req.log,
        );

        // Lock te gjithe anetaret aktive per kontrollin LAST_PRIMARY_TEACHER dhe kapacitetin
        const activeMembersRes = await client.query<{
          id: string;
          user_id: string;
          member_role: MemberRoleDb;
        }>(
          `SELECT id, user_id, member_role
           FROM club.club_members
           WHERE club_id = $1 AND status = 'active'
           FOR UPDATE`,
          [club.id],
        );
        const prevMember = activeMembersRes.rows.find((m) => m.user_id === req.params.userId);
        if (!prevMember) {
          throw new AppError(404, 'MEMBER_NOT_FOUND', 'Active club member not found.');
        }

        // Garanto te pakten 1 primary_teacher aktiv ne klub gjate transferimit/uljes se rolit
        if (
          prevMember.member_role === 'primary_teacher' &&
          req.body.member_role !== 'primary_teacher'
        ) {
          const primaryCount = activeMembersRes.rows.filter(
            (m) => m.member_role === 'primary_teacher',
          ).length;
          if (primaryCount <= 1) {
            throw new AppError(
              409,
              'LAST_PRIMARY_TEACHER',
              'Klubi duhet të ruajë të paktën një Mësues Primar aktiv. Transferoni rolin te një mësues tjetër fillimisht.',
            );
          }
        }

        // Kur nje mentor ose primary_teacher ulet ne student/coordinator, apliko kufijte max_members & max_clubs_per_student
        const wasTeacher =
          prevMember.member_role === 'primary_teacher' || prevMember.member_role === 'mentor';
        const becomesStudentSeat =
          req.body.member_role === 'student' || req.body.member_role === 'coordinator';
        if (wasTeacher && becomesStudentSeat) {
          if (club.max_members !== null) {
            const studentSeatCount = activeMembersRes.rows.filter(
              (m) => m.member_role === 'student' || m.member_role === 'coordinator',
            ).length;
            if (studentSeatCount >= club.max_members) {
              throw new AppError(409, 'CLUB_FULL', 'Club has reached its maximum capacity.');
            }
          }
          // Kontrollo politiken kumulative (total shkolle + kufiri i departamentit)
          const roleDept = await getDepartmentById(club.department_id, client);
          const roleLimits = resolveEffectiveDepartmentLimits(roleDept, settings);
          await enforceStudentEnrollmentPolicy(client, {
            userId: req.params.userId,
            academicYearId: club.academic_year_id,
            globalMaxClubs: settings.max_clubs_per_student,
            departmentId: club.department_id,
            departmentMaxClubs: roleLimits.max_clubs_per_student,
            departmentName: roleDept.name,
            actorIsSelf: false,
          });
        }

        // Rregulli i Bllokut 1: caktimi si Koordinator_Klubi kerkon nivel minimal Medium
        if (req.body.member_role === 'coordinator' && prevMember.member_role !== 'coordinator') {
          const lvl = await getStudentClubLevel(client, req.params.userId, club.club_lineage_id);
          if (!hasRequiredLevel(lvl.current_level, 'medium')) {
            throw new AppError(
              422,
              'COORDINATOR_LEVEL_REQUIRED',
              'Një nxënës duhet të ketë arritur të paktën nivelin Medium në këtë klub për t’u emëruar Koordinator Klubi.',
            );
          }
        }

        const { rows } = await client.query(
          `UPDATE club.club_members
           SET member_role = $2
           WHERE id = $1
           RETURNING *`,
          [prevMember.id, req.body.member_role],
        );

        await client.query('COMMIT');

        // Sinkronizo rolin dhe overrides ne routeC pas COMMIT me rollback kompensues
        try {
          await syncClubRoleAssignment(
            {
              clubId: club.id,
              userId: req.params.userId,
              roleCode: memberRoleToRouteCode(req.body.member_role),
              grantedBy: req.user!.id,
              overrides,
            },
            req.log,
          );
        } catch (syncErr) {
          req.log.error(
            { err: syncErr, clubId: club.id, userId: req.params.userId },
            'CRITICAL: routeC sync failed after member role update; reverting member_role.',
          );
          await emitAuditLog(
            {
              actorId: req.user!.id,
              action: 'club.rbac_sync_failed',
              resourceType: 'club',
              resourceId: club.id,
              metadata: {
                operation: 'member_role_change',
                user_id: req.params.userId,
                previous_role: prevMember.member_role,
                attempted_role: req.body.member_role,
              },
            },
            req.log,
          );
          await db
            .query(`UPDATE club.club_members SET member_role = $2 WHERE id = $1`, [
              prevMember.id,
              prevMember.member_role,
            ])
            .catch((compErr) => {
              req.log.error(
                { err: compErr, membershipId: prevMember.id },
                'CRITICAL: compensating role revert failed after routeC sync error.',
              );
            });
          throw syncErr;
        }

        // Invalido cache-in e perdoruesit qe member_role i ri te reflektohet menjehere ne /auth/me
        await invalidateUserClubsCache([req.params.userId], req.log);
        await emitAuditLog(
          {
            actorId: req.user!.id,
            action: 'club.member_role_changed',
            resourceType: 'club',
            resourceId: club.id,
            metadata: {
              user_id: req.params.userId,
              previous_role: prevMember.member_role,
              member_role: req.body.member_role,
              delegated_permissions: effectiveDelegatedLog,
            },
          },
          req.log,
        );
        return {
          member: {
            ...rows[0],
            delegated_permissions: effectiveDelegatedLog,
          },
        };
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    },
  );

  r.get(
    '/api/v1/clubs/:clubId/enrollment-requests',
    {
      schema: {
        tags: ['Enrollment'],
        summary: 'List enrollment requests for a club',
        params: z.object({ clubId: z.string().uuid() }),
        querystring: z.object({
          status: z.enum(['pending', 'approved', 'rejected', 'cancelled']).optional(),
        }),
      },
    },
    async (req) => {
      const club = await loadClubWithYear(req.params.clubId);
      await assertRbac(
        {
          user_id: req.user!.id,
          school_role: req.user!.schoolRole,
          action: 'member.approve',
          resource_type: 'club',
          club_id: club.id,
          club_status: club.status,
        },
        req.log,
      );

      const params: unknown[] = [club.id];
      const statusClause = req.query.status
        ? (() => {
            params.push(req.query.status);
            return `AND status = $${params.length}`;
          })()
        : '';

      const { rows } = await db.query<{
        id: string;
        club_id: string;
        user_id: string;
        student_note: string;
        status: string;
        reviewed_by: string | null;
        review_note: string;
        reviewed_at: string | null;
        created_at: string;
      }>(
        `SELECT * FROM club.enrollment_requests
         WHERE club_id = $1 ${statusClause}
         ORDER BY created_at DESC`,
        params,
      );

      const profiles = await fetchUsersBatch(rows.map((row) => row.user_id), req.log);
      return {
        requests: rows.map((row) => ({
          ...row,
          reviewed_at: row.reviewed_at ? new Date(row.reviewed_at).toISOString() : null,
          created_at: new Date(row.created_at).toISOString(),
          user: profiles.get(row.user_id) ?? null,
        })),
      };
    },
  );

  r.post(
    '/api/v1/clubs/:clubId/enrollment-requests/:reqId/review',
    {
      schema: {
        tags: ['Enrollment'],
        summary: 'Approve or reject a pending enrollment request atomically (FOR UPDATE)',
        params: z.object({ clubId: z.string().uuid(), reqId: z.string().uuid() }),
        body: z.object({
          decision: z.enum(['approved', 'rejected']),
          review_note: z.string().max(500).optional(),
        }),
      },
    },
    async (req) => {
      const settings = await fetchDynamicSettings(req.user!.rawToken, req.log);
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        const club = await loadClubWithYear(req.params.clubId, client, true);
        await assertRbac(
          {
            user_id: req.user!.id,
            school_role: req.user!.schoolRole,
            action: 'member.approve',
            resource_type: 'club',
            club_id: club.id,
            club_status: club.status,
          },
          req.log,
        );

        const reqRes = await client.query<{
          id: string;
          club_id: string;
          user_id: string;
          status: string;
        }>(
          `SELECT id, club_id, user_id, status
           FROM club.enrollment_requests
           WHERE id = $1 AND club_id = $2
           FOR UPDATE`,
          [req.params.reqId, club.id],
        );
        if (reqRes.rows.length === 0) {
          throw new AppError(404, 'REQUEST_NOT_FOUND', 'Enrollment request not found.');
        }
        const enrollReq = reqRes.rows[0];
        if (enrollReq.status !== 'pending') {
          throw new AppError(409, 'REQUEST_ALREADY_REVIEWED', 'Enrollment request has already been processed.');
        }

        let createdMembershipId: string | null = null;
        if (req.body.decision === 'approved') {
          if (club.max_members !== null) {
            const capRes = await client.query<{ count: string }>(
              `SELECT COUNT(*)::text AS count
               FROM club.club_members
               WHERE club_id = $1 AND status = 'active' AND member_role IN ('student','coordinator')`,
              [club.id],
            );
            if (Number(capRes.rows[0].count) >= club.max_members) {
              throw new AppError(409, 'CLUB_FULL', 'Club has reached its maximum capacity.');
            }
          }

          // Kontrollo politiken kumulative (total shkolle + kufiri i departamentit)
          const revDept = await getDepartmentById(club.department_id, client);
          const revLimits = resolveEffectiveDepartmentLimits(revDept, settings);
          await enforceStudentEnrollmentPolicy(client, {
            userId: enrollReq.user_id,
            academicYearId: club.academic_year_id,
            globalMaxClubs: settings.max_clubs_per_student,
            departmentId: club.department_id,
            departmentMaxClubs: revLimits.max_clubs_per_student,
            departmentName: revDept.name,
            actorIsSelf: false,
          });

          const insertedMember = await client.query<{ id: string }>(
            `INSERT INTO club.club_members (club_id, user_id, member_role, status, joined_via, added_by)
             VALUES ($1, $2, 'student', 'active', 'approval', $3)
             RETURNING id`,
            [club.id, enrollReq.user_id, req.user!.id],
          );
          createdMembershipId = insertedMember.rows[0].id;
        }

        const updatedRes = await client.query(
          `UPDATE club.enrollment_requests
           SET status = $2, reviewed_by = $3, review_note = $4, reviewed_at = NOW()
           WHERE id = $1
           RETURNING *`,
          [enrollReq.id, req.body.decision, req.user!.id, req.body.review_note ?? ''],
        );

        await client.query('COMMIT');

        // Sinkronizo me routeC VETEM pas COMMIT dhe kthe mbrapsht nese routeC deshton
        if (req.body.decision === 'approved') {
          try {
            await syncClubRoleAssignment(
              { clubId: club.id, userId: enrollReq.user_id, roleCode: 'Nxenes', grantedBy: req.user!.id },
              req.log,
            );
          } catch (syncErr) {
            req.log.error(
              { err: syncErr, clubId: club.id, userId: enrollReq.user_id, requestId: enrollReq.id },
              'CRITICAL: routeC sync failed after enrollment approval; compensating DB changes.',
            );
            await emitAuditLog(
              {
                actorId: req.user!.id,
                action: 'club.rbac_sync_failed',
                resourceType: 'club',
                resourceId: club.id,
                metadata: { operation: 'enrollment_approve', user_id: enrollReq.user_id, request_id: enrollReq.id },
              },
              req.log,
            );
            if (createdMembershipId) {
              await db
                .query(`DELETE FROM club.club_members WHERE id = $1`, [createdMembershipId])
                .catch((compErr) => {
                  req.log.error(
                    { err: compErr, membershipId: createdMembershipId },
                    'CRITICAL: compensating member delete failed after routeC sync error.',
                  );
                });
            }
            await db
              .query(
                `UPDATE club.enrollment_requests
                 SET status = 'pending', reviewed_by = NULL, review_note = '', reviewed_at = NULL
                 WHERE id = $1`,
                [enrollReq.id],
              )
              .catch((compErr) => {
                req.log.error(
                  { err: compErr, requestId: enrollReq.id },
                  'CRITICAL: compensating request revert failed after routeC sync error.',
                );
              });
            throw syncErr;
          }
          await invalidateUserClubsCache([enrollReq.user_id], req.log);
        }

        await dispatchNotification(
          {
            recipientUserIds: [enrollReq.user_id],
            category: 'enrollment',
            title:
              req.body.decision === 'approved'
                ? `Kërkesa u miratua: ${club.name}`
                : `Kërkesa u refuzua: ${club.name}`,
            body:
              req.body.decision === 'approved'
                ? `Tani jeni anëtar aktiv i klubit "${club.name}".`
                : `Kërkesa juaj për klubin "${club.name}" u refuzua.${req.body.review_note ? ` Shënim: ${req.body.review_note}` : ''}`,
            payload: { club_id: club.id, request_id: enrollReq.id, decision: req.body.decision },
          },
          req.log,
        );

        return { request: updatedRes.rows[0] };
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    },
  );
}
