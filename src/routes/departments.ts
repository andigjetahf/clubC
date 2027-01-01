import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { CLUB_TEACHER_ELIGIBLE_ROLES } from '../lib/club-access.js';
import { db } from '../lib/clients.js';
import {
  getDepartmentById,
  invalidateDepartmentsCache,
  listDepartmentsCached,
  resolveEffectiveDepartmentLimits,
  serializeDepartmentRow,
  type DepartmentRow,
} from '../lib/departments.js';
import { AppError } from '../lib/errors.js';
import {
  assertRbac,
  emitAuditLog,
  fetchDynamicSettings,
  fetchUserByIdStrict,
  fetchUsersBatch,
  type UserSummary,
} from '../lib/internal-clients.js';
import { authenticateRequest } from '../plugins/jwt-auth.js';

const DepartmentCodeSchema = z
  .string()
  .min(2)
  .max(32)
  .regex(/^[a-z0-9_]+$/, 'Kodi duhet të përmbajë vetëm shkronja të vogla, numra dhe _.');
const DepartmentSlugSchema = z
  .string()
  .min(2)
  .max(64)
  .regex(/^[a-z0-9-]+$/, 'Slug duhet të përmbajë vetëm shkronja të vogla, numra dhe -.');

const NullableLimitSchema = z.number().int().min(1).max(20).nullable().optional();
const NullableTeamBoundSchema = z.number().int().min(1).max(6).nullable().optional();

/**
 * Verifikon qe `head_user_id` ekziston, eshte aktiv ne AD dhe ben pjese te stafi.
 * Kthen nje paralajmerim (nuk bllokon) nese nuk ka ende rolin AD `Shef_Departamenti`.
 */
async function validateDepartmentHeadUser(
  headUserId: string,
  log: Parameters<typeof fetchUserByIdStrict>[1],
): Promise<{ warning: string | null }> {
  const user = await fetchUserByIdStrict(headUserId, log);
  // Kontroll i sigurt strictNullChecks (TS18047) para aksesimit te fushave te perdoruesit
  if (!user) {
    throw new AppError(
      404,
      'HEAD_USER_NOT_FOUND',
      'Përdoruesi i zgjedhur si Shef Departamenti nuk u gjet.',
    );
  }
  if (!user.is_active) {
    throw new AppError(
      409,
      'HEAD_USER_INACTIVE',
      'Përdoruesi i zgjedhur si Shef Departamenti është i çaktivizuar në Active Directory.',
    );
  }
  if (!CLUB_TEACHER_ELIGIBLE_ROLES.has(user.school_role)) {
    throw new AppError(
      422,
      'HEAD_USER_NOT_STAFF',
      'Shefi i Departamentit duhet të jetë anëtar i stafit (jo nxënës).',
    );
  }
  const warning =
    user.school_role === 'Shef_Departamenti'
      ? null
      : `Vëmendje: "${user.full_name}" aktualisht ka rolin AD "${user.school_role}". Që të marrë miratimet e departamentit, duhet të shtohet në grupin AD "Shefa_Departamenti" (deri atëherë miratimet bien fallback te Admin).`;
  return { warning };
}

export async function departmentRoutes(app: FastifyInstance): Promise<void> {
  const r = app.withTypeProvider<ZodTypeProvider>();
  r.addHook('preHandler', authenticateRequest);

  // Lista e departamenteve me kufijte efektive dhe profilin e shefit te departamentit
  r.get(
    '/api/v1/departments',
    {
      schema: {
        tags: ['Departments'],
        summary: 'List school departments with head profiles and effective dynamic limits',
        querystring: z.object({
          include_archived: z
            .union([z.boolean(), z.enum(['true', 'false'])])
            .optional()
            .transform((v) => v === true || v === 'true'),
        }),
      },
    },
    async (req) => {
      const includeArchived = Boolean(req.query.include_archived) && req.user!.schoolRole === 'Admin';
      const [departments, globalSettings, countsRes] = await Promise.all([
        listDepartmentsCached(includeArchived, req.log),
        fetchDynamicSettings(req.user!.rawToken, req.log),
        db.query<{
          department_id: string;
          clubs_count: number;
          active_clubs_count: number;
          topics_count: number;
          published_topics_count: number;
        }>(
          `SELECT d.id AS department_id,
                  (SELECT COUNT(*)::int FROM club.clubs c WHERE c.department_id = d.id) AS clubs_count,
                  (SELECT COUNT(*)::int FROM club.clubs c WHERE c.department_id = d.id AND c.status IN ('active', 'pending_approval')) AS active_clubs_count,
                  (SELECT COUNT(*)::int FROM club.project_catalog_topics t WHERE t.department_id = d.id) AS topics_count,
                  (SELECT COUNT(*)::int FROM club.project_catalog_topics t WHERE t.department_id = d.id AND t.status IN ('published', 'pending_approval')) AS published_topics_count
           FROM club.departments d`,
        ),
      ]);

      const countMap = new Map(countsRes.rows.map((c) => [c.department_id, c]));
      const headIds = departments
        .map((d) => d.head_user_id)
        .filter((id): id is string => Boolean(id));
      const headProfiles = await fetchUsersBatch(headIds, req.log);

      return {
        global_defaults: {
          max_clubs_per_student: globalSettings.max_clubs_per_student,
          max_projects_per_student: globalSettings.max_projects_per_student,
          default_team_min: globalSettings.default_project_team_min,
          default_team_max: globalSettings.default_project_team_max,
        },
        items: departments.map((dept) => {
          const headUser = dept.head_user_id ? (headProfiles.get(dept.head_user_id) ?? null) : null;
          const counts = countMap.get(dept.id);
          return {
            ...dept,
            head_user: headUser,
            head_is_effective: Boolean(
              headUser && headUser.is_active && headUser.school_role === 'Shef_Departamenti',
            ),
            effective_limits: resolveEffectiveDepartmentLimits(dept, globalSettings),
            clubs_count: counts?.clubs_count ?? 0,
            active_clubs_count: counts?.active_clubs_count ?? 0,
            topics_count: counts?.topics_count ?? 0,
            published_topics_count: counts?.published_topics_count ?? 0,
          };
        }),
      };
    },
  );

  // Detajet e nje departamenti te vetem
  r.get(
    '/api/v1/departments/:departmentId',
    {
      schema: {
        tags: ['Departments'],
        summary: 'Get a single department with effective dynamic limits',
        params: z.object({ departmentId: z.string().uuid() }),
      },
    },
    async (req) => {
      const dept = await getDepartmentById(req.params.departmentId);
      const [globalSettings, headProfiles] = await Promise.all([
        fetchDynamicSettings(req.user!.rawToken, req.log),
        dept.head_user_id
          ? fetchUsersBatch([dept.head_user_id], req.log)
          : Promise.resolve(new Map<string, UserSummary>()),
      ]);
      const headUser = dept.head_user_id ? (headProfiles.get(dept.head_user_id) ?? null) : null;
      return {
        department: {
          ...dept,
          head_user: headUser,
          head_is_effective: Boolean(
            headUser && headUser.is_active && headUser.school_role === 'Shef_Departamenti',
          ),
          effective_limits: resolveEffectiveDepartmentLimits(dept, globalSettings),
        },
      };
    },
  );

  // Krijim i departamentit (vetem Admin / department.manage)
  r.post(
    '/api/v1/departments',
    {
      schema: {
        tags: ['Departments'],
        summary: 'Create a new department (Admin only)',
        body: z.object({
          code: DepartmentCodeSchema,
          slug: DepartmentSlugSchema.optional(),
          name: z.string().min(2).max(160),
          description: z.string().max(1000).default(''),
          head_user_id: z.string().uuid().nullable().optional(),
          max_clubs_per_student: NullableLimitSchema,
          max_projects_per_student: NullableLimitSchema,
          default_team_min: NullableTeamBoundSchema,
          default_team_max: NullableTeamBoundSchema,
        }),
      },
    },
    async (req, reply) => {
      await assertRbac(
        {
          user_id: req.user!.id,
          school_role: req.user!.schoolRole,
          action: 'department.manage',
          resource_type: 'department',
        },
        req.log,
      );

      if (
        req.body.default_team_min != null &&
        req.body.default_team_max != null &&
        req.body.default_team_min > req.body.default_team_max
      ) {
        throw new AppError(
          422,
          'INVALID_TEAM_BOUNDS',
          'default_team_min nuk mund të jetë më i madh se default_team_max.',
        );
      }

      let warning: string | null = null;
      if (req.body.head_user_id) {
        const res = await validateDepartmentHeadUser(req.body.head_user_id, req.log);
        warning = res.warning;
      }

      const slug = req.body.slug ?? req.body.code.replace(/_/g, '-');
      const { rows } = await db.query<DepartmentRow>(
        `INSERT INTO club.departments
           (code, slug, name, description, head_user_id,
            max_clubs_per_student, max_projects_per_student,
            default_team_min, default_team_max, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         RETURNING id, code, slug, name, description, head_user_id,
                   max_clubs_per_student, max_projects_per_student,
                   default_team_min, default_team_max,
                   is_active, archived_at, created_by, created_at, updated_at`,
        [
          req.body.code,
          slug,
          req.body.name.trim(),
          req.body.description.trim(),
          req.body.head_user_id ?? null,
          req.body.max_clubs_per_student ?? null,
          req.body.max_projects_per_student ?? null,
          req.body.default_team_min ?? null,
          req.body.default_team_max ?? null,
          req.user!.id,
        ],
      );

      const dept = serializeDepartmentRow(rows[0]);
      await invalidateDepartmentsCache(req.log);
      await emitAuditLog(
        {
          actorId: req.user!.id,
          action: 'department.created',
          resourceType: 'department',
          resourceId: dept.id,
          metadata: {
            code: dept.code,
            name: dept.name,
            head_user_id: dept.head_user_id,
            limits: {
              max_clubs_per_student: dept.max_clubs_per_student,
              max_projects_per_student: dept.max_projects_per_student,
              default_team_min: dept.default_team_min,
              default_team_max: dept.default_team_max,
            },
          },
        },
        req.log,
      );

      return reply.code(201).send({ department: dept, warning });
    },
  );

  // Editim i departamentit (emri, shefi, kufijte dinamike ose riaktivizimi)
  r.patch(
    '/api/v1/departments/:departmentId',
    {
      schema: {
        tags: ['Departments'],
        summary: 'Update department metadata, assigned head, or dynamic limits (Admin only)',
        params: z.object({ departmentId: z.string().uuid() }),
        body: z.object({
          name: z.string().min(2).max(160).optional(),
          description: z.string().max(1000).optional(),
          head_user_id: z.string().uuid().nullable().optional(),
          max_clubs_per_student: NullableLimitSchema,
          max_projects_per_student: NullableLimitSchema,
          default_team_min: NullableTeamBoundSchema,
          default_team_max: NullableTeamBoundSchema,
          is_active: z.boolean().optional(),
        }),
      },
    },
    async (req) => {
      await assertRbac(
        {
          user_id: req.user!.id,
          school_role: req.user!.schoolRole,
          action: 'department.manage',
          resource_type: 'department',
          resource_id: req.params.departmentId,
        },
        req.log,
      );

      const existing = await getDepartmentById(req.params.departmentId);

      // Verifiko rregullin default_team_min <= default_team_max pas bashkimit me vlerat ekzistuese
      const nextTeamMin =
        req.body.default_team_min !== undefined
          ? req.body.default_team_min
          : existing.default_team_min;
      const nextTeamMax =
        req.body.default_team_max !== undefined
          ? req.body.default_team_max
          : existing.default_team_max;
      if (nextTeamMin !== null && nextTeamMax !== null && nextTeamMin > nextTeamMax) {
        throw new AppError(
          422,
          'INVALID_TEAM_BOUNDS',
          'default_team_min nuk mund të jetë më i madh se default_team_max.',
        );
      }

      // Nese kerkohet arkivim permes PATCH is_active=false, zbato te njejtin rregull sigurie
      if (req.body.is_active === false && existing.is_active) {
        const activeUsageRes = await db.query<{ clubs: number; topics: number }>(
          `SELECT
             (SELECT COUNT(*)::int FROM club.clubs
              WHERE department_id = $1 AND status IN ('active', 'pending_approval')) AS clubs,
             (SELECT COUNT(*)::int FROM club.project_catalog_topics
              WHERE department_id = $1 AND status IN ('published', 'pending_approval')) AS topics`,
          [existing.id],
        );
        if (activeUsageRes.rows[0].clubs > 0 || activeUsageRes.rows[0].topics > 0) {
          throw new AppError(
            409,
            'DEPARTMENT_HAS_ACTIVE_ITEMS',
            'Departamenti nuk mund të arkivohet sa kohë ka klube active/pending_approval ose tema published/pending_approval.',
          );
        }
      }

      let warning: string | null = null;
      if (req.body.head_user_id) {
        const res = await validateDepartmentHeadUser(req.body.head_user_id, req.log);
        warning = res.warning;
      }

      const { rows } = await db.query<DepartmentRow>(
        `UPDATE club.departments
         SET name = COALESCE($2, name),
             description = COALESCE($3, description),
             head_user_id = CASE WHEN $4::boolean THEN $5::uuid ELSE head_user_id END,
             max_clubs_per_student = CASE WHEN $6::boolean THEN $7::smallint ELSE max_clubs_per_student END,
             max_projects_per_student = CASE WHEN $8::boolean THEN $9::smallint ELSE max_projects_per_student END,
             default_team_min = CASE WHEN $10::boolean THEN $11::smallint ELSE default_team_min END,
             default_team_max = CASE WHEN $12::boolean THEN $13::smallint ELSE default_team_max END,
             is_active = COALESCE($14::boolean, is_active),
             archived_at = CASE
               WHEN $14::boolean IS NULL THEN archived_at
               WHEN $14::boolean = FALSE THEN COALESCE(archived_at, NOW())
               ELSE NULL
             END
         WHERE id = $1
         RETURNING id, code, slug, name, description, head_user_id,
                   max_clubs_per_student, max_projects_per_student,
                   default_team_min, default_team_max,
                   is_active, archived_at, created_by, created_at, updated_at`,
        [
          existing.id,
          req.body.name?.trim() ?? null,
          req.body.description !== undefined ? req.body.description.trim() : null,
          req.body.head_user_id !== undefined,
          req.body.head_user_id ?? null,
          req.body.max_clubs_per_student !== undefined,
          req.body.max_clubs_per_student ?? null,
          req.body.max_projects_per_student !== undefined,
          req.body.max_projects_per_student ?? null,
          req.body.default_team_min !== undefined,
          req.body.default_team_min ?? null,
          req.body.default_team_max !== undefined,
          req.body.default_team_max ?? null,
          req.body.is_active ?? null,
        ],
      );

      const updated = serializeDepartmentRow(rows[0]);
      await invalidateDepartmentsCache(req.log);
      await emitAuditLog(
        {
          actorId: req.user!.id,
          action: 'department.updated',
          resourceType: 'department',
          resourceId: updated.id,
          metadata: {
            changes: req.body,
            previous_head_user_id: existing.head_user_id,
          },
        },
        req.log,
      );

      return { department: updated, warning };
    },
  );

  // Arkivim ose fshirje fizike e departamentit (vetem Admin)
  r.delete(
    '/api/v1/departments/:departmentId',
    {
      schema: {
        tags: ['Departments'],
        summary: 'Delete (if completely unused) or archive (if no active clubs/topics) a department',
        params: z.object({ departmentId: z.string().uuid() }),
      },
    },
    async (req) => {
      await assertRbac(
        {
          user_id: req.user!.id,
          school_role: req.user!.schoolRole,
          action: 'department.manage',
          resource_type: 'department',
          resource_id: req.params.departmentId,
        },
        req.log,
      );

      const client = await db.connect();
      let mode: 'deleted' | 'archived';
      let deptCode = '';
      try {
        await client.query('BEGIN');
        const existing = await getDepartmentById(req.params.departmentId, client, { forUpdate: true });
        deptCode = existing.code;

        const usageRes = await client.query<{
          total_clubs: number;
          active_clubs: number;
          total_topics: number;
          active_topics: number;
        }>(
          `SELECT
             (SELECT COUNT(*)::int FROM club.clubs WHERE department_id = $1) AS total_clubs,
             (SELECT COUNT(*)::int FROM club.clubs WHERE department_id = $1 AND status IN ('active', 'pending_approval')) AS active_clubs,
             (SELECT COUNT(*)::int FROM club.project_catalog_topics WHERE department_id = $1) AS total_topics,
             (SELECT COUNT(*)::int FROM club.project_catalog_topics WHERE department_id = $1 AND status IN ('published', 'pending_approval')) AS active_topics`,
          [existing.id],
        );
        const u = usageRes.rows[0];
        if (u.active_clubs > 0 || u.active_topics > 0) {
          throw new AppError(
            409,
            'DEPARTMENT_HAS_ACTIVE_ITEMS',
            'Departamenti ka klube active/pending_approval ose tema published/pending_approval dhe nuk mund të arkivohet ose fshihet.',
          );
        }

        if (u.total_clubs === 0 && u.total_topics === 0) {
          await client.query(`DELETE FROM club.departments WHERE id = $1`, [existing.id]);
          mode = 'deleted';
        } else {
          await client.query(
            `UPDATE club.departments
             SET is_active = FALSE, archived_at = COALESCE(archived_at, NOW())
             WHERE id = $1`,
            [existing.id],
          );
          mode = 'archived';
        }
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }

      await invalidateDepartmentsCache(req.log);
      await emitAuditLog(
        {
          actorId: req.user!.id,
          action: mode === 'deleted' ? 'department.deleted' : 'department.archived',
          resourceType: 'department',
          resourceId: req.params.departmentId,
          metadata: { code: deptCode },
        },
        req.log,
      );

      return { ok: true, mode };
    },
  );
}
