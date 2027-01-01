import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { db } from '../lib/clients.js';
import { AppError } from '../lib/errors.js';
import { verifyInternalServiceToken } from '../plugins/internal-auth.js';

export async function internalRoutes(app: FastifyInstance): Promise<void> {
  const r = app.withTypeProvider<ZodTypeProvider>();
  r.addHook('preHandler', verifyInternalServiceToken);

  // Per authC GET /api/v1/auth/me
  r.get(
    '/internal/users/:userId/active-clubs',
    {
      schema: {
        tags: ['Internal'],
        summary: 'List active clubs for a user (used by authC)',
        params: z.object({ userId: z.string().uuid() }),
      },
    },
    async (req) => {
      const { rows } = await db.query(
        `SELECT c.id, c.slug, c.name, c.category, c.department_id,
                d.name AS department_name, d.code AS department_code,
                c.status AS club_status,
                m.member_role, m.joined_at,
                ay.id AS academic_year_id, ay.code AS academic_year_code
         FROM club.club_members m
         JOIN club.clubs c ON c.id = m.club_id
         LEFT JOIN club.departments d ON d.id = c.department_id
         JOIN club.academic_years ay ON ay.id = c.academic_year_id
         WHERE m.user_id = $1
           AND m.status = 'active'
           AND ay.status = 'active'
         ORDER BY c.name ASC`,
        [req.params.userId],
      );
      return {
        clubs: rows.map((row) => ({
          ...row,
          joined_at: new Date(row.joined_at as string).toISOString(),
        })),
      };
    },
  );

  // Per authC: verifikon nese nje nxenes ka rol aktiv koordinatori ose lideri projekti
  // per te lejuar qasjen e kufizuar te GET /api/v1/auth/users/search
  r.get(
    '/internal/users/:userId/search-privilege',
    {
      schema: {
        tags: ['Internal'],
        summary: 'Check if user is an active club coordinator or project leader',
        params: z.object({ userId: z.string().uuid() }),
      },
    },
    async (req) => {
      const { rows } = await db.query<{
        is_coordinator: boolean;
        is_project_leader: boolean;
      }>(
        `SELECT
           EXISTS (
             SELECT 1 FROM club.club_members m
             JOIN club.clubs c ON c.id = m.club_id
             JOIN club.academic_years ay ON ay.id = c.academic_year_id
             WHERE m.user_id = $1
               AND m.status = 'active'
               AND m.member_role = 'coordinator'
               AND ay.status = 'active'
               AND c.status <> 'archived'
           ) AS is_coordinator,
           EXISTS (
             SELECT 1 FROM club.project_members pm
             JOIN club.projects p ON p.id = pm.project_id
             JOIN club.clubs c ON c.id = p.club_id
             JOIN club.academic_years ay ON ay.id = c.academic_year_id
             WHERE pm.user_id = $1
               AND pm.team_role = 'leader'
               AND ay.status = 'active'
               AND c.status <> 'archived'
               AND EXISTS (
                 SELECT 1 FROM club.club_members cm
                 WHERE cm.club_id = c.id AND cm.user_id = $1 AND cm.status = 'active'
               )
           ) AS is_project_leader`,
        [req.params.userId],
      );
      return {
        is_coordinator: Boolean(rows[0]?.is_coordinator),
        is_project_leader: Boolean(rows[0]?.is_project_leader),
      };
    },
  );

  // Per backendC GET /api/v1/core/reports/overview
  r.get(
    '/internal/stats/overview',
    {
      schema: {
        tags: ['Internal'],
        summary: 'Global club/project/material statistics for backendC overview reports',
      },
    },
    async () => {
      const [
        activeYearRes,
        clubsRes,
        membersRes,
        pendingReqRes,
        materialsRes,
        projectsRes,
        submissionsRes,
        evaluationsRes,
        quizzesRes,
        levelsRes,
        reportsRes,
        equipmentRes,
        purchaseOrdersRes,
        reservationsRes,
        catalogRes,
      ] = await Promise.all([
        db.query(`SELECT id, code, starts_on::text, ends_on::text FROM club.academic_years WHERE status = 'active' LIMIT 1`),
        db.query<{
          total: string;
          draft: string;
          pending_approval: string;
          active: string;
          rejected: string;
          archived: string;
        }>(
          `SELECT COUNT(*)::text AS total,
                  COUNT(*) FILTER (WHERE status = 'draft')::text AS draft,
                  COUNT(*) FILTER (WHERE status = 'pending_approval')::text AS pending_approval,
                  COUNT(*) FILTER (WHERE status = 'active')::text AS active,
                  COUNT(*) FILTER (WHERE status = 'rejected')::text AS rejected,
                  COUNT(*) FILTER (WHERE status = 'archived')::text AS archived
           FROM club.clubs`,
        ),
        db.query<{ active_memberships: string; unique_students: string; unique_teachers: string }>(
          `SELECT COUNT(*)::text AS active_memberships,
                  COUNT(DISTINCT user_id) FILTER (WHERE member_role IN ('student','coordinator'))::text AS unique_students,
                  COUNT(DISTINCT user_id) FILTER (WHERE member_role IN ('primary_teacher','mentor'))::text AS unique_teachers
           FROM club.club_members m
           JOIN club.clubs c ON c.id = m.club_id
           WHERE m.status = 'active' AND c.status = 'active'`,
        ),
        db.query<{ count: string }>(
          `SELECT COUNT(*)::text AS count FROM club.enrollment_requests WHERE status = 'pending'`,
        ),
        db.query<{ count: string }>(
          `SELECT COUNT(*)::text AS count FROM club.materials WHERE status = 'active'`,
        ),
        db.query<{
          total: string;
          draft: string;
          submitted: string;
          needs_revision: string;
          approved: string;
          evaluated: string;
        }>(
          `SELECT COUNT(*)::text AS total,
                  COUNT(*) FILTER (WHERE current_status = 'draft')::text AS draft,
                  COUNT(*) FILTER (WHERE current_status = 'submitted')::text AS submitted,
                  COUNT(*) FILTER (WHERE current_status = 'needs_revision')::text AS needs_revision,
                  COUNT(*) FILTER (WHERE current_status = 'approved')::text AS approved,
                  COUNT(*) FILTER (WHERE current_status = 'evaluated')::text AS evaluated
           FROM club.projects`,
        ),
        db.query<{ count: string }>(`SELECT COUNT(*)::text AS count FROM club.project_submissions`),
        db.query<{ count: string }>(`SELECT COUNT(*)::text AS count FROM club.evaluations`),
        // Numëruesit e kuizeve 2-shtresore dhe tentativave (010)
        db.query<{
          total_active: string;
          school_published: string;
          club_published: string;
          total_attempts: string;
        }>(
          `SELECT
             (SELECT COUNT(*)::text FROM club.quizzes WHERE status = 'active') AS total_active,
             (SELECT COUNT(*)::text FROM club.quizzes WHERE scope = 'school' AND status = 'active' AND visibility = 'published') AS school_published,
             (SELECT COUNT(*)::text FROM club.quizzes WHERE scope = 'club' AND status = 'active' AND visibility = 'published') AS club_published,
             (SELECT COUNT(*)::text FROM club.quiz_attempts) AS total_attempts`,
        ),
        // Shperndarja e niveleve gamification dhe kerkesave Medium -> Hard ne pritje (010)
        db.query<{
          medium: string;
          hard: string;
          legendary: string;
          pending_requests: string;
        }>(
          `SELECT
             (SELECT COUNT(*)::text FROM club.student_club_levels WHERE current_level = 'medium') AS medium,
             (SELECT COUNT(*)::text FROM club.student_club_levels WHERE current_level = 'hard') AS hard,
             (SELECT COUNT(*)::text FROM club.student_club_levels WHERE current_level = 'legendary') AS legendary,
             (SELECT COUNT(*)::text FROM club.level_promotion_requests WHERE status = 'pending') AS pending_requests`,
        ),
        // Raportet periodike te klubeve (009)
        db.query<{ total: string; pending_review: string; approved: string }>(
          `SELECT
             COUNT(*)::text AS total,
             COUNT(*) FILTER (WHERE status = 'submitted')::text AS pending_review,
             COUNT(*) FILTER (WHERE status = 'approved')::text AS approved
           FROM club.club_reports`,
        ),
        // Inventari teknik i pajisjeve (009)
        db.query<{ active_items: string; needs_maintenance: string; out_of_service: string }>(
          `SELECT
             COUNT(*)::text AS active_items,
             COUNT(*) FILTER (WHERE condition_status = 'needs_maintenance')::text AS needs_maintenance,
             COUNT(*) FILTER (WHERE condition_status = 'out_of_service')::text AS out_of_service
           FROM club.club_equipment
           WHERE status = 'active'`,
        ),
        // Flete-Porosite (011)
        db.query<{
          total: string;
          pending_dept: string;
          ordered: string;
          delivered: string;
        }>(
          `SELECT
             COUNT(*)::text AS total,
             COUNT(*) FILTER (WHERE status = 'teacher_verified')::text AS pending_dept,
             COUNT(*) FILTER (WHERE status = 'ordered')::text AS ordered,
             COUNT(*) FILTER (WHERE status = 'delivered')::text AS delivered
           FROM club.purchase_orders`,
        ),
        // Rezervimet e pajisjeve (011)
        db.query<{ pending: string; confirmed: string; checked_out: string }>(
          `SELECT
             COUNT(*) FILTER (WHERE status = 'pending')::text AS pending,
             COUNT(*) FILTER (WHERE status = 'confirmed')::text AS confirmed,
             COUNT(*) FILTER (WHERE status = 'checked_out')::text AS checked_out
           FROM club.equipment_reservations`,
        ),
        // Katalogu Publik & Match (011)
        db.query<{ published_topics: string; pending_topics: string; pending_matches: string; approved_matches: string }>(
          `SELECT
             (SELECT COUNT(*)::text FROM club.project_catalog_topics WHERE status = 'published') AS published_topics,
             (SELECT COUNT(*)::text FROM club.project_catalog_topics WHERE status = 'pending_approval') AS pending_topics,
             (SELECT COUNT(*)::text FROM club.project_catalog_matches WHERE status IN ('pending_mentor', 'pending_dept')) AS pending_matches,
             (SELECT COUNT(*)::text FROM club.project_catalog_matches WHERE status = 'approved') AS approved_matches`,
        ),
      ]);

      return {
        active_academic_year: activeYearRes.rows[0] ?? null,
        clubs: {
          total: Number(clubsRes.rows[0].total),
          draft: Number(clubsRes.rows[0].draft),
          pending_approval: Number(clubsRes.rows[0].pending_approval),
          active: Number(clubsRes.rows[0].active),
          rejected: Number(clubsRes.rows[0].rejected),
          archived: Number(clubsRes.rows[0].archived),
        },
        participation: {
          active_memberships: Number(membersRes.rows[0].active_memberships),
          unique_active_students: Number(membersRes.rows[0].unique_students),
          unique_active_teachers: Number(membersRes.rows[0].unique_teachers),
          pending_enrollment_requests: Number(pendingReqRes.rows[0].count),
        },
        content: {
          active_materials: Number(materialsRes.rows[0].count),
          total_projects: Number(projectsRes.rows[0].total),
          projects_by_status: {
            draft: Number(projectsRes.rows[0].draft),
            submitted: Number(projectsRes.rows[0].submitted),
            needs_revision: Number(projectsRes.rows[0].needs_revision),
            approved: Number(projectsRes.rows[0].approved),
            evaluated: Number(projectsRes.rows[0].evaluated),
          },
          total_submissions: Number(submissionsRes.rows[0].count),
          total_evaluations: Number(evaluationsRes.rows[0].count),
        },
        quizzes: {
          total_active: Number(quizzesRes.rows[0].total_active),
          school_published: Number(quizzesRes.rows[0].school_published),
          club_published: Number(quizzesRes.rows[0].club_published),
          total_attempts: Number(quizzesRes.rows[0].total_attempts),
        },
        levels: {
          medium: Number(levelsRes.rows[0].medium),
          hard: Number(levelsRes.rows[0].hard),
          legendary: Number(levelsRes.rows[0].legendary),
          pending_requests: Number(levelsRes.rows[0].pending_requests),
        },
        reports: {
          total: Number(reportsRes.rows[0].total),
          pending_review: Number(reportsRes.rows[0].pending_review),
          approved: Number(reportsRes.rows[0].approved),
        },
        equipment: {
          active_items: Number(equipmentRes.rows[0].active_items),
          needs_maintenance: Number(equipmentRes.rows[0].needs_maintenance),
          out_of_service: Number(equipmentRes.rows[0].out_of_service),
        },
        purchase_orders: {
          total: Number(purchaseOrdersRes.rows[0].total),
          pending_dept: Number(purchaseOrdersRes.rows[0].pending_dept),
          ordered: Number(purchaseOrdersRes.rows[0].ordered),
          delivered: Number(purchaseOrdersRes.rows[0].delivered),
        },
        equipment_reservations: {
          pending: Number(reservationsRes.rows[0].pending),
          confirmed: Number(reservationsRes.rows[0].confirmed),
          checked_out: Number(reservationsRes.rows[0].checked_out),
        },
        catalog: {
          published_topics: Number(catalogRes.rows[0].published_topics),
          pending_topics: Number(catalogRes.rows[0].pending_topics),
          pending_matches: Number(catalogRes.rows[0].pending_matches),
          approved_matches: Number(catalogRes.rows[0].approved_matches),
        },
      };
    },
  );

  // Per backendC GET /api/v1/core/reports/clubs
  r.get(
    '/internal/stats/clubs',
    {
      schema: {
        tags: ['Internal'],
        summary: 'Per-club capacity, enrollment, material, and project statistics',
        querystring: z.object({ academic_year_id: z.string().uuid().optional() }),
      },
    },
    async (req) => {
      const params: unknown[] = [];
      const whereClause = req.query.academic_year_id
        ? (() => {
            params.push(req.query.academic_year_id);
            return `WHERE c.academic_year_id = $1::uuid`;
          })()
        : '';

      const { rows } = await db.query(
        `SELECT c.id, c.name, c.slug, c.category, c.department_id,
                d.name AS department_name, d.code AS department_code,
                c.status, c.enrollment_mode, c.max_members,
                c.created_by, c.academic_year_id, ay.code AS academic_year_code,
                (SELECT COUNT(*)::int FROM club.club_members m
                 WHERE m.club_id = c.id AND m.status = 'active' AND m.member_role IN ('student','coordinator')) AS active_student_count,
                (SELECT COUNT(*)::int FROM club.club_members m
                 WHERE m.club_id = c.id AND m.status = 'active' AND m.member_role IN ('primary_teacher','mentor')) AS teacher_count,
                (SELECT COUNT(*)::int FROM club.enrollment_requests er
                 WHERE er.club_id = c.id AND er.status = 'pending') AS pending_requests_count,
                (SELECT COUNT(*)::int FROM club.materials mat
                 WHERE mat.club_id = c.id AND mat.status = 'active') AS materials_count,
                (SELECT COUNT(*)::int FROM club.projects p
                 WHERE p.club_id = c.id) AS projects_count,
                (SELECT COUNT(*)::int FROM club.projects p
                 WHERE p.club_id = c.id AND p.current_status = 'submitted') AS submitted_projects_count,
                (SELECT COUNT(*)::int FROM club.projects p
                 WHERE p.club_id = c.id AND p.current_status IN ('approved','evaluated')) AS evaluated_projects_count,
                (SELECT COUNT(*)::int FROM club.club_equipment eq
                 WHERE eq.club_lineage_id = c.club_lineage_id AND eq.status = 'active') AS equipment_count,
                (SELECT COUNT(*)::int FROM club.club_reports cr
                 WHERE cr.club_id = c.id AND cr.status = 'submitted') AS pending_reports_count,
                (SELECT COUNT(*)::int FROM club.level_promotion_requests lr
                 WHERE lr.club_lineage_id = c.club_lineage_id AND lr.status = 'pending') AS pending_level_requests_count,
                (SELECT COUNT(*)::int FROM club.quizzes q
                 WHERE q.scope = 'club' AND q.club_lineage_id = c.club_lineage_id AND q.status = 'active') AS quizzes_count,
                (SELECT COUNT(*)::int FROM club.purchase_orders po
                 WHERE po.club_id = c.id AND po.status IN ('submitted', 'teacher_verified', 'approved', 'ordered')) AS open_purchase_orders_count,
                (SELECT COUNT(*)::int FROM club.equipment_reservations er
                 WHERE er.club_id = c.id AND er.status IN ('pending', 'confirmed', 'checked_out')) AS active_reservations_count
         FROM club.clubs c
         LEFT JOIN club.departments d ON d.id = c.department_id
         JOIN club.academic_years ay ON ay.id = c.academic_year_id
         ${whereClause}
         ORDER BY ay.starts_on DESC, c.name ASC`,
        params,
      );

      return { clubs: rows };
    },
  );

  // Per backendC GET /api/v1/core/reports/academic-years/:yearId
  r.get(
    '/internal/stats/academic-years/:yearId',
    {
      schema: {
        tags: ['Internal'],
        summary: 'Historical summary report for a specific academic year',
        params: z.object({ yearId: z.string().uuid() }),
      },
    },
    async (req) => {
      const yearRes = await db.query(
        `SELECT id, code, starts_on::text AS starts_on, ends_on::text AS ends_on, status
         FROM club.academic_years
         WHERE id = $1`,
        [req.params.yearId],
      );
      if (yearRes.rows.length === 0) {
        throw new AppError(404, 'ACADEMIC_YEAR_NOT_FOUND', 'Academic year not found.');
      }

      const [
        summaryRes,
        quizzesRes,
        levelsRes,
        reportsRes,
        equipmentRes,
        purchaseOrdersRes,
        reservationsRes,
        catalogRes,
        clubsRes,
      ] = await Promise.all([
        db.query<{
          club_count: string;
          archived_club_count: string;
          student_memberships: string;
          unique_students: string;
          materials_count: string;
          projects_count: string;
          evaluated_projects_count: string;
        }>(
          `SELECT
             COUNT(DISTINCT c.id)::text AS club_count,
             COUNT(DISTINCT c.id) FILTER (WHERE c.status = 'archived')::text AS archived_club_count,
             (SELECT COUNT(*)::text FROM club.club_members m
              JOIN club.clubs cc ON cc.id = m.club_id
              WHERE cc.academic_year_id = $1 AND m.status = 'active' AND m.member_role IN ('student','coordinator')) AS student_memberships,
             (SELECT COUNT(DISTINCT m.user_id)::text FROM club.club_members m
              JOIN club.clubs cc ON cc.id = m.club_id
              WHERE cc.academic_year_id = $1 AND m.status = 'active' AND m.member_role IN ('student','coordinator')) AS unique_students,
             (SELECT COUNT(*)::text FROM club.materials mat
              JOIN club.clubs cc ON cc.id = mat.club_id
              WHERE cc.academic_year_id = $1 AND mat.status = 'active') AS materials_count,
             (SELECT COUNT(*)::text FROM club.projects p
              WHERE p.academic_year_id = $1) AS projects_count,
             (SELECT COUNT(*)::text FROM club.projects p
              WHERE p.academic_year_id = $1 AND p.current_status IN ('approved','evaluated')) AS evaluated_projects_count
           FROM club.clubs c
           WHERE c.academic_year_id = $1`,
          [req.params.yearId],
        ),
        // Kuizet dhe tentativat e vitit shkollor (010)
        db.query<{
          total_active: string;
          school_published: string;
          club_published: string;
          total_attempts: string;
        }>(
          `SELECT
             (SELECT COUNT(*)::text FROM club.quizzes q
              WHERE q.status = 'active'
                AND (q.scope = 'school' OR EXISTS (
                  SELECT 1 FROM club.clubs cc WHERE cc.academic_year_id = $1 AND cc.club_lineage_id = q.club_lineage_id
                ))) AS total_active,
             (SELECT COUNT(*)::text FROM club.quizzes
              WHERE scope = 'school' AND status = 'active' AND visibility = 'published') AS school_published,
             (SELECT COUNT(*)::text FROM club.quizzes q
              WHERE q.scope = 'club' AND q.status = 'active' AND q.visibility = 'published'
                AND EXISTS (
                  SELECT 1 FROM club.clubs cc WHERE cc.academic_year_id = $1 AND cc.club_lineage_id = q.club_lineage_id
                )) AS club_published,
             (SELECT COUNT(*)::text FROM club.quiz_attempts qa
              JOIN club.quizzes q ON q.id = qa.quiz_id
              WHERE q.scope = 'school' OR EXISTS (
                SELECT 1 FROM club.clubs cc WHERE cc.academic_year_id = $1 AND cc.club_lineage_id = q.club_lineage_id
              )) AS total_attempts`,
          [req.params.yearId],
        ),
        // Shperndarja e niveleve dhe kerkesat per klubet e vitit shkollor (010)
        db.query<{
          medium: string;
          hard: string;
          legendary: string;
          pending_requests: string;
        }>(
          `SELECT
             (SELECT COUNT(*)::text FROM club.student_club_levels scl
              WHERE scl.current_level = 'medium'
                AND EXISTS (SELECT 1 FROM club.clubs cc WHERE cc.academic_year_id = $1 AND cc.club_lineage_id = scl.club_lineage_id)) AS medium,
             (SELECT COUNT(*)::text FROM club.student_club_levels scl
              WHERE scl.current_level = 'hard'
                AND EXISTS (SELECT 1 FROM club.clubs cc WHERE cc.academic_year_id = $1 AND cc.club_lineage_id = scl.club_lineage_id)) AS hard,
             (SELECT COUNT(*)::text FROM club.student_club_levels scl
              WHERE scl.current_level = 'legendary'
                AND EXISTS (SELECT 1 FROM club.clubs cc WHERE cc.academic_year_id = $1 AND cc.club_lineage_id = scl.club_lineage_id)) AS legendary,
             (SELECT COUNT(*)::text FROM club.level_promotion_requests lr
              JOIN club.clubs cc ON cc.id = lr.club_id
              WHERE cc.academic_year_id = $1 AND lr.status = 'pending') AS pending_requests`,
          [req.params.yearId],
        ),
        // Raportet periodike te vitit shkollor (009)
        db.query<{ total: string; pending_review: string; approved: string }>(
          `SELECT
             COUNT(*)::text AS total,
             COUNT(*) FILTER (WHERE status = 'submitted')::text AS pending_review,
             COUNT(*) FILTER (WHERE status = 'approved')::text AS approved
           FROM club.club_reports
           WHERE academic_year_id = $1`,
          [req.params.yearId],
        ),
        // Pajisjet aktive per linjat e klubeve te ketij viti (009)
        db.query<{ active_items: string; needs_maintenance: string; out_of_service: string }>(
          `SELECT
             COUNT(*)::text AS active_items,
             COUNT(*) FILTER (WHERE eq.condition_status = 'needs_maintenance')::text AS needs_maintenance,
             COUNT(*) FILTER (WHERE eq.condition_status = 'out_of_service')::text AS out_of_service
           FROM club.club_equipment eq
           WHERE eq.status = 'active'
             AND EXISTS (SELECT 1 FROM club.clubs cc WHERE cc.academic_year_id = $1 AND cc.club_lineage_id = eq.club_lineage_id)`,
          [req.params.yearId],
        ),
        // Flete-Porosite e vitit shkollor (011)
        db.query<{ total: string; pending_dept: string; ordered: string; delivered: string }>(
          `SELECT
             COUNT(*)::text AS total,
             COUNT(*) FILTER (WHERE status = 'teacher_verified')::text AS pending_dept,
             COUNT(*) FILTER (WHERE status = 'ordered')::text AS ordered,
             COUNT(*) FILTER (WHERE status = 'delivered')::text AS delivered
           FROM club.purchase_orders
           WHERE academic_year_id = $1`,
          [req.params.yearId],
        ),
        // Rezervimet e pajisjeve te klubeve te ketij viti (011)
        db.query<{ pending: string; confirmed: string; checked_out: string }>(
          `SELECT
             COUNT(*) FILTER (WHERE er.status = 'pending')::text AS pending,
             COUNT(*) FILTER (WHERE er.status = 'confirmed')::text AS confirmed,
             COUNT(*) FILTER (WHERE er.status = 'checked_out')::text AS checked_out
           FROM club.equipment_reservations er
           JOIN club.clubs cc ON cc.id = er.club_id
           WHERE cc.academic_year_id = $1`,
          [req.params.yearId],
        ),
        // Katalogu Publik dhe aplikimet Match te vitit shkollor (011)
        db.query<{
          published_topics: string;
          pending_topics: string;
          pending_matches: string;
          approved_matches: string;
        }>(
          `SELECT
             (SELECT COUNT(*)::text FROM club.project_catalog_topics
              WHERE status = 'published' AND (academic_year_id = $1 OR academic_year_id IS NULL)) AS published_topics,
             (SELECT COUNT(*)::text FROM club.project_catalog_topics
              WHERE status = 'pending_approval' AND (academic_year_id = $1 OR academic_year_id IS NULL)) AS pending_topics,
             (SELECT COUNT(*)::text FROM club.project_catalog_matches m
              JOIN club.clubs cc ON cc.id = m.club_id
              WHERE cc.academic_year_id = $1 AND m.status IN ('pending_mentor', 'pending_dept')) AS pending_matches,
             (SELECT COUNT(*)::text FROM club.project_catalog_matches m
              JOIN club.clubs cc ON cc.id = m.club_id
              WHERE cc.academic_year_id = $1 AND m.status = 'approved') AS approved_matches`,
          [req.params.yearId],
        ),
        db.query(
          `SELECT c.id, c.name, c.category, c.department_id,
                  d.name AS department_name, d.code AS department_code,
                  c.status, c.max_members,
                  (SELECT COUNT(*)::int FROM club.club_members m
                   WHERE m.club_id = c.id AND m.status = 'active' AND m.member_role IN ('student','coordinator')) AS total_students,
                  (SELECT COUNT(*)::int FROM club.projects p WHERE p.club_id = c.id) AS total_projects,
                  (SELECT COUNT(*)::int FROM club.materials mat WHERE mat.club_id = c.id AND mat.status = 'active') AS total_materials,
                  (SELECT COUNT(*)::int FROM club.club_equipment eq
                   WHERE eq.club_lineage_id = c.club_lineage_id AND eq.status = 'active') AS equipment_count,
                  (SELECT COUNT(*)::int FROM club.club_reports cr
                   WHERE cr.club_id = c.id AND cr.status = 'submitted') AS pending_reports_count,
                  (SELECT COUNT(*)::int FROM club.level_promotion_requests lr
                   WHERE lr.club_id = c.id AND lr.status = 'pending') AS pending_level_requests_count,
                  (SELECT COUNT(*)::int FROM club.quizzes q
                   WHERE q.scope = 'club' AND q.club_lineage_id = c.club_lineage_id AND q.status = 'active') AS quizzes_count,
                  (SELECT COUNT(*)::int FROM club.purchase_orders po
                   WHERE po.club_id = c.id AND po.status IN ('submitted', 'teacher_verified', 'approved', 'ordered')) AS open_purchase_orders_count,
                  (SELECT COUNT(*)::int FROM club.equipment_reservations er
                   WHERE er.club_id = c.id AND er.status IN ('pending', 'confirmed', 'checked_out')) AS active_reservations_count
           FROM club.clubs c
           LEFT JOIN club.departments d ON d.id = c.department_id
           WHERE c.academic_year_id = $1
           ORDER BY c.name ASC`,
          [req.params.yearId],
        ),
      ]);

      const s = summaryRes.rows[0];
      return {
        academic_year: yearRes.rows[0],
        summary: {
          club_count: Number(s.club_count),
          archived_club_count: Number(s.archived_club_count),
          student_memberships: Number(s.student_memberships),
          unique_students: Number(s.unique_students),
          materials_count: Number(s.materials_count),
          projects_count: Number(s.projects_count),
          evaluated_projects_count: Number(s.evaluated_projects_count),
          quizzes: {
            total_active: Number(quizzesRes.rows[0].total_active),
            school_published: Number(quizzesRes.rows[0].school_published),
            club_published: Number(quizzesRes.rows[0].club_published),
            total_attempts: Number(quizzesRes.rows[0].total_attempts),
          },
          levels: {
            medium: Number(levelsRes.rows[0].medium),
            hard: Number(levelsRes.rows[0].hard),
            legendary: Number(levelsRes.rows[0].legendary),
            pending_requests: Number(levelsRes.rows[0].pending_requests),
          },
          reports: {
            total: Number(reportsRes.rows[0].total),
            pending_review: Number(reportsRes.rows[0].pending_review),
            approved: Number(reportsRes.rows[0].approved),
          },
          equipment: {
            active_items: Number(equipmentRes.rows[0].active_items),
            needs_maintenance: Number(equipmentRes.rows[0].needs_maintenance),
            out_of_service: Number(equipmentRes.rows[0].out_of_service),
          },
          purchase_orders: {
            total: Number(purchaseOrdersRes.rows[0].total),
            pending_dept: Number(purchaseOrdersRes.rows[0].pending_dept),
            ordered: Number(purchaseOrdersRes.rows[0].ordered),
            delivered: Number(purchaseOrdersRes.rows[0].delivered),
          },
          equipment_reservations: {
            pending: Number(reservationsRes.rows[0].pending),
            confirmed: Number(reservationsRes.rows[0].confirmed),
            checked_out: Number(reservationsRes.rows[0].checked_out),
          },
          catalog: {
            published_topics: Number(catalogRes.rows[0].published_topics),
            pending_topics: Number(catalogRes.rows[0].pending_topics),
            pending_matches: Number(catalogRes.rows[0].pending_matches),
            approved_matches: Number(catalogRes.rows[0].approved_matches),
          },
        },
        clubs: clubsRes.rows,
      };
    },
  );
}
