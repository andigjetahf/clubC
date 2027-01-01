import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { db } from '../lib/clients.js';
import { AppError } from '../lib/errors.js';
import {
  assertRbac,
  dispatchNotification,
  emitAuditLog,
  fetchDynamicSettings,
  fetchUserByIdStrict,
  fetchUsersBatch,
} from '../lib/internal-clients.js';
import type { StudentPolicyRow } from '../lib/student-policy.js';
import { authenticateRequest } from '../plugins/jwt-auth.js';
import { PaginationQuerySchema } from '../schemas/common.js';

async function resolveAcademicYear(
  requestedYearId?: string,
): Promise<{ id: string; code: string; status: string }> {
  const { rows } = requestedYearId
    ? await db.query<{ id: string; code: string; status: string }>(
        `SELECT id, code, status FROM club.academic_years WHERE id = $1 LIMIT 1`,
        [requestedYearId],
      )
    : await db.query<{ id: string; code: string; status: string }>(
        `SELECT id, code, status FROM club.academic_years WHERE status = 'active' LIMIT 1`,
      );
  if (rows.length === 0) {
    throw new AppError(
      404,
      'ACADEMIC_YEAR_NOT_FOUND',
      requestedYearId
        ? 'Academic year not found.'
        : 'No active academic year found. Specify academic_year_id.',
    );
  }
  return rows[0];
}

export async function policyRoutes(app: FastifyInstance): Promise<void> {
  const r = app.withTypeProvider<ZodTypeProvider>();
  r.addHook('preHandler', authenticateRequest);

  // Lista e politikave dhe kuotave te nxenesve (vetem Zyra_Mesimore dhe Admin)
  r.get(
    '/api/v1/student-policies',
    {
      schema: {
        tags: ['Student Policies'],
        summary: 'List student club eligibility policies and quota overrides (Zyra_Mesimore / Admin)',
        querystring: PaginationQuerySchema.extend({
          academic_year_id: z.string().uuid().optional(),
          eligibility_status: z.enum(['eligible', 'suspended']).optional(),
          user_id: z.string().uuid().optional(),
        }),
      },
    },
    async (req) => {
      await assertRbac(
        {
          user_id: req.user!.id,
          school_role: req.user!.schoolRole,
          action: 'student.policy_manage',
          resource_type: 'system',
        },
        req.log,
      );

      const year = await resolveAcademicYear(req.query.academic_year_id);
      const settings = await fetchDynamicSettings(req.user!.rawToken, req.log);

      const params: unknown[] = [year.id];
      const conditions: string[] = [`p.academic_year_id = $1::uuid`];

      if (req.query.eligibility_status) {
        params.push(req.query.eligibility_status);
        conditions.push(`p.eligibility_status = $${params.length}`);
      }
      if (req.query.user_id) {
        params.push(req.query.user_id);
        conditions.push(`p.user_id = $${params.length}::uuid`);
      }

      const whereClause = conditions.join(' AND ');
      const offset = (req.query.page - 1) * req.query.limit;

      const [rowsRes, totalRes] = await Promise.all([
        db.query<StudentPolicyRow & { active_clubs_count: number }>(
          `SELECT p.user_id, p.academic_year_id, p.eligibility_status,
                  p.max_clubs_override, p.note, p.updated_by, p.updated_at,
                  -- Numero vetem klubet active dhe pending_approval per perputhje me student-policy.ts
                  (SELECT COUNT(DISTINCT m.club_id)::int
                   FROM club.club_members m
                   JOIN club.clubs c ON c.id = m.club_id
                   WHERE m.user_id = p.user_id
                     AND m.status = 'active'
                     AND m.member_role IN ('student', 'coordinator')
                     AND c.academic_year_id = p.academic_year_id
                     AND c.status IN ('active', 'pending_approval')) AS active_clubs_count
           FROM club.student_club_policies p
           WHERE ${whereClause}
           ORDER BY p.updated_at DESC
           LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
          [...params, req.query.limit, offset],
        ),
        db.query<{ count: string }>(
          `SELECT COUNT(*)::text AS count
           FROM club.student_club_policies p
           WHERE ${whereClause}`,
          params,
        ),
      ]);

      const userIds = rowsRes.rows.flatMap((row) => [row.user_id, row.updated_by]);
      const profiles = await fetchUsersBatch(userIds, req.log);

      return {
        academic_year: year,
        global_max_clubs_per_student: settings.max_clubs_per_student,
        items: rowsRes.rows.map((row) => ({
          ...row,
          effective_max_clubs:
            row.max_clubs_override !== null
              ? row.max_clubs_override
              : settings.max_clubs_per_student,
          updated_at: new Date(row.updated_at).toISOString(),
          user: profiles.get(row.user_id) ?? null,
          updated_by_user: profiles.get(row.updated_by) ?? null,
        })),
        total: Number(totalRes.rows[0].count),
        page: req.query.page,
        limit: req.query.limit,
      };
    },
  );

  // Krijon ose perditeson politiken e nje nxenesi per nje vit shkollor dhe e njofton in-app
  r.put(
    '/api/v1/student-policies/:userId',
    {
      schema: {
        tags: ['Student Policies'],
        summary: 'Upsert eligibility status and max_clubs_override for a student (Zyra_Mesimore / Admin)',
        params: z.object({ userId: z.string().uuid() }),
        body: z.object({
          academic_year_id: z.string().uuid().optional(),
          eligibility_status: z.enum(['eligible', 'suspended']),
          max_clubs_override: z.number().int().min(0).max(10).nullable().optional(),
          note: z.string().max(1000).optional(),
        }),
      },
    },
    async (req) => {
      await assertRbac(
        {
          user_id: req.user!.id,
          school_role: req.user!.schoolRole,
          action: 'student.policy_manage',
          resource_type: 'system',
        },
        req.log,
      );

      const year = await resolveAcademicYear(req.body.academic_year_id);
      const targetUser = await fetchUserByIdStrict(req.params.userId, req.log);
      if (!targetUser) {
        throw new AppError(404, 'USER_NOT_FOUND', 'Përdoruesi i zgjedhur nuk u gjet në authC.');
      }

      const maxOverride =
        req.body.max_clubs_override !== undefined ? req.body.max_clubs_override : null;
      const note = (req.body.note ?? '').trim();

      const { rows } = await db.query<StudentPolicyRow>(
        `INSERT INTO club.student_club_policies
           (user_id, academic_year_id, eligibility_status, max_clubs_override, note, updated_by, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, NOW())
         ON CONFLICT (user_id, academic_year_id) DO UPDATE
         SET eligibility_status = EXCLUDED.eligibility_status,
             max_clubs_override = EXCLUDED.max_clubs_override,
             note = EXCLUDED.note,
             updated_by = EXCLUDED.updated_by,
             updated_at = NOW()
         RETURNING user_id, academic_year_id, eligibility_status, max_clubs_override, note, updated_by, updated_at`,
        [req.params.userId, year.id, req.body.eligibility_status, maxOverride, note, req.user!.id],
      );

      const saved = rows[0];
      const quotaText =
        saved.max_clubs_override !== null
          ? ` Limiti maksimal i klubeve për ju u caktua në ${saved.max_clubs_override}.`
          : ' Po zbatohet limiti global i shkollës për numrin e klubeve.';
      const statusText =
        saved.eligibility_status === 'suspended'
          ? `Regjistrimi juaj në klube të reja për vitin shkollor ${year.code} është pezulluar (mund të vazhdoni projektet në klubet ku jeni aktiv).`
          : `Politika juaj e regjistrimit në klube për vitin shkollor ${year.code} është aktive (i lejuar).`;

      // Njofto automatikisht nxenesin in-app per cdo ndryshim politike/kuote
      await dispatchNotification(
        {
          recipientUserIds: [saved.user_id],
          category: 'system',
          title:
            saved.eligibility_status === 'suspended'
              ? `Politika e klubeve: Regjistrime të pezulluara (${year.code})`
              : `Politika e klubeve u përditësua (${year.code})`,
          body: `${statusText}${quotaText}${note ? ` Shënim: ${note}` : ''}`,
          payload: {
            academic_year_id: year.id,
            academic_year_code: year.code,
            eligibility_status: saved.eligibility_status,
            max_clubs_override: saved.max_clubs_override,
          },
        },
        req.log,
      );

      await emitAuditLog(
        {
          actorId: req.user!.id,
          action: 'student_policy.updated',
          resourceType: 'student_policy',
          resourceId: `${saved.user_id}:${year.id}`,
          metadata: {
            target_user_id: saved.user_id,
            academic_year_id: year.id,
            eligibility_status: saved.eligibility_status,
            max_clubs_override: saved.max_clubs_override,
            note,
          },
        },
        req.log,
      );

      return {
        policy: {
          ...saved,
          updated_at: new Date(saved.updated_at).toISOString(),
          user: targetUser,
        },
      };
    },
  );
}
