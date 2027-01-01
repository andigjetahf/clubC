import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import type pg from 'pg';
import { z } from 'zod';
import { CLUB_TEACHER_ELIGIBLE_ROLES, canViewUnpublishedClub } from '../lib/club-access.js';
import { db } from '../lib/clients.js';
import { AppError } from '../lib/errors.js';
import {
  assertRbac,
  checkRbac,
  dispatchNotification,
  emitAuditLog,
  fetchDynamicSettings,
  fetchUserByIdStrict,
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
import {
  assertProjectFinalSubmitGates,
  ensureProjectGates,
} from '../lib/project-manual.js';
import { deleteStoredObjectQuietly } from '../lib/storage.js';
import { authenticateRequest } from '../plugins/jwt-auth.js';
import {
  ProfessionalFieldSchema,
  ProjectOriginTypeSchema,
  ProjectTierSchema,
  SubmissionStatusSchema,
  type ProfessionalField,
  type ProjectTier,
} from '../schemas/common.js';

type DeptApprovalStatus = 'not_required' | 'pending' | 'approved' | 'rejected';

type ProjectRow = {
  id: string;
  club_id: string;
  academic_year_id: string;
  title: string;
  description: string;
  project_type: 'individual' | 'group';
  min_team_size: number;
  max_team_size: number;
  visibility: 'club_only' | 'school_public';
  project_tier: ProjectTier;
  professional_field: ProfessionalField;
  origin_type: 'standard' | 'continuation' | 'public_catalog';
  continued_from_project_id: string | null;
  catalog_reference_text: string;
  current_status: 'draft' | 'submitted' | 'needs_revision' | 'approved' | 'evaluated';
  due_at: string | null;
  latest_submission_id: string | null;
  dept_approval_status: DeptApprovalStatus;
  dept_reviewed_by: string | null;
  dept_reviewed_at: string | null;
  dept_review_note: string;
  created_by: string;
  created_at: string;
  updated_at: string;
  club_status: 'draft' | 'pending_approval' | 'active' | 'rejected' | 'archived';
  club_name: string;
  club_department_id: string;
  club_lineage_id: string;
  club_created_by: string;
};

type SubmissionRow = {
  id: string;
  project_id: string;
  version_number: number;
  summary_note: string;
  status: 'draft' | 'submitted' | 'needs_revision' | 'approved' | 'evaluated';
  submitted_by: string;
  submitted_at: string | null;
  created_at: string;
};

async function loadProjectWithClub(
  projectId: string,
  client: pg.Pool | pg.PoolClient = db,
  forUpdate = false,
): Promise<ProjectRow> {
  const lock = forUpdate ? 'FOR UPDATE OF p' : '';
  const { rows } = await client.query<ProjectRow>(
    `SELECT p.*, c.status AS club_status, c.name AS club_name,
            c.department_id AS club_department_id,
            c.club_lineage_id, c.created_by AS club_created_by
     FROM club.projects p
     JOIN club.clubs c ON c.id = p.club_id
     WHERE p.id = $1
     ${lock}`,
    [projectId],
  );
  if (rows.length === 0) {
    throw new AppError(404, 'PROJECT_NOT_FOUND', 'Project not found.');
  }
  return rows[0];
}

async function isProjectTeamMember(
  projectId: string,
  userId: string,
  client: pg.Pool | pg.PoolClient = db,
): Promise<boolean> {
  const { rows } = await client.query(
    `SELECT 1 FROM club.project_members WHERE project_id = $1 AND user_id = $2 LIMIT 1`,
    [projectId, userId],
  );
  return rows.length > 0;
}

/**
 * Kthen rolin e perdoruesit ne projekt ('leader' | 'member' | 'mentor') ose null.
 * Perdoret per te zbatuar rregullat strikte te Leader_Projekti dhe Mesues_Mentor.
 */
async function getProjectTeamRole(
  projectId: string,
  userId: string,
  client: pg.Pool | pg.PoolClient = db,
): Promise<'leader' | 'member' | 'mentor' | null> {
  const { rows } = await client.query<{ team_role: 'leader' | 'member' | 'mentor' }>(
    `SELECT team_role FROM club.project_members WHERE project_id = $1 AND user_id = $2 LIMIT 1`,
    [projectId, userId],
  );
  return rows[0]?.team_role ?? null;
}

/**
 * Verifikon te drejten per veprime ekskluzive te Leader_Projekti (menaxhim ekipi,
 * Submit perfundimtar, fshirje projekti/drafti): lejohen vetem team_role='leader',
 * Mesues_Primar (club.manage) dhe Admin. Respekton gjithmone Archived Guard.
 */
async function assertProjectLeaderOrManager(
  input: {
    project: ProjectRow;
    user: { id: string; schoolRole: 'Admin' | 'Drejtoria' | 'Zyra_Mesimore' | 'Shef_Departamenti' | 'Mesues' | 'Nxenes' };
    teamRole: 'leader' | 'member' | 'mentor' | null;
    action: 'project.manage_team' | 'project.submit' | 'project.update';
    resourceType: 'project' | 'submission';
    resourceId: string;
    log: Parameters<typeof checkRbac>[1];
  },
): Promise<void> {
  if (input.project.club_status === 'archived') {
    throw new AppError(409, 'CLUB_ARCHIVED', 'This club is archived and read-only.');
  }

  if (input.teamRole === 'leader') {
    await assertRbac(
      {
        user_id: input.user.id,
        school_role: input.user.schoolRole,
        action: input.action,
        resource_type: input.resourceType,
        resource_id: input.resourceId,
        club_id: input.project.club_id,
        club_status: input.project.club_status,
        is_team_member: true,
      },
      input.log,
    );
    return;
  }

  // Nese nuk eshte lider, lejohet vetem Admin ose Mesues_Primar (club.manage)
  const manageDecision = await checkRbac(
    {
      user_id: input.user.id,
      school_role: input.user.schoolRole,
      action: 'club.manage',
      resource_type: input.resourceType,
      resource_id: input.resourceId,
      club_id: input.project.club_id,
      club_status: input.project.club_status,
    },
    input.log,
  );
  if (manageDecision.allowed) {
    return;
  }
  if (manageDecision.reason === 'CLUB_ARCHIVED') {
    throw new AppError(409, 'CLUB_ARCHIVED', 'This club is archived and read-only.');
  }
  if (manageDecision.reason === 'RBAC_UNAVAILABLE') {
    throw new AppError(503, 'RBAC_UNAVAILABLE', 'Authorization service is temporarily unavailable.');
  }

  if (input.teamRole === 'member') {
    throw new AppError(
      403,
      'ONLY_PROJECT_LEADER',
      'Vetëm lideri i projektit (team_role = leader), Mësuesi Primar ose Admin mund ta kryejë këtë veprim.',
    );
  }
  throw new AppError(403, 'FORBIDDEN', `Action denied (${manageDecision.reason}).`);
}

/**
 * Njofton Shefin e Departamentit te klubit (me fallback te Admin)
 * kur nje projekt Hard/Legendary vleresohet perfundimisht dhe kalon ne 'pending'.
 */
async function notifyDepartmentHeadsOfPendingProject(
  project: { id: string; club_id: string; department_id: string; title: string },
  evaluatorName: string,
  decision: 'approved' | 'evaluated',
  log: Parameters<typeof fetchDepartmentHeadOrAdminFallbackIds>[1],
): Promise<void> {
  const reviewers = await fetchDepartmentHeadOrAdminFallbackIds(project.department_id, log);
  if (reviewers.length === 0) {
    log.warn({ projectId: project.id, departmentId: project.department_id }, 'No active department head or Admin found for pending project dept approval.');
    return;
  }
  await dispatchNotification(
    {
      recipientUserIds: reviewers,
      category: 'evaluation',
      title: `Projekt në pritje miratimi departamental: ${project.title}`,
      body: `${evaluatorName} vlerësoi projektin "${project.title}" (${decision}) dhe pret miratimin tuaj departamental.`,
      payload: {
        club_id: project.club_id,
        project_id: project.id,
        dept_approval_status: 'pending',
        evaluation_decision: decision,
      },
    },
    log,
  );
}

function serializeDates<T extends Record<string, unknown>>(row: T): T {
  const out: Record<string, unknown> = { ...row };
  for (const field of ['due_at', 'submitted_at', 'dept_reviewed_at', 'created_at', 'updated_at']) {
    if (out[field] !== undefined && out[field] !== null) {
      out[field] = new Date(out[field] as string).toISOString();
    }
  }
  return out as T;
}

export async function projectRoutes(app: FastifyInstance): Promise<void> {
  const r = app.withTypeProvider<ZodTypeProvider>();
  r.addHook('preHandler', authenticateRequest);

  // Vitrina Edukative (Hard / Legendary): e dukshme per te gjithe nxenesit e autentikuar si frymezim
  r.get(
    '/api/v1/projects/showcase',
    {
      schema: {
        tags: ['Projects'],
        summary: 'Public educational showcase of approved Hard (or Legendary) school_public projects',
        querystring: z.object({
          tier: z.enum(['hard', 'legendary']).default('hard'),
          limit: z.coerce.number().int().min(1).max(100).default(24),
        }),
      },
    },
    async (req) => {
      const { rows } = await db.query(
        `SELECT p.*,
                c.name AS club_name,
                c.category AS club_category,
                c.status AS club_status,
                ay.code AS academic_year_code,
                (SELECT COUNT(*)::int FROM club.project_members pm
                 WHERE pm.project_id = p.id AND pm.team_role IN ('leader', 'member')) AS team_size,
                (SELECT COUNT(*)::int FROM club.project_members pm
                 WHERE pm.project_id = p.id AND pm.team_role = 'mentor') AS mentor_count
         FROM club.projects p
         JOIN club.clubs c ON c.id = p.club_id
         JOIN club.academic_years ay ON ay.id = p.academic_year_id
         WHERE p.visibility = 'school_public'
           AND p.project_tier = $1
           AND p.current_status IN ('approved', 'evaluated')
           AND p.dept_approval_status = 'approved'
           AND c.status IN ('active', 'archived')
         ORDER BY p.dept_reviewed_at DESC NULLS LAST, p.updated_at DESC
         LIMIT $2`,
        [req.query.tier, req.query.limit],
      );
      return { projects: rows.map((row) => serializeDates(row)) };
    },
  );

  // --- Projects ---
  // Lista qendrore e projekteve te vleresuara ne pritje miratimi departamental (Shef_Departamenti & Admin)
  r.get(
    '/api/v1/projects/pending-dept-approval',
    {
      schema: {
        tags: ['Projects'],
        summary: 'List evaluated/approved projects pending department head approval',
      },
    },
    async (req) => {
      await assertRbac(
        {
          user_id: req.user!.id,
          school_role: req.user!.schoolRole,
          action: 'project.dept_approve',
          resource_type: 'project',
        },
        req.log,
      );

      const params: unknown[] = [];
      let deptFilterSql = '';
      if (req.user!.schoolRole === 'Shef_Departamenti') {
        params.push(req.user!.id);
        deptFilterSql = `AND d.head_user_id = $1::uuid AND d.is_active = TRUE`;
      }

      const { rows } = await db.query<{
        id: string;
        club_id: string;
        club_name: string;
        club_status: string;
        department_id: string;
        department_name: string;
        created_by: string;
        latest_submission_id: string | null;
      } & Record<string, unknown>>(
        `SELECT p.*,
                c.name AS club_name,
                c.status AS club_status,
                c.department_id,
                d.name AS department_name,
                (SELECT COUNT(*)::int FROM club.project_members pm
                 WHERE pm.project_id = p.id AND pm.team_role IN ('leader', 'member')) AS team_size,
                (SELECT COUNT(*)::int FROM club.project_members pm
                 WHERE pm.project_id = p.id AND pm.team_role = 'mentor') AS mentor_count,
                (SELECT COUNT(*)::int FROM club.project_submissions ps
                 WHERE ps.project_id = p.id) AS submission_count
         FROM club.projects p
         JOIN club.clubs c ON c.id = p.club_id
         JOIN club.departments d ON d.id = c.department_id
         WHERE p.dept_approval_status = 'pending'
           ${deptFilterSql}
         ORDER BY p.updated_at DESC`,
        params,
      );

      return { projects: rows.map((row) => serializeDates(row)) };
    },
  );

  r.get(
    '/api/v1/clubs/:clubId/projects',
    {
      schema: {
        tags: ['Projects'],
        summary: 'List club projects visible to current user',
        params: z.object({ clubId: z.string().uuid() }),
        querystring: z.object({
          status: SubmissionStatusSchema.optional(),
          dept_approval_status: z
            .enum(['not_required', 'pending', 'approved', 'rejected'])
            .optional(),
        }),
      },
    },
    async (req) => {
      const clubRes = await db.query<{
        id: string;
        status: 'draft' | 'pending_approval' | 'active' | 'rejected' | 'archived';
        created_by: string;
      }>(
        `SELECT id, status, created_by FROM club.clubs WHERE id = $1`,
        [req.params.clubId],
      );
      if (clubRes.rows.length === 0) {
        throw new AppError(404, 'CLUB_NOT_FOUND', 'Club not found.');
      }
      const club = clubRes.rows[0];

      // Blloko cdo lexim projektesh (edhe school_public) kur klubi nuk eshte active/archived
      if (!(await canViewUnpublishedClub(club, req.user!))) {
        throw new AppError(403, 'FORBIDDEN', 'Projects for this unpublished club are not accessible.');
      }

      const readAll = await checkRbac(
        {
          user_id: req.user!.id,
          school_role: req.user!.schoolRole,
          action: 'project.read_all',
          resource_type: 'project',
          club_id: club.id,
          club_status: club.status,
        },
        req.log,
      );

      const params: unknown[] = [club.id];
      const filters: string[] = [`p.club_id = $1`];

      if (req.query.status) {
        params.push(req.query.status);
        filters.push(`p.current_status = $${params.length}`);
      }
      if (req.query.dept_approval_status) {
        params.push(req.query.dept_approval_status);
        filters.push(`p.dept_approval_status = $${params.length}`);
      }

      if (!readAll.allowed) {
        params.push(req.user!.id);
        filters.push(
          `(p.visibility = 'school_public' OR EXISTS (
              SELECT 1 FROM club.project_members pm
              WHERE pm.project_id = p.id AND pm.user_id = $${params.length}::uuid
            ))`,
        );
      }

      // team_size numeron vetem nxenesit (leader/member), ndersa mentor_count numeron mentoret
      const { rows } = await db.query(
        `SELECT p.*,
                (SELECT COUNT(*)::int FROM club.project_members pm
                 WHERE pm.project_id = p.id AND pm.team_role IN ('leader', 'member')) AS team_size,
                (SELECT COUNT(*)::int FROM club.project_members pm
                 WHERE pm.project_id = p.id AND pm.team_role = 'mentor') AS mentor_count,
                (SELECT COUNT(*)::int FROM club.project_submissions ps WHERE ps.project_id = p.id) AS submission_count
         FROM club.projects p
         WHERE ${filters.join(' AND ')}
         ORDER BY p.updated_at DESC`,
        params,
      );

      return { projects: rows.map((row) => serializeDates(row)) };
    },
  );

  // Lista e projekteve Hard te aprovuara/vleresuara ne te gjithe club_lineage_id (edhe nga vitet e kaluara)
  // qe sherben per vazhdimin e projektit Hard -> Legendary
  r.get(
    '/api/v1/clubs/:clubId/continuation-candidates',
    {
      schema: {
        tags: ['Projects'],
        summary: 'List approved/evaluated Hard projects across club lineage (all years) for continuation',
        params: z.object({ clubId: z.string().uuid() }),
      },
    },
    async (req) => {
      const clubRes = await db.query<{
        id: string;
        club_lineage_id: string;
        status: 'draft' | 'pending_approval' | 'active' | 'rejected' | 'archived';
        created_by: string;
      }>(
        `SELECT id, club_lineage_id, status, created_by FROM club.clubs WHERE id = $1`,
        [req.params.clubId],
      );
      if (clubRes.rows.length === 0) {
        throw new AppError(404, 'CLUB_NOT_FOUND', 'Club not found.');
      }
      const club = clubRes.rows[0];
      if (!(await canViewUnpublishedClub(club, req.user!))) {
        throw new AppError(403, 'FORBIDDEN', 'Club projects are not accessible.');
      }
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

      const { rows } = await db.query(
        `SELECT p.id, p.title, p.project_tier, p.current_status, p.dept_approval_status,
                p.club_id, c.name AS club_name, ay.code AS academic_year_code
         FROM club.projects p
         JOIN club.clubs c ON c.id = p.club_id
         JOIN club.academic_years ay ON ay.id = p.academic_year_id
         WHERE c.club_lineage_id = $1
           AND p.project_tier = 'hard'
           AND p.current_status IN ('approved', 'evaluated')
         ORDER BY ay.starts_on DESC, p.updated_at DESC`,
        [club.club_lineage_id],
      );
      return { projects: rows };
    },
  );

  r.post(
    '/api/v1/clubs/:clubId/projects',
    {
      schema: {
        tags: ['Projects'],
        summary: 'Create an individual or group project (enforces student gamification level >= project_tier)',
        params: z.object({ clubId: z.string().uuid() }),
        body: z.object({
          title: z.string().min(2).max(255),
          description: z.string().default(''),
          project_type: z.enum(['individual', 'group']),
          project_tier: ProjectTierSchema.default('medium'),
          professional_field: ProfessionalFieldSchema.default('tjeter'),
          origin_type: ProjectOriginTypeSchema.default('standard'),
          continued_from_project_id: z.string().uuid().nullable().optional(),
          catalog_reference_text: z.string().max(500).default(''),
          min_team_size: z.number().int().min(1).max(6).optional(),
          max_team_size: z.number().int().min(1).max(6).optional(),
          visibility: z.enum(['club_only', 'school_public']).default('club_only'),
          due_at: z.string().datetime().nullable().optional(),
        }),
      },
    },
    async (req, reply) => {
      const settings = await fetchDynamicSettings(req.user!.rawToken, req.log);
      const clubRes = await db.query<{
        id: string;
        academic_year_id: string;
        club_lineage_id: string;
        department_id: string;
        status: 'draft' | 'pending_approval' | 'active' | 'rejected' | 'archived';
      }>(
        `SELECT id, academic_year_id, club_lineage_id, department_id, status FROM club.clubs WHERE id = $1`,
        [req.params.clubId],
      );
      if (clubRes.rows.length === 0) {
        throw new AppError(404, 'CLUB_NOT_FOUND', 'Club not found.');
      }
      const club = clubRes.rows[0];

      // Vendim (#37A): krijimi i projekteve lejohet vetem kur klubi eshte aktiv
      if (club.status === 'archived') {
        throw new AppError(409, 'CLUB_ARCHIVED', 'This club is archived and read-only.');
      }
      if (club.status !== 'active') {
        throw new AppError(
          409,
          'CLUB_NOT_ACTIVE',
          'Projektet mund të krijohen vetëm në klubet me status active.',
        );
      }

      await assertRbac(
        {
          user_id: req.user!.id,
          school_role: req.user!.schoolRole,
          action: 'project.create',
          resource_type: 'project',
          club_id: club.id,
          club_status: club.status,
        },
        req.log,
      );

      // Level Guard: nxenesi duhet te kete arritur te pakten nivelin e projektit (medium / hard / legendary)
      if (req.user!.schoolRole === 'Nxenes') {
        const myLevel = await getStudentClubLevel(db, req.user!.id, club.club_lineage_id);
        if (!hasRequiredLevel(myLevel.current_level, req.body.project_tier)) {
          throw new AppError(
            403,
            'LEVEL_REQUIRED',
            `Për të krijuar një projekt të nivelit "${req.body.project_tier}", duhet të keni arritur të paktën atë nivel në këtë klub (niveli aktual: "${myLevel.current_level}").`,
          );
        }
      }

      // Lexo kufijte efektive te departamentit (fallback te core.system_settings)
      const dept = await getDepartmentById(club.department_id, db);
      const effectiveLimits = resolveEffectiveDepartmentLimits(dept, settings);

      // Kufijte e ekipit: individual (1), medium/hard grup (default nga departamenti, brenda 1..6), legendary grup (1-6)
      let minTeam = 1;
      let maxTeam = 1;
      if (req.body.project_type === 'group') {
        if (req.body.project_tier === 'legendary') {
          minTeam = req.body.min_team_size ?? 1;
          maxTeam = req.body.max_team_size ?? 6;
          if (minTeam < 1 || maxTeam > 6 || minTeam > maxTeam) {
            throw new AppError(
              422,
              'INVALID_TEAM_SIZE',
              'Projektet Legendary në grup duhet të kenë ekip prej 1 deri në 6 nxënës (min <= max).',
            );
          }
        } else {
          minTeam = req.body.min_team_size ?? effectiveLimits.default_team_min;
          maxTeam = req.body.max_team_size ?? Math.max(minTeam, effectiveLimits.default_team_max);
          if (minTeam < 1 || maxTeam > 6 || minTeam > maxTeam) {
            throw new AppError(
              422,
              'INVALID_TEAM_SIZE',
              'Projektet në grup medium/hard duhet të kenë ekip prej 1 deri në 6 nxënës (min <= max).',
            );
          }
        }
      }

      // Rregullat strikte te origin_type (#37A):
      //  - continuation: kerkon continued_from_project_id qe te jete projekt Hard i aprovuar/vleresuar
      //    brenda te njejtit club_lineage_id (duke perfshire edhe vitet e kaluara).
      //  - public_catalog: kerkon catalog_reference_text jo-bosh.
      if (req.body.origin_type === 'continuation') {
        if (!req.body.continued_from_project_id) {
          throw new AppError(
            422,
            'CONTINUATION_PROJECT_REQUIRED',
            'Për projektet me origjinë "continuation" duhet të zgjidhni projektin burimor Hard (continued_from_project_id).',
          );
        }
      }
      if (req.body.origin_type === 'public_catalog' && !req.body.catalog_reference_text.trim()) {
        throw new AppError(
          422,
          'CATALOG_REFERENCE_REQUIRED',
          'Për projektet me origjinë "public_catalog" duhet të plotësoni referencën nga katalogu publik (catalog_reference_text).',
        );
      }

      // Verifiko lidhjen continued_from_project_id (edhe nese dergohet me origin_type tjeter)
      if (req.body.continued_from_project_id) {
        const prevProjRes = await db.query<{
          club_lineage_id: string;
          project_tier: string;
          current_status: string;
        }>(
          `SELECT c.club_lineage_id, p.project_tier, p.current_status
           FROM club.projects p
           JOIN club.clubs c ON c.id = p.club_id
           WHERE p.id = $1`,
          [req.body.continued_from_project_id],
        );
        if (
          prevProjRes.rows.length === 0 ||
          prevProjRes.rows[0].club_lineage_id !== club.club_lineage_id
        ) {
          throw new AppError(
            422,
            'INVALID_CONTINUATION_PROJECT',
            'Projekti burimor për vazhdim duhet t’i përkasë të njëjtit klub (club_lineage_id).',
          );
        }
        if (
          prevProjRes.rows[0].project_tier !== 'hard' ||
          !['approved', 'evaluated'].includes(prevProjRes.rows[0].current_status)
        ) {
          throw new AppError(
            422,
            'INVALID_CONTINUATION_PROJECT',
            'Projekti burimor për vazhdim duhet të jetë projekt i nivelit Hard i aprovuar ose i vlerësuar.',
          );
        }
      }

      const client = await db.connect();
      try {
        await client.query('BEGIN');

        // Kontrollo staf/nxenes perpara INSERT per te zbatuar kuoten max_projects_per_student te departamentit
        const creatorClubMember = await client.query<{ member_role: string }>(
          `SELECT member_role FROM club.club_members
           WHERE club_id = $1 AND user_id = $2 AND status = 'active'
           LIMIT 1`,
          [club.id, req.user!.id],
        );
        const creatorIsStaff =
          CLUB_TEACHER_ELIGIBLE_ROLES.has(req.user!.schoolRole) ||
          creatorClubMember.rows[0]?.member_role === 'primary_teacher' ||
          creatorClubMember.rows[0]?.member_role === 'mentor';
        const initialTeamRole = creatorIsStaff ? 'mentor' : 'leader';

        if (!creatorIsStaff) {
          await enforceStudentProjectQuota(client, {
            userId: req.user!.id,
            academicYearId: club.academic_year_id,
            departmentId: club.department_id,
            maxProjectsPerStudent: effectiveLimits.max_projects_per_student,
            actorIsSelf: true,
          });
        }

        const { rows } = await client.query<{ id: string } & Record<string, unknown>>(
          `INSERT INTO club.projects
             (club_id, academic_year_id, title, description, project_type,
              project_tier, professional_field, origin_type, continued_from_project_id, catalog_reference_text,
              min_team_size, max_team_size, visibility, current_status, due_at, created_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'draft', $14, $15)
           RETURNING *`,
          [
            club.id,
            club.academic_year_id,
            req.body.title.trim(),
            req.body.description,
            req.body.project_type,
            req.body.project_tier,
            req.body.professional_field,
            req.body.origin_type,
            req.body.continued_from_project_id ?? null,
            req.body.catalog_reference_text.trim(),
            minTeam,
            maxTeam,
            req.body.visibility,
            req.body.due_at ?? null,
            req.user!.id,
          ],
        );
        const project = rows[0];

        // Inicializo portat G1–G6 per projektet Hard dhe Legendary sipas Manualit Zyrtar
        if (req.body.project_tier === 'hard' || req.body.project_tier === 'legendary') {
          await ensureProjectGates(client, project.id);
        }

        // Vendim (#37A): stafi shtohet si 'mentor', nxenesi si 'leader'.
        await client.query(
          `INSERT INTO club.project_members (project_id, user_id, team_role)
           VALUES ($1, $2, $3)`,
          [project.id, req.user!.id, initialTeamRole],
        );

        await client.query('COMMIT');
        await emitAuditLog(
          {
            actorId: req.user!.id,
            action: 'project.created',
            resourceType: 'project',
            resourceId: project.id,
            metadata: {
              club_id: club.id,
              project_type: req.body.project_type,
              project_tier: req.body.project_tier,
              origin_type: req.body.origin_type,
            },
          },
          req.log,
        );
        return reply.code(201).send({ project: serializeDates(project) });
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    },
  );

  r.get(
    '/api/v1/projects/:projectId',
    {
      schema: {
        tags: ['Projects'],
        summary: 'Get project details, team members, links, and submission count',
        params: z.object({ projectId: z.string().uuid() }),
      },
    },
    async (req) => {
      const project = await loadProjectWithClub(req.params.projectId);
      // Blloko projektin e nje klubi te papublikuar per jo-anetaret
      if (
        !(await canViewUnpublishedClub(
          { id: project.club_id, status: project.club_status, created_by: project.club_created_by },
          req.user!,
        ))
      ) {
        throw new AppError(403, 'FORBIDDEN', 'Projects for this unpublished club are not accessible.');
      }
      const isMember = await isProjectTeamMember(project.id, req.user!.id);

      await assertRbac(
        {
          user_id: req.user!.id,
          school_role: req.user!.schoolRole,
          action: 'project.read',
          resource_type: 'project',
          resource_id: project.id,
          club_id: project.club_id,
          club_status: project.club_status,
          visibility: project.visibility,
          is_team_member: isMember,
        },
        req.log,
      );

      const [membersRes, linksRes, submissionsRes] = await Promise.all([
        db.query<{
          id: string;
          project_id: string;
          user_id: string;
          team_role: 'leader' | 'member' | 'mentor';
          joined_at: string;
        }>(
          `SELECT id, project_id, user_id, team_role, joined_at
           FROM club.project_members
           WHERE project_id = $1
           ORDER BY CASE team_role
             WHEN 'leader' THEN 1
             WHEN 'member' THEN 2
             WHEN 'mentor' THEN 3
             ELSE 4
           END, joined_at ASC`,
          [project.id],
        ),
        db.query(
          `SELECT id, project_id, submission_id, link_type, url, label, created_at
           FROM club.project_links
           WHERE project_id = $1
           ORDER BY created_at DESC`,
          [project.id],
        ),
        db.query<{ count: string }>(
          `SELECT COUNT(*)::text AS count FROM club.project_submissions WHERE project_id = $1`,
          [project.id],
        ),
      ]);

      const profiles = await fetchUsersBatch(
        membersRes.rows.map((m) => m.user_id),
        req.log,
      );

      return {
        project: serializeDates(project),
        team_members: membersRes.rows.map((m) => ({
          ...m,
          joined_at: new Date(m.joined_at).toISOString(),
          user: profiles.get(m.user_id) ?? null,
        })),
        links: linksRes.rows.map((l) => serializeDates(l)),
        submission_count: Number(submissionsRes.rows[0].count),
      };
    },
  );

  r.patch(
    '/api/v1/projects/:projectId',
    {
      schema: {
        tags: ['Projects'],
        summary: 'Update project metadata (team member, club teacher, or Admin)',
        params: z.object({ projectId: z.string().uuid() }),
        body: z.object({
          title: z.string().min(2).max(255).optional(),
          description: z.string().optional(),
          professional_field: ProfessionalFieldSchema.optional(),
          visibility: z.enum(['club_only', 'school_public']).optional(),
          due_at: z.string().datetime().nullable().optional(),
        }),
      },
    },
    async (req) => {
      const project = await loadProjectWithClub(req.params.projectId);
      const actorTeamRole = await getProjectTeamRole(project.id, req.user!.id);

      // Vendim (#37A): editimi i projektit (titull, pershkrim, drejtimi profesional, visibility, due_at)
      // kufizohet vetem te Leader_Projekti (team_role='leader'), Mesues_Primar dhe Admin
      await assertProjectLeaderOrManager({
        project,
        user: req.user!,
        teamRole: actorTeamRole,
        action: 'project.update',
        resourceType: 'project',
        resourceId: project.id,
        log: req.log,
      });

      const { rows } = await db.query(
        `UPDATE club.projects
         SET title = COALESCE($2, title),
             description = COALESCE($3, description),
             professional_field = COALESCE($4, professional_field),
             visibility = COALESCE($5, visibility),
             due_at = CASE WHEN $6::boolean THEN $7::timestamptz ELSE due_at END
         WHERE id = $1
         RETURNING *`,
        [
          project.id,
          req.body.title?.trim() ?? null,
          req.body.description ?? null,
          req.body.professional_field ?? null,
          req.body.visibility ?? null,
          req.body.due_at !== undefined,
          req.body.due_at ?? null,
        ],
      );

      return { project: serializeDates(rows[0]) };
    },
  );

  // --- Fshirje fizike e projektit (vetem pa dorezime te dorezuara/vleresuara) ---
  r.delete(
    '/api/v1/projects/:projectId',
    {
      schema: {
        tags: ['Projects'],
        summary: 'Delete a project without submitted/evaluated work (Leader, Primary Teacher, or Admin)',
        params: z.object({ projectId: z.string().uuid() }),
      },
    },
    async (req) => {
      const client = await db.connect();
      let projectMeta: { id: string; club_id: string; title: string } | null = null;
      let draftFilesToCleanup: Array<{ storage_bucket: string; storage_object_key: string }> = [];

      try {
        await client.query('BEGIN');
        const project = await loadProjectWithClub(req.params.projectId, client, true);
        projectMeta = { id: project.id, club_id: project.club_id, title: project.title };

        // Archived Guard bllokon cdo fshirje edhe per Admin
        if (project.club_status === 'archived') {
          throw new AppError(409, 'CLUB_ARCHIVED', 'This club is archived and read-only.');
        }

        // Lejohet: Admin, Mesues_Primar (club.manage), ose Leader_Projekti (team_role = 'leader')
        const leaderRes = await client.query(
          `SELECT 1 FROM club.project_members
           WHERE project_id = $1 AND user_id = $2 AND team_role = 'leader'
           LIMIT 1`,
          [project.id, req.user!.id],
        );
        const isLeader = leaderRes.rows.length > 0;
        if (!isLeader && req.user!.schoolRole !== 'Admin') {
          await assertRbac(
            {
              user_id: req.user!.id,
              school_role: req.user!.schoolRole,
              action: 'club.manage',
              resource_type: 'project',
              resource_id: project.id,
              club_id: project.club_id,
              club_status: project.club_status,
            },
            req.log,
          );
        }

        // Blloko fshirjen nese ka dorezime te dorezuara ose te vleresuara
        const lockedSubRes = await client.query<{ count: string }>(
          `SELECT COUNT(*)::text AS count
           FROM club.project_submissions
           WHERE project_id = $1
             AND status IN ('submitted', 'approved', 'evaluated', 'needs_revision')`,
          [project.id],
        );
        if (Number(lockedSubRes.rows[0].count) > 0) {
          throw new AppError(
            409,
            'PROJECT_HAS_ACTIVITY',
            'Cannot delete a project that already has submitted or evaluated versions.',
          );
        }

        // Blloko fshirjen kur projekti ka Flete-Porosi ose rezervime pajisjesh te lidhura
        // (per te shmangur qe ON DELETE SET NULL t'i lere jetime ne nivel klubi)
        const linkedOpsRes = await client.query<{
          po_count: string;
          res_count: string;
        }>(
          `SELECT
             (SELECT COUNT(*) FROM club.purchase_orders WHERE project_id = $1)::text AS po_count,
             (SELECT COUNT(*) FROM club.equipment_reservations WHERE project_id = $1)::text AS res_count`,
          [project.id],
        );
        if (
          Number(linkedOpsRes.rows[0].po_count) > 0 ||
          Number(linkedOpsRes.rows[0].res_count) > 0
        ) {
          throw new AppError(
            409,
            'PROJECT_HAS_ACTIVITY',
            'Projekti nuk mund të fshihet sepse ka Fletë-Porosi ose rezervime pajisjesh të lidhura.',
          );
        }

        // Blloko fshirjen nese ka porta Gate te miratuara ose Komision Vleresues te caktuar
        const manualActRes = await client.query<{
          approved_gates: string;
          comm_members: string;
        }>(
          `SELECT
             (SELECT COUNT(*) FROM club.project_gates WHERE project_id = $1 AND status = 'approved')::text AS approved_gates,
             (SELECT COUNT(*) FROM club.project_commission_members WHERE project_id = $1)::text AS comm_members`,
          [project.id],
        );
        if (
          Number(manualActRes.rows[0].approved_gates) > 0 ||
          Number(manualActRes.rows[0].comm_members) > 0
        ) {
          throw new AppError(
            409,
            'PROJECT_HAS_ACTIVITY',
            'Projekti nuk mund të fshihet sepse ka porta Gate të miratuara ose Komision Vlerësues të caktuar.',
          );
        }

        // Mblidh skedaret e dorezimeve draft per t'i pastruar ne MinIO pas COMMIT
        // vetem nese asnje skedar tjeter 'available' jashte ketij projekti nuk ndan te njejtin object key
        const filesRes = await client.query<{
          storage_bucket: string;
          storage_object_key: string;
        }>(
          `SELECT DISTINCT f.storage_bucket, f.storage_object_key
           FROM club.stored_files f
           JOIN club.project_submissions s ON s.id = f.owner_id
           WHERE f.owner_type = 'submission'
             AND s.project_id = $1
             AND NOT EXISTS (
               SELECT 1 FROM club.stored_files other
               LEFT JOIN club.project_submissions s_other
                 ON other.owner_type = 'submission' AND s_other.id = other.owner_id
               WHERE other.storage_bucket = f.storage_bucket
                 AND other.storage_object_key = f.storage_object_key
                 AND other.upload_status = 'available'
                 AND COALESCE(s_other.project_id, '00000000-0000-0000-0000-000000000000'::uuid) <> $1
             )`,
          [project.id],
        );
        draftFilesToCleanup = filesRes.rows;

        // Fshi rreshtat e skedareve te lidhur me draft-et (nuk kane FK direkte te project_id)
        await client.query(
          `DELETE FROM club.stored_files
           WHERE owner_type = 'submission'
             AND owner_id IN (SELECT id FROM club.project_submissions WHERE project_id = $1)`,
          [project.id],
        );

        await client.query(`DELETE FROM club.projects WHERE id = $1`, [project.id]);
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }

      for (const f of draftFilesToCleanup) {
        await deleteStoredObjectQuietly(f.storage_bucket, f.storage_object_key);
      }

      await emitAuditLog(
        {
          actorId: req.user!.id,
          action: 'project.deleted',
          resourceType: 'project',
          resourceId: projectMeta!.id,
          metadata: {
            club_id: projectMeta!.club_id,
            title: projectMeta!.title,
            cleaned_files: draftFilesToCleanup.length,
          },
        },
        req.log,
      );
      return { ok: true };
    },
  );

  // --- Team Members (vetem Leader_Projekti, Mesues_Primar ose Admin) ---
  r.post(
    '/api/v1/projects/:projectId/members',
    {
      schema: {
        tags: ['Projects'],
        summary: 'Add an active club student to the project team (Leader, Primary Teacher, or Admin)',
        params: z.object({ projectId: z.string().uuid() }),
        body: z.object({
          user_id: z.string().uuid(),
          team_role: z.enum(['leader', 'member']).default('member'),
        }),
      },
    },
    async (req, reply) => {
      // Verifiko te gjitha rolet e stafit ne authC jashte transaksionit (mos mbaj lock FOR UPDATE gjate HTTP)
      const targetProfile = await fetchUserByIdStrict(req.body.user_id, req.log);
      if (targetProfile && CLUB_TEACHER_ELIGIBLE_ROLES.has(targetProfile.school_role)) {
        throw new AppError(
          422,
          'INVALID_TEAM_MEMBER',
          'Staff accounts (Mesues, Shef Departamenti, Zyra Mesimore, Drejtoria, Admin) cannot be added to a student project team. Use /mentors instead.',
        );
      }

      const client = await db.connect();
      try {
        await client.query('BEGIN');
        const project = await loadProjectWithClub(req.params.projectId, client, true);
        const actorTeamRole = await getProjectTeamRole(project.id, req.user!.id, client);

        await assertProjectLeaderOrManager({
          project,
          user: req.user!,
          teamRole: actorTeamRole,
          action: 'project.manage_team',
          resourceType: 'project',
          resourceId: project.id,
          log: req.log,
        });

        if (project.project_type !== 'group') {
          throw new AppError(400, 'INDIVIDUAL_PROJECT', 'Cannot add extra members to an individual project.');
        }

        // Kontrollo qe perdoruesi eshte anetar aktiv i te njejtit klub dhe nuk eshte mesues (primary_teacher/mentor)
        const clubMemberRes = await client.query<{
          member_role: 'primary_teacher' | 'mentor' | 'coordinator' | 'student';
        }>(
          `SELECT member_role FROM club.club_members
           WHERE club_id = $1 AND user_id = $2 AND status = 'active'`,
          [project.club_id, req.body.user_id],
        );
        if (clubMemberRes.rows.length === 0) {
          throw new AppError(
            400,
            'NOT_CLUB_MEMBER',
            'Team member must be an active member of the same club.',
          );
        }
        if (
          clubMemberRes.rows[0].member_role === 'primary_teacher' ||
          clubMemberRes.rows[0].member_role === 'mentor'
        ) {
          throw new AppError(
            422,
            'INVALID_TEAM_MEMBER',
            'Teachers (primary or mentor) cannot be added as members of a student project team. Use /mentors instead.',
          );
        }

        // Kontrollo qe anetari i ri i ekipit ka nivel >= project_tier ne kete klub (club_lineage_id)
        const targetLevel = await getStudentClubLevel(
          client,
          req.body.user_id,
          project.club_lineage_id,
        );
        if (!hasRequiredLevel(targetLevel.current_level, project.project_tier)) {
          throw new AppError(
            403,
            'TEAM_MEMBER_LEVEL_REQUIRED',
            `Çdo anëtar i ekipit duhet të ketë të paktën nivelin "${project.project_tier}" në këtë klub (niveli aktual i nxënësit: "${targetLevel.current_level}").`,
          );
        }

        // Zbato kuoten max_projects_per_student te departamentit per nxenesin e shtuar (jo mentor)
        const globalSettings = await fetchDynamicSettings(req.user!.rawToken, req.log);
        const dept = await getDepartmentById(project.club_department_id, client);
        const effectiveLimits = resolveEffectiveDepartmentLimits(dept, globalSettings);
        await enforceStudentProjectQuota(client, {
          userId: req.body.user_id,
          academicYearId: project.academic_year_id,
          departmentId: project.club_department_id,
          maxProjectsPerStudent: effectiveLimits.max_projects_per_student,
          excludeProjectId: project.id,
          actorIsSelf: req.body.user_id === req.user!.id,
        });

        // Mentoret nuk numerohen te kufiri max_team_size i nxenesve
        const teamCountRes = await client.query<{ count: string }>(
          `SELECT COUNT(*)::text AS count
           FROM club.project_members
           WHERE project_id = $1 AND team_role IN ('leader', 'member')`,
          [project.id],
        );
        if (Number(teamCountRes.rows[0].count) >= project.max_team_size) {
          throw new AppError(
            409,
            'TEAM_FULL',
            `Project team cannot exceed ${project.max_team_size} members.`,
          );
        }

        const { rows } = await client.query(
          `INSERT INTO club.project_members (project_id, user_id, team_role)
           VALUES ($1, $2, $3)
           RETURNING *`,
          [project.id, req.body.user_id, req.body.team_role],
        );

        await client.query('COMMIT');
        await dispatchNotification(
          {
            recipientUserIds: [req.body.user_id],
            category: 'submission',
            title: `U shtuat në projekt: ${project.title}`,
            body: `Tani jeni pjesë e ekipit të projektit "${project.title}" në klubin "${project.club_name}".`,
            payload: { club_id: project.club_id, project_id: project.id },
          },
          req.log,
        );
        return reply.code(201).send({ member: serializeDates(rows[0]) });
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    },
  );

  r.delete(
    '/api/v1/projects/:projectId/members/:userId',
    {
      schema: {
        tags: ['Projects'],
        summary: 'Remove a student from the project team (Leader, Primary Teacher, or Admin)',
        params: z.object({ projectId: z.string().uuid(), userId: z.string().uuid() }),
      },
    },
    async (req) => {
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        const project = await loadProjectWithClub(req.params.projectId, client, true);
        const actorTeamRole = await getProjectTeamRole(project.id, req.user!.id, client);

        const teamRes = await client.query<{
          user_id: string;
          team_role: 'leader' | 'member' | 'mentor';
        }>(
          `SELECT user_id, team_role FROM club.project_members
           WHERE project_id = $1
           FOR UPDATE`,
          [project.id],
        );
        const target = teamRes.rows.find((m) => m.user_id === req.params.userId);
        if (!target) {
          throw new AppError(404, 'TEAM_MEMBER_NOT_FOUND', 'Team member not found.');
        }

        if (target.team_role === 'mentor') {
          // Heqja e mentorit behet vetem nga Mesues_Primar (club.manage) ose Admin
          await assertRbac(
            {
              user_id: req.user!.id,
              school_role: req.user!.schoolRole,
              action: 'club.manage',
              resource_type: 'project',
              resource_id: project.id,
              club_id: project.club_id,
              club_status: project.club_status,
            },
            req.log,
          );
        } else {
          await assertProjectLeaderOrManager({
            project,
            user: req.user!,
            teamRole: actorTeamRole,
            action: 'project.manage_team',
            resourceType: 'project',
            resourceId: project.id,
            log: req.log,
          });

          // Mos lejo heqjen e liderit te vetem nese mbeten anetare te tjere nxenes ne ekip
          const studentMembers = teamRes.rows.filter((m) => m.team_role !== 'mentor');
          const leaderCount = studentMembers.filter((m) => m.team_role === 'leader').length;
          if (target.team_role === 'leader' && leaderCount <= 1 && studentMembers.length > 1) {
            throw new AppError(
              409,
              'LAST_LEADER',
              'Promovoni një anëtar tjetër si Lider përpara se të hiqni liderin e vetem të ekipit.',
            );
          }
        }

        await client.query(
          `DELETE FROM club.project_members WHERE project_id = $1 AND user_id = $2`,
          [project.id, req.params.userId],
        );

        await client.query('COMMIT');
        return { ok: true };
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    },
  );

  // --- Ndryshim i rolit ne ekip (leader <-> member), vetem Leader_Projekti / Mesues_Primar / Admin ---
  r.patch(
    '/api/v1/projects/:projectId/members/:userId',
    {
      schema: {
        tags: ['Projects'],
        summary: 'Update team member role (leader/member); preserves at least one leader',
        params: z.object({ projectId: z.string().uuid(), userId: z.string().uuid() }),
        body: z.object({ team_role: z.enum(['leader', 'member']) }),
      },
    },
    async (req) => {
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        const project = await loadProjectWithClub(req.params.projectId, client, true);
        const actorTeamRole = await getProjectTeamRole(project.id, req.user!.id, client);

        await assertProjectLeaderOrManager({
          project,
          user: req.user!,
          teamRole: actorTeamRole,
          action: 'project.manage_team',
          resourceType: 'project',
          resourceId: project.id,
          log: req.log,
        });

        const teamRes = await client.query<{
          user_id: string;
          team_role: 'leader' | 'member' | 'mentor';
        }>(
          `SELECT user_id, team_role FROM club.project_members
           WHERE project_id = $1
           FOR UPDATE`,
          [project.id],
        );
        const target = teamRes.rows.find((m) => m.user_id === req.params.userId);
        if (!target) {
          throw new AppError(404, 'TEAM_MEMBER_NOT_FOUND', 'Team member not found.');
        }
        if (target.team_role === 'mentor') {
          throw new AppError(
            422,
            'INVALID_TEAM_ROLE_CHANGE',
            'Mentori i projektit nuk mund të kthehet në lider ose anëtar nxënës. Përdorni /mentors.',
          );
        }

        // Siguro qe ekipi ka gjithmone te pakten nje lider aktiv
        if (target.team_role === 'leader' && req.body.team_role === 'member') {
          const leaderCount = teamRes.rows.filter((m) => m.team_role === 'leader').length;
          if (leaderCount <= 1) {
            throw new AppError(
              409,
              'LAST_LEADER',
              'A project team must keep at least one leader. Promote another member first.',
            );
          }
        }

        const { rows } = await client.query(
          `UPDATE club.project_members
           SET team_role = $3
           WHERE project_id = $1 AND user_id = $2
           RETURNING *`,
          [project.id, req.params.userId, req.body.team_role],
        );

        await client.query('COMMIT');
        return { member: serializeDates(rows[0]) };
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    },
  );

  // --- Caktimi dhe heqja e mentoreve (Mesues_Mentor / primary_teacher) ne nivel projekti specifik ---
  r.post(
    '/api/v1/projects/:projectId/mentors',
    {
      schema: {
        tags: ['Projects'],
        summary: 'Assign a club mentor to a specific project (Primary Teacher or Admin)',
        params: z.object({ projectId: z.string().uuid() }),
        body: z.object({ user_id: z.string().uuid() }),
      },
    },
    async (req, reply) => {
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        const project = await loadProjectWithClub(req.params.projectId, client, true);

        await assertRbac(
          {
            user_id: req.user!.id,
            school_role: req.user!.schoolRole,
            action: 'club.manage',
            resource_type: 'project',
            resource_id: project.id,
            club_id: project.club_id,
            club_status: project.club_status,
          },
          req.log,
        );

        // Mentori i projektit duhet te jete mesues aktiv (mentor ose primary_teacher) i te njejtit klub
        const clubMemberRes = await client.query<{ member_role: string }>(
          `SELECT member_role FROM club.club_members
           WHERE club_id = $1 AND user_id = $2 AND status = 'active'`,
          [project.club_id, req.body.user_id],
        );
        if (clubMemberRes.rows.length === 0) {
          throw new AppError(
            400,
            'NOT_CLUB_MEMBER',
            'Mentori duhet të jetë anëtar aktiv i të njëjtit klub.',
          );
        }
        if (
          clubMemberRes.rows[0].member_role !== 'mentor' &&
          clubMemberRes.rows[0].member_role !== 'primary_teacher'
        ) {
          throw new AppError(
            422,
            'INVALID_MENTOR_MEMBER',
            'Vetëm Mësues Mentor ose Mësues Primar i klubit mund të caktohet si mentor projekti.',
          );
        }

        const { rows } = await client.query(
          `INSERT INTO club.project_members (project_id, user_id, team_role)
           VALUES ($1, $2, 'mentor')
           RETURNING *`,
          [project.id, req.body.user_id],
        );

        await client.query('COMMIT');

        await dispatchNotification(
          {
            recipientUserIds: [req.body.user_id],
            category: 'submission',
            title: `U caktuat mentor në projekt: ${project.title}`,
            body: `Tani jeni mentor i caktuar për projektin "${project.title}" në klubin "${project.club_name}".`,
            payload: { club_id: project.club_id, project_id: project.id, team_role: 'mentor' },
          },
          req.log,
        );
        await emitAuditLog(
          {
            actorId: req.user!.id,
            action: 'project.mentor_assigned',
            resourceType: 'project',
            resourceId: project.id,
            metadata: { club_id: project.club_id, mentor_user_id: req.body.user_id },
          },
          req.log,
        );

        return reply.code(201).send({ mentor: serializeDates(rows[0]) });
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    },
  );

  r.delete(
    '/api/v1/projects/:projectId/mentors/:userId',
    {
      schema: {
        tags: ['Projects'],
        summary: 'Remove a mentor from a specific project (Primary Teacher or Admin)',
        params: z.object({ projectId: z.string().uuid(), userId: z.string().uuid() }),
      },
    },
    async (req) => {
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        const project = await loadProjectWithClub(req.params.projectId, client, true);

        await assertRbac(
          {
            user_id: req.user!.id,
            school_role: req.user!.schoolRole,
            action: 'club.manage',
            resource_type: 'project',
            resource_id: project.id,
            club_id: project.club_id,
            club_status: project.club_status,
          },
          req.log,
        );

        const { rowCount } = await client.query(
          `DELETE FROM club.project_members
           WHERE project_id = $1 AND user_id = $2 AND team_role = 'mentor'`,
          [project.id, req.params.userId],
        );
        if ((rowCount ?? 0) === 0) {
          throw new AppError(404, 'PROJECT_MENTOR_NOT_FOUND', 'Mentori nuk u gjet në këtë projekt.');
        }

        await client.query('COMMIT');
        await emitAuditLog(
          {
            actorId: req.user!.id,
            action: 'project.mentor_removed',
            resourceType: 'project',
            resourceId: project.id,
            metadata: { club_id: project.club_id, mentor_user_id: req.params.userId },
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

  // --- Miratimi departamental i projektit te vleresuar (Shef_Departamenti / Admin) ---
  r.post(
    '/api/v1/projects/:projectId/dept-review',
    {
      schema: {
        tags: ['Projects'],
        summary: 'Approve or reject department review for an evaluated project (Shef_Departamenti / Admin)',
        params: z.object({ projectId: z.string().uuid() }),
        body: z.object({
          decision: z.enum(['approve', 'reject']),
          review_note: z.string().max(1000).optional(),
        }),
      },
    },
    async (req) => {
      const note = (req.body.review_note ?? '').trim();
      if (req.body.decision === 'reject' && note.length === 0) {
        throw new AppError(
          400,
          'REVIEW_NOTE_REQUIRED',
          'Komenti i shqyrtimit departamental është i detyrueshëm kur refuzohet një projekt.',
        );
      }

      const client = await db.connect();
      let project: ProjectRow;
      let updatedProject: Record<string, unknown>;
      let recipientIds: string[] = [];
      try {
        await client.query('BEGIN');
        project = await loadProjectWithClub(req.params.projectId, client, true);

        await assertRbac(
          {
            user_id: req.user!.id,
            school_role: req.user!.schoolRole,
            action: 'project.dept_approve',
            resource_type: 'project',
            resource_id: project.id,
            club_id: project.club_id,
            club_status: project.club_status,
            is_department_head: await isDepartmentHeadForUser(project.club_department_id, req.user!, client),
          },
          req.log,
        );

        if (project.dept_approval_status !== 'pending') {
          throw new AppError(
            409,
            'INVALID_STATUS_TRANSITION',
            `Vetëm projektet me dept_approval_status='pending' mund të shqyrtohen (aktual: ${project.dept_approval_status}).`,
          );
        }
        // Siguro qe projekti eshte realisht i aprovuar ose i vleresuar para shqyrtimit departamental
        if (project.current_status !== 'approved' && project.current_status !== 'evaluated') {
          throw new AppError(
            409,
            'INVALID_STATUS_TRANSITION',
            `Vetëm projektet e aprovuara ose të vlerësuara mund të marrin miratim departamental (status aktual: ${project.current_status}).`,
          );
        }

        // Separation of Duties: krijuesi i projektit ose vleresuesi final i tij nuk mund ta miratoje departamentalisht (pervec Admin)
        if (req.user!.schoolRole !== 'Admin') {
          let isOwnFinalEvaluation = false;
          if (project.latest_submission_id) {
            const evalCheckRes = await client.query(
              `SELECT 1 FROM club.evaluations
               WHERE submission_id = $1
                 AND evaluator_id = $2
                 AND decision IN ('approved', 'evaluated')
               LIMIT 1`,
              [project.latest_submission_id, req.user!.id],
            );
            isOwnFinalEvaluation = evalCheckRes.rows.length > 0;
          }
          if (project.created_by === req.user!.id || isOwnFinalEvaluation) {
            throw new AppError(
              403,
              'SELF_APPROVAL_FORBIDDEN',
              'Nuk mund të miratoni departamentalisht një projekt që e keni krijuar ose vlerësuar vetë.',
            );
          }
        }

        const nextDeptStatus: DeptApprovalStatus =
          req.body.decision === 'approve' ? 'approved' : 'rejected';

        const { rows } = await client.query(
          `UPDATE club.projects
           SET dept_approval_status = $2,
               dept_reviewed_by = $3,
               dept_reviewed_at = NOW(),
               dept_review_note = $4
           WHERE id = $1
           RETURNING *`,
          [project.id, nextDeptStatus, req.user!.id, note],
        );
        updatedProject = rows[0];

        // Mblidh mesuesin primar te klubit dhe te gjithe ekipin e projektit (perfshire mentoret)
        const [teamRes, primaryTeachersRes] = await Promise.all([
          client.query<{ user_id: string }>(
            `SELECT user_id FROM club.project_members WHERE project_id = $1`,
            [project.id],
          ),
          client.query<{ user_id: string }>(
            `SELECT user_id FROM club.club_members
             WHERE club_id = $1 AND status = 'active' AND member_role = 'primary_teacher'`,
            [project.club_id],
          ),
        ]);
        recipientIds = Array.from(
          new Set([
            ...teamRes.rows.map((m) => m.user_id),
            ...primaryTeachersRes.rows.map((t) => t.user_id),
          ]),
        );

        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }

      await dispatchNotification(
        {
          recipientUserIds: recipientIds,
          category: 'evaluation',
          title:
            req.body.decision === 'approve'
              ? `Miratim departamental i aprovuar: ${project.title}`
              : `Miratim departamental i refuzuar: ${project.title}`,
          body:
            req.body.decision === 'approve'
              ? `Projekti "${project.title}" mori miratimin departamental nga ${req.user!.name}.${note ? ` Shënim: ${note}` : ''}`
              : `Projekti "${project.title}" u kthye në shqyrtimin departamental. Komenti: ${note}`,
          payload: {
            club_id: project.club_id,
            project_id: project.id,
            decision: req.body.decision,
            dept_approval_status: req.body.decision === 'approve' ? 'approved' : 'rejected',
          },
        },
        req.log,
      );

      await emitAuditLog(
        {
          actorId: req.user!.id,
          action: req.body.decision === 'approve' ? 'project.dept_approved' : 'project.dept_rejected',
          resourceType: 'project',
          resourceId: project.id,
          metadata: { club_id: project.club_id, decision: req.body.decision, review_note: note },
        },
        req.log,
      );

      return { project: serializeDates(updatedProject) };
    },
  );

  // --- External Links ---
  r.post(
    '/api/v1/projects/:projectId/links',
    {
      schema: {
        tags: ['Projects'],
        summary: 'Attach an external link (GitHub, Figma, Google Drive, YouTube, etc.)',
        params: z.object({ projectId: z.string().uuid() }),
        body: z.object({
          submission_id: z.string().uuid().nullable().optional(),
          link_type: z.enum(['github', 'figma', 'gdrive', 'youtube', 'other']),
          url: z.string().url().refine((u) => /^https?:\/\//i.test(u), 'URL must use http or https'),
          label: z.string().max(200).default(''),
        }),
      },
    },
    async (req, reply) => {
      const project = await loadProjectWithClub(req.params.projectId);
      const isMember = await isProjectTeamMember(project.id, req.user!.id);

      await assertRbac(
        {
          user_id: req.user!.id,
          school_role: req.user!.schoolRole,
          action: 'project.submit',
          resource_type: 'project',
          resource_id: project.id,
          club_id: project.club_id,
          club_status: project.club_status,
          is_team_member: isMember,
        },
        req.log,
      );

      if (req.body.submission_id) {
        const subRes = await db.query<{ status: string }>(
          `SELECT status FROM club.project_submissions WHERE id = $1 AND project_id = $2`,
          [req.body.submission_id, project.id],
        );
        if (subRes.rows.length === 0) {
          throw new AppError(404, 'SUBMISSION_NOT_FOUND', 'Submission does not belong to this project.');
        }
        if (subRes.rows[0].status !== 'draft') {
          throw new AppError(409, 'SUBMISSION_LOCKED', 'Cannot attach links to a non-draft submission.');
        }
      }

      const { rows } = await db.query(
        `INSERT INTO club.project_links (project_id, submission_id, link_type, url, label)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING *`,
        [project.id, req.body.submission_id ?? null, req.body.link_type, req.body.url, req.body.label],
      );
      return reply.code(201).send({ link: serializeDates(rows[0]) });
    },
  );

  r.delete(
    '/api/v1/projects/:projectId/links/:linkId',
    {
      schema: {
        tags: ['Projects'],
        summary: 'Remove an external link from a project',
        params: z.object({ projectId: z.string().uuid(), linkId: z.string().uuid() }),
      },
    },
    async (req) => {
      const project = await loadProjectWithClub(req.params.projectId);
      const isMember = await isProjectTeamMember(project.id, req.user!.id);

      // Lejo anetarin e ekipit (project.submit) ose Admin / Mesues_Primar (club.manage)
      const submitDecision = await checkRbac(
        {
          user_id: req.user!.id,
          school_role: req.user!.schoolRole,
          action: 'project.submit',
          resource_type: 'project',
          resource_id: project.id,
          club_id: project.club_id,
          club_status: project.club_status,
          is_team_member: isMember,
        },
        req.log,
      );
      if (!submitDecision.allowed) {
        if (submitDecision.reason === 'CLUB_ARCHIVED') {
          throw new AppError(409, 'CLUB_ARCHIVED', 'This club is archived and read-only.');
        }
        await assertRbac(
          {
            user_id: req.user!.id,
            school_role: req.user!.schoolRole,
            action: 'club.manage',
            resource_type: 'project',
            resource_id: project.id,
            club_id: project.club_id,
            club_status: project.club_status,
          },
          req.log,
        );
      }

      const linkRes = await db.query<{ submission_id: string | null; submission_status: string | null }>(
        `SELECT l.submission_id, ps.status AS submission_status
         FROM club.project_links l
         LEFT JOIN club.project_submissions ps ON ps.id = l.submission_id
         WHERE l.id = $1 AND l.project_id = $2`,
        [req.params.linkId, project.id],
      );
      if (linkRes.rows.length === 0) {
        throw new AppError(404, 'LINK_NOT_FOUND', 'Project link not found.');
      }
      if (linkRes.rows[0].submission_status && linkRes.rows[0].submission_status !== 'draft') {
        throw new AppError(409, 'SUBMISSION_LOCKED', 'Cannot remove links from a submitted snapshot.');
      }

      await db.query(`DELETE FROM club.project_links WHERE id = $1`, [req.params.linkId]);
      return { ok: true };
    },
  );

  // --- Editim i nje linku te projektit (kur eshte i palidhur ose dorezimi eshte draft) ---
  r.patch(
    '/api/v1/projects/:projectId/links/:linkId',
    {
      schema: {
        tags: ['Projects'],
        summary: 'Update an external project link (only when unlocked/draft)',
        params: z.object({ projectId: z.string().uuid(), linkId: z.string().uuid() }),
        body: z
          .object({
            link_type: z.enum(['github', 'figma', 'gdrive', 'youtube', 'other']).optional(),
            url: z
              .string()
              .url()
              .refine((u) => /^https?:\/\//i.test(u), 'URL must use http or https')
              .optional(),
            label: z.string().max(255).optional(),
          })
          .refine(
            (d) => d.link_type !== undefined || d.url !== undefined || d.label !== undefined,
            { message: 'Provide at least one field to update.' },
          ),
      },
    },
    async (req) => {
      const project = await loadProjectWithClub(req.params.projectId);
      const isMember = await isProjectTeamMember(project.id, req.user!.id);

      // Lejo anetarin e ekipit (project.submit) ose Admin / Mesues_Primar (club.manage)
      const submitDecision = await checkRbac(
        {
          user_id: req.user!.id,
          school_role: req.user!.schoolRole,
          action: 'project.submit',
          resource_type: 'project',
          resource_id: project.id,
          club_id: project.club_id,
          club_status: project.club_status,
          is_team_member: isMember,
        },
        req.log,
      );
      if (!submitDecision.allowed) {
        if (submitDecision.reason === 'CLUB_ARCHIVED') {
          throw new AppError(409, 'CLUB_ARCHIVED', 'This club is archived and read-only.');
        }
        await assertRbac(
          {
            user_id: req.user!.id,
            school_role: req.user!.schoolRole,
            action: 'club.manage',
            resource_type: 'project',
            resource_id: project.id,
            club_id: project.club_id,
            club_status: project.club_status,
          },
          req.log,
        );
      }

      const linkRes = await db.query<{ submission_id: string | null; submission_status: string | null }>(
        `SELECT l.submission_id, ps.status AS submission_status
         FROM club.project_links l
         LEFT JOIN club.project_submissions ps ON ps.id = l.submission_id
         WHERE l.id = $1 AND l.project_id = $2`,
        [req.params.linkId, project.id],
      );
      if (linkRes.rows.length === 0) {
        throw new AppError(404, 'LINK_NOT_FOUND', 'Project link not found.');
      }
      if (linkRes.rows[0].submission_status && linkRes.rows[0].submission_status !== 'draft') {
        throw new AppError(409, 'SUBMISSION_LOCKED', 'Cannot edit links on a submitted snapshot.');
      }

      const { rows } = await db.query(
        `UPDATE club.project_links
         SET link_type = COALESCE($3, link_type),
             url = COALESCE($4, url),
             label = COALESCE($5, label)
         WHERE id = $1 AND project_id = $2
         RETURNING *`,
        [
          req.params.linkId,
          project.id,
          req.body.link_type ?? null,
          req.body.url ?? null,
          req.body.label !== undefined ? req.body.label.trim() : null,
        ],
      );
      return { link: serializeDates(rows[0]) };
    },
  );

  // --- Submissions & Evaluations ---
  r.get(
    '/api/v1/projects/:projectId/submissions',
    {
      schema: {
        tags: ['Submissions'],
        summary: 'List all versioned submissions (v1, v2, ...) for a project',
        params: z.object({ projectId: z.string().uuid() }),
      },
    },
    async (req) => {
      const project = await loadProjectWithClub(req.params.projectId);
      // Blloko listen e dorezimeve per klubet e papublikuara ndaj jo-anetareve
      if (
        !(await canViewUnpublishedClub(
          { id: project.club_id, status: project.club_status, created_by: project.club_created_by },
          req.user!,
        ))
      ) {
        throw new AppError(403, 'FORBIDDEN', 'Submissions for this unpublished club are not accessible.');
      }
      const isMember = await isProjectTeamMember(project.id, req.user!.id);

      await assertRbac(
        {
          user_id: req.user!.id,
          school_role: req.user!.schoolRole,
          action: 'project.read',
          resource_type: 'project',
          resource_id: project.id,
          club_id: project.club_id,
          club_status: project.club_status,
          visibility: project.visibility,
          is_team_member: isMember,
        },
        req.log,
      );

      const { rows } = await db.query(
        `SELECT s.*,
                (SELECT COUNT(*)::int FROM club.stored_files f
                 WHERE f.owner_type = 'submission' AND f.owner_id = s.id AND f.upload_status = 'available') AS file_count,
                (SELECT COUNT(*)::int FROM club.evaluations e
                 WHERE e.submission_id = s.id) AS evaluation_count
         FROM club.project_submissions s
         WHERE s.project_id = $1
         ORDER BY s.version_number DESC`,
        [project.id],
      );

      return { submissions: rows.map((row) => serializeDates(row)) };
    },
  );

  r.post(
    '/api/v1/projects/:projectId/submissions',
    {
      schema: {
        tags: ['Submissions'],
        summary: 'Create a new draft submission version (v1, v2, ...)',
        params: z.object({ projectId: z.string().uuid() }),
        body: z.object({ summary_note: z.string().max(2000).default('') }),
      },
    },
    async (req, reply) => {
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        const project = await loadProjectWithClub(req.params.projectId, client, true);
        const isMember = await isProjectTeamMember(project.id, req.user!.id, client);

        await assertRbac(
          {
            user_id: req.user!.id,
            school_role: req.user!.schoolRole,
            action: 'project.submit',
            resource_type: 'submission',
            resource_id: project.id,
            club_id: project.club_id,
            club_status: project.club_status,
            is_team_member: isMember,
          },
          req.log,
        );

        const verRes = await client.query<{ next_ver: number }>(
          `SELECT COALESCE(MAX(version_number), 0)::int + 1 AS next_ver
           FROM club.project_submissions
           WHERE project_id = $1`,
          [project.id],
        );

        const { rows } = await client.query<SubmissionRow>(
          `INSERT INTO club.project_submissions
             (project_id, version_number, summary_note, status, submitted_by)
           VALUES ($1, $2, $3, 'draft', $4)
           RETURNING *`,
          [project.id, verRes.rows[0].next_ver, req.body.summary_note, req.user!.id],
        );

        await client.query('COMMIT');
        return reply.code(201).send({ submission: serializeDates(rows[0]) });
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    },
  );

  r.get(
    '/api/v1/submissions/:submissionId',
    {
      schema: {
        tags: ['Submissions'],
        summary: 'Get submission snapshot, attached files, links, and evaluations',
        params: z.object({ submissionId: z.string().uuid() }),
      },
    },
    async (req) => {
      const subRes = await db.query<SubmissionRow>(
        `SELECT * FROM club.project_submissions WHERE id = $1`,
        [req.params.submissionId],
      );
      if (subRes.rows.length === 0) {
        throw new AppError(404, 'SUBMISSION_NOT_FOUND', 'Submission not found.');
      }
      const submission = subRes.rows[0];
      const project = await loadProjectWithClub(submission.project_id);
      // Blloko detajet e dorezimit per klubet e papublikuara ndaj jo-anetareve
      if (
        !(await canViewUnpublishedClub(
          { id: project.club_id, status: project.club_status, created_by: project.club_created_by },
          req.user!,
        ))
      ) {
        throw new AppError(403, 'FORBIDDEN', 'Submissions for this unpublished club are not accessible.');
      }
      const isMember = await isProjectTeamMember(project.id, req.user!.id);

      await assertRbac(
        {
          user_id: req.user!.id,
          school_role: req.user!.schoolRole,
          action: 'project.read',
          resource_type: 'submission',
          resource_id: submission.id,
          club_id: project.club_id,
          club_status: project.club_status,
          visibility: project.visibility,
          is_team_member: isMember,
        },
        req.log,
      );

      const [filesRes, linksRes, evalsRes] = await Promise.all([
        db.query(
          `SELECT id, logical_file_key, version_seq, original_filename, mime_type,
                  size_bytes::text AS size_bytes, storage_version_id, created_at
           FROM club.stored_files
           WHERE owner_type = 'submission' AND owner_id = $1 AND upload_status = 'available'
           ORDER BY created_at DESC`,
          [submission.id],
        ),
        db.query(
          `SELECT id, project_id, submission_id, link_type, url, label, created_at
           FROM club.project_links
           WHERE submission_id = $1 OR (project_id = $2 AND submission_id IS NULL)
           ORDER BY created_at DESC`,
          [submission.id, project.id],
        ),
        db.query<{
          id: string;
          submission_id: string;
          evaluator_id: string;
          decision: string;
          score: string | null;
          max_score: string | null;
          level: string | null;
          feedback_text: string;
          created_at: string;
        }>(
          `SELECT * FROM club.evaluations
           WHERE submission_id = $1
           ORDER BY created_at DESC`,
          [submission.id],
        ),
      ]);

      const evaluators = await fetchUsersBatch(
        evalsRes.rows.map((e) => e.evaluator_id),
        req.log,
      );

      return {
        submission: serializeDates(submission),
        files: filesRes.rows.map((f) => ({
          ...f,
          size_bytes: Number(f.size_bytes),
          created_at: new Date(f.created_at as string).toISOString(),
        })),
        links: linksRes.rows.map((l) => serializeDates(l)),
        evaluations: evalsRes.rows.map((e) => ({
          ...e,
          score: e.score !== null ? Number(e.score) : null,
          max_score: e.max_score !== null ? Number(e.max_score) : null,
          created_at: new Date(e.created_at).toISOString(),
          evaluator: evaluators.get(e.evaluator_id) ?? null,
        })),
      };
    },
  );

  // --- Ndryshim i summary_note te nje dorezimi Draft ---
  r.patch(
    '/api/v1/submissions/:submissionId',
    {
      schema: {
        tags: ['Submissions'],
        summary: 'Update summary_note of a draft submission',
        params: z.object({ submissionId: z.string().uuid() }),
        body: z.object({ summary_note: z.string().max(2000) }),
      },
    },
    async (req) => {
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        const subRes = await client.query<SubmissionRow>(
          `SELECT * FROM club.project_submissions WHERE id = $1 FOR UPDATE`,
          [req.params.submissionId],
        );
        if (subRes.rows.length === 0) {
          throw new AppError(404, 'SUBMISSION_NOT_FOUND', 'Submission not found.');
        }
        const submission = subRes.rows[0];
        const project = await loadProjectWithClub(submission.project_id, client, true);
        const isMember = await isProjectTeamMember(project.id, req.user!.id, client);

        await assertRbac(
          {
            user_id: req.user!.id,
            school_role: req.user!.schoolRole,
            action: 'project.submit',
            resource_type: 'submission',
            resource_id: submission.id,
            club_id: project.club_id,
            club_status: project.club_status,
            is_team_member: isMember,
          },
          req.log,
        );

        if (submission.status !== 'draft') {
          throw new AppError(
            409,
            'SUBMISSION_LOCKED',
            'Only draft submissions can be edited.',
          );
        }

        const { rows } = await client.query<SubmissionRow>(
          `UPDATE club.project_submissions
           SET summary_note = $2
           WHERE id = $1
           RETURNING *`,
          [submission.id, req.body.summary_note],
        );
        await client.query('COMMIT');
        return { submission: serializeDates(rows[0]) };
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    },
  );

  // --- Fshirje e nje dorezimi Draft (+ pastrim skedaresh ne MinIO) ---
  r.delete(
    '/api/v1/submissions/:submissionId',
    {
      schema: {
        tags: ['Submissions'],
        summary: 'Delete a draft submission and clean up its attached MinIO objects',
        params: z.object({ submissionId: z.string().uuid() }),
      },
    },
    async (req) => {
      const client = await db.connect();
      let filesToCleanup: Array<{ storage_bucket: string; storage_object_key: string }> = [];
      let subMeta: { id: string; project_id: string; version_number: number } | null = null;

      try {
        await client.query('BEGIN');
        const subRes = await client.query<SubmissionRow>(
          `SELECT * FROM club.project_submissions WHERE id = $1 FOR UPDATE`,
          [req.params.submissionId],
        );
        if (subRes.rows.length === 0) {
          throw new AppError(404, 'SUBMISSION_NOT_FOUND', 'Submission not found.');
        }
        const submission = subRes.rows[0];
        subMeta = {
          id: submission.id,
          project_id: submission.project_id,
          version_number: submission.version_number,
        };
        const project = await loadProjectWithClub(submission.project_id, client, true);
        const actorTeamRole = await getProjectTeamRole(project.id, req.user!.id, client);

        // Fshirja e draft-it lejohet vetem per Leader_Projekti, Mesues_Primar ose Admin
        await assertProjectLeaderOrManager({
          project,
          user: req.user!,
          teamRole: actorTeamRole,
          action: 'project.submit',
          resourceType: 'submission',
          resourceId: submission.id,
          log: req.log,
        });

        if (submission.status !== 'draft') {
          throw new AppError(
            409,
            'SUBMISSION_LOCKED',
            'Only draft submissions can be deleted.',
          );
        }

        // Mos fshi nga MinIO objektet qe ndahen me nje version tjeter 'available' (p.sh. v1)
        const filesRes = await client.query<{
          storage_bucket: string;
          storage_object_key: string;
        }>(
          `SELECT DISTINCT f.storage_bucket, f.storage_object_key
           FROM club.stored_files f
           WHERE f.owner_type = 'submission'
             AND f.owner_id = $1
             AND NOT EXISTS (
               SELECT 1 FROM club.stored_files other
               WHERE (other.logical_file_key = f.logical_file_key
                      OR (other.storage_bucket = f.storage_bucket AND other.storage_object_key = f.storage_object_key))
                 AND other.upload_status = 'available'
                 AND NOT (other.owner_type = 'submission' AND other.owner_id = $1)
             )`,
          [submission.id],
        );
        filesToCleanup = filesRes.rows;

        await client.query(
          `DELETE FROM club.stored_files WHERE owner_type = 'submission' AND owner_id = $1`,
          [submission.id],
        );
        await client.query(`DELETE FROM club.project_submissions WHERE id = $1`, [submission.id]);
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }

      for (const f of filesToCleanup) {
        await deleteStoredObjectQuietly(f.storage_bucket, f.storage_object_key);
      }

      await emitAuditLog(
        {
          actorId: req.user!.id,
          action: 'submission.deleted',
          resourceType: 'submission',
          resourceId: subMeta!.id,
          metadata: {
            project_id: subMeta!.project_id,
            version_number: subMeta!.version_number,
            cleaned_files: filesToCleanup.length,
          },
        },
        req.log,
      );
      return { ok: true };
    },
  );

  r.post(
    '/api/v1/submissions/:submissionId/submit',
    {
      schema: {
        tags: ['Submissions'],
        summary: 'Transition Draft -> Submitted (validates team bounds 2-5 and attached files/links)',
        params: z.object({ submissionId: z.string().uuid() }),
        body: z.object({ expected_status: z.literal('draft').default('draft') }).optional(),
      },
    },
    async (req) => {
      const client = await db.connect();
      try {
        await client.query('BEGIN');

        const subLookup = await client.query<SubmissionRow>(
          `SELECT * FROM club.project_submissions WHERE id = $1 FOR UPDATE`,
          [req.params.submissionId],
        );
        if (subLookup.rows.length === 0) {
          throw new AppError(404, 'SUBMISSION_NOT_FOUND', 'Submission not found.');
        }
        const submission = subLookup.rows[0];
        const project = await loadProjectWithClub(submission.project_id, client, true);
        const actorTeamRole = await getProjectTeamRole(project.id, req.user!.id, client);

        // Per projektet (vecanerisht ne grup), Submit perfundimtar behet vetem nga Leader_Projekti,
        // Mesues_Primar ose Admin; anetaret e thjeshte 'member' dhe mentoret nuk lejohen
        await assertProjectLeaderOrManager({
          project,
          user: req.user!,
          teamRole: actorTeamRole,
          action: 'project.submit',
          resourceType: 'submission',
          resourceId: submission.id,
          log: req.log,
        });

        if (submission.status !== 'draft') {
          throw new AppError(
            409,
            'INVALID_STATUS_TRANSITION',
            `Submission is already in status '${submission.status}' and cannot be re-submitted.`,
          );
        }

        // Projektet Legendary (Viti 4) kerkojne detyrimisht >= 1 Mesues_Mentor te caktuar para Submit
        if (project.project_tier === 'legendary') {
          const mentorRes = await client.query<{ count: string }>(
            `SELECT COUNT(*)::text AS count
             FROM club.project_members
             WHERE project_id = $1 AND team_role = 'mentor'`,
            [project.id],
          );
          if (Number(mentorRes.rows[0].count) < 1) {
            throw new AppError(
              422,
              'LEGENDARY_MENTOR_REQUIRED',
              'Projektet e nivelit Legendary kërkojnë detyrimisht të paktën 1 Mësues Mentor të caktuar përpara dorëzimit.',
            );
          }
        }

        // Validimi i ekipit per projektet ne grup dhe individuale (mentoret nuk numerohen)
        const teamRes = await client.query<{ count: string }>(
          `SELECT COUNT(*)::text AS count
           FROM club.project_members pm
           JOIN club.club_members cm
             ON cm.club_id = $2 AND cm.user_id = pm.user_id AND cm.status = 'active'
           WHERE pm.project_id = $1
             AND pm.team_role IN ('leader', 'member')`,
          [project.id, project.club_id],
        );
        const activeTeamSize = Number(teamRes.rows[0].count);
        if (project.project_type === 'group') {
          if (activeTeamSize < project.min_team_size || activeTeamSize > project.max_team_size) {
            throw new AppError(
              422,
              'INVALID_TEAM_SIZE',
              `Group project requires between ${project.min_team_size} and ${project.max_team_size} active club members (current: ${activeTeamSize}).`,
            );
          }
        } else if (activeTeamSize !== 1) {
          throw new AppError(
            422,
            'INVALID_TEAM_SIZE',
            `Individual project requires exactly 1 active student member (current: ${activeTeamSize}).`,
          );
        }

        // Kontrollo qe ka te pakten 1 skedar available ose 1 link te jashtem
        const [fileCountRes, linkCountRes] = await Promise.all([
          client.query<{ count: string }>(
            `SELECT COUNT(*)::text AS count
             FROM club.stored_files
             WHERE owner_type = 'submission' AND owner_id = $1 AND upload_status = 'available'`,
            [submission.id],
          ),
          client.query<{ count: string }>(
            `SELECT COUNT(*)::text AS count
             FROM club.project_links
             WHERE submission_id = $1 OR (project_id = $2 AND submission_id IS NULL)`,
            [submission.id, project.id],
          ),
        ]);

        if (Number(fileCountRes.rows[0].count) === 0 && Number(linkCountRes.rows[0].count) === 0) {
          throw new AppError(
            422,
            'EMPTY_SUBMISSION',
            'Attach at least one completed file or external link before submitting.',
          );
        }

        // Kontrolli i Manualit Zyrtar (Faza 7): per projektet Hard dhe Legendary kerkohet
        // G6 e miratuar (me Release) dhe Kapitujt Individuale 3+n + Deklarata e Autoresise
        await assertProjectFinalSubmitGates(client, project);

        const updatedSub = await client.query<SubmissionRow>(
          `UPDATE club.project_submissions
           SET status = 'submitted',
               submitted_by = $2,
               submitted_at = NOW()
           WHERE id = $1
           RETURNING *`,
          [submission.id, req.user!.id],
        );

        // Nese projekti ishte refuzuar ne miratim departamental, ktheje ne not_required gjate ridorezimit
        await client.query(
          `UPDATE club.projects
           SET current_status = 'submitted',
               latest_submission_id = $2,
               dept_approval_status = CASE WHEN dept_approval_status = 'rejected' THEN 'not_required' ELSE dept_approval_status END
           WHERE id = $1`,
          [project.id, submission.id],
        );

        await client.query('COMMIT');

        const teachers = await db.query<{ user_id: string }>(
          `SELECT user_id FROM club.club_members
           WHERE club_id = $1 AND status = 'active' AND member_role IN ('primary_teacher','mentor')`,
          [project.club_id],
        );
        await dispatchNotification(
          {
            recipientUserIds: teachers.rows.map((t) => t.user_id),
            category: 'submission',
            title: `Dorëzim i ri: ${project.title} (v${submission.version_number})`,
            body: `${req.user!.name} dorëzoi versionin v${submission.version_number} të projektit "${project.title}".`,
            payload: { club_id: project.club_id, project_id: project.id, submission_id: submission.id },
          },
          req.log,
        );
        await emitAuditLog(
          {
            actorId: req.user!.id,
            action: 'submission.submitted',
            resourceType: 'submission',
            resourceId: submission.id,
            metadata: { project_id: project.id, version_number: submission.version_number },
          },
          req.log,
        );

        return { submission: serializeDates(updatedSub.rows[0]) };
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    },
  );

  r.post(
    '/api/v1/submissions/:submissionId/evaluations',
    {
      schema: {
        tags: ['Evaluations'],
        summary: 'Evaluate a submission (needs_revision, approved, evaluated)',
        params: z.object({ submissionId: z.string().uuid() }),
        body: z.object({
          decision: z.enum(['needs_revision', 'approved', 'evaluated']),
          score: z.number().min(0).nullable().optional(),
          max_score: z.number().positive().nullable().optional(),
          level: z.string().max(64).nullable().optional(),
          feedback_text: z.string().min(1).max(4000),
        }),
      },
    },
    async (req, reply) => {
      if (
        req.body.score !== undefined &&
        req.body.score !== null &&
        req.body.max_score !== undefined &&
        req.body.max_score !== null &&
        req.body.score > req.body.max_score
      ) {
        throw new AppError(400, 'INVALID_SCORE', 'score cannot exceed max_score.');
      }

      const client = await db.connect();
      let deptPendingInfo: { id: string; club_id: string; title: string; decision: 'approved' | 'evaluated' } | null = null;
      try {
        await client.query('BEGIN');

        const subRes = await client.query<SubmissionRow>(
          `SELECT * FROM club.project_submissions WHERE id = $1 FOR UPDATE`,
          [req.params.submissionId],
        );
        if (subRes.rows.length === 0) {
          throw new AppError(404, 'SUBMISSION_NOT_FOUND', 'Submission not found.');
        }
        const submission = subRes.rows[0];
        const project = await loadProjectWithClub(submission.project_id, client, true);

        await assertRbac(
          {
            user_id: req.user!.id,
            school_role: req.user!.schoolRole,
            action: 'project.evaluate',
            resource_type: 'submission',
            resource_id: submission.id,
            club_id: project.club_id,
            club_status: project.club_status,
          },
          req.log,
        );

        // Kufizimi i Mesues_Mentor: vendimet perfundimtare (approved/evaluated) dhe piket/nota
        // kerkojne lejen project.evaluate_final (vetem Mesues_Primar dhe Admin)
        const hasGradingFields =
          (req.body.score !== undefined && req.body.score !== null) ||
          (req.body.max_score !== undefined && req.body.max_score !== null) ||
          Boolean(req.body.level && req.body.level.trim().length > 0);
        const isFinalEvaluation = req.body.decision !== 'needs_revision' || hasGradingFields;

        if (isFinalEvaluation) {
          const finalDecision = await checkRbac(
            {
              user_id: req.user!.id,
              school_role: req.user!.schoolRole,
              action: 'project.evaluate_final',
              resource_type: 'submission',
              resource_id: submission.id,
              club_id: project.club_id,
              club_status: project.club_status,
            },
            req.log,
          );
          if (!finalDecision.allowed) {
            throw new AppError(
              403,
              'FINAL_EVALUATION_FORBIDDEN',
              'Mësuesi Mentor mund të japë vetëm komente dhe vendimin "Kërkon rishikim" (needs_revision). Vendimet përfundimtare dhe pikët/nota jepen vetëm nga Mësuesi Primar ose Admin.',
            );
          }
        }

        if (submission.status === 'draft') {
          throw new AppError(409, 'CANNOT_EVALUATE_DRAFT', 'Cannot evaluate a draft submission.');
        }

        // Blloko ri-vleresimin kur projekti eshte ne pritje ose ka marre miratim departamental
        // (duhet refuzuar nga departamenti perpara se te ri-vleresohet)
        if (
          project.latest_submission_id === submission.id &&
          (project.dept_approval_status === 'approved' || project.dept_approval_status === 'pending')
        ) {
          throw new AppError(
            409,
            'INVALID_STATUS_TRANSITION',
            project.dept_approval_status === 'approved'
              ? 'Ky dorëzim ka marrë tashmë miratimin departamental dhe nuk mund të ri-vlerësohet.'
              : 'Ky dorëzim është në pritje të miratimit departamental. Refuzojeni nga departamenti përpara se ta ri-vlerësoni.',
          );
        }

        const evalRes = await client.query<{
          id: string;
          submission_id: string;
          evaluator_id: string;
          decision: string;
          score: string | null;
          max_score: string | null;
          level: string | null;
          feedback_text: string;
          created_at: string;
        }>(
          `INSERT INTO club.evaluations
             (submission_id, evaluator_id, decision, score, max_score, level, feedback_text)
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           RETURNING *`,
          [
            submission.id,
            req.user!.id,
            req.body.decision,
            req.body.score ?? null,
            req.body.max_score ?? null,
            req.body.level ?? null,
            req.body.feedback_text.trim(),
          ],
        );

        await client.query(
          `UPDATE club.project_submissions SET status = $2 WHERE id = $1`,
          [submission.id, req.body.decision],
        );

        if (project.latest_submission_id === submission.id) {
          // Ndarja sipas project_tier:
          // - 'medium': vleresohet vetem nga Mesues_Primar (dept_approval_status = 'not_required').
          // - 'hard' & 'legendary': pas vleresimit final kalojne ne 'pending' per Shef_Departamenti.
          const requiresDeptApproval =
            project.project_tier === 'hard' || project.project_tier === 'legendary';
          const nextDeptStatus: DeptApprovalStatus =
            (req.body.decision === 'approved' || req.body.decision === 'evaluated') &&
            requiresDeptApproval
              ? 'pending'
              : 'not_required';
          await client.query(
            `UPDATE club.projects
             SET current_status = $2,
                 dept_approval_status = $3,
                 dept_reviewed_by = NULL,
                 dept_reviewed_at = NULL,
                 dept_review_note = ''
             WHERE id = $1`,
            [project.id, req.body.decision, nextDeptStatus],
          );
          if (nextDeptStatus === 'pending') {
            deptPendingInfo = {
              id: project.id,
              club_id: project.club_id,
              title: project.title,
              decision: req.body.decision as 'approved' | 'evaluated',
            };
          }
        }

        const teamRes = await client.query<{ user_id: string }>(
          `SELECT user_id FROM club.project_members WHERE project_id = $1`,
          [project.id],
        );

        await client.query('COMMIT');

        if (deptPendingInfo) {
          await notifyDepartmentHeadsOfPendingProject(
            {
              id: deptPendingInfo.id,
              club_id: deptPendingInfo.club_id,
              department_id: project.club_department_id,
              title: deptPendingInfo.title,
            },
            req.user!.name,
            deptPendingInfo.decision,
            req.log,
          );
        }

        await dispatchNotification(
          {
            recipientUserIds: teamRes.rows.map((m) => m.user_id),
            category: 'evaluation',
            title: `Vlerësim i ri: ${project.title} (v${submission.version_number})`,
            body: `Vendimi: ${req.body.decision}. Komenti: ${req.body.feedback_text.trim().slice(0, 200)}`,
            payload: {
              club_id: project.club_id,
              project_id: project.id,
              submission_id: submission.id,
              decision: req.body.decision,
            },
          },
          req.log,
        );
        await emitAuditLog(
          {
            actorId: req.user!.id,
            action: 'submission.evaluated',
            resourceType: 'submission',
            resourceId: submission.id,
            metadata: { decision: req.body.decision, score: req.body.score ?? null },
          },
          req.log,
        );

        const evaluation = evalRes.rows[0];
        return reply.code(201).send({
          evaluation: {
            ...evaluation,
            score: evaluation.score !== null ? Number(evaluation.score) : null,
            max_score: evaluation.max_score !== null ? Number(evaluation.max_score) : null,
            created_at: new Date(evaluation.created_at).toISOString(),
          },
        });
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    },
  );
}
