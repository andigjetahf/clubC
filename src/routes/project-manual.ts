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
  dispatchNotification,
  emitAuditLog,
  fetchUserByIdStrict,
  fetchUsersBatch,
  type ClubRoleCode,
} from '../lib/internal-clients.js';
import {
  fetchDepartmentHeadOrAdminFallbackIds,
  isDepartmentHeadForUser,
} from '../lib/departments.js';
import {
  GATE_DEFINITIONS,
  computeCommissionAverages,
  ensureProjectGates,
  getGateDefinition,
  roundTwo,
  scoreToGrade,
} from '../lib/project-manual.js';
import { authenticateRequest } from '../plugins/jwt-auth.js';
import {
  CertificationDecisionSchema,
  CertificationFormTypeSchema,
  CommissionRoleSchema,
  GateCodeSchema,
  type CertificationFormType,
  type GateCode,
  type ProjectTier,
  type SchoolRole,
} from '../schemas/common.js';

type ProjectManualContext = {
  id: string;
  club_id: string;
  academic_year_id: string;
  title: string;
  description: string;
  project_type: 'individual' | 'group';
  project_tier: ProjectTier;
  professional_field: string;
  origin_type: string;
  current_status: string;
  current_phase: number;
  visibility: 'club_only' | 'school_public';
  min_team_size: number;
  max_team_size: number;
  due_at: string | null;
  latest_submission_id: string | null;
  dept_approval_status: string;
  commission_finalized_at: string | null;
  commission_finalized_by: string | null;
  commission_final_project_score: string | null;
  commission_final_project_grade: number | null;
  commission_final_note: string;
  created_by: string;
  created_at: string;
  updated_at: string;
  club_status: 'draft' | 'pending_approval' | 'active' | 'rejected' | 'archived';
  club_name: string;
  club_department_id: string;
  club_category: string;
  club_created_by: string;
  academic_year_code: string;
};

type ActorProjectAccess = {
  isOversight: boolean;
  isAdmin: boolean;
  clubRole: string | null;
  teamRole: 'leader' | 'member' | 'mentor' | null;
  commissionRole: 'chair' | 'member' | null;
  isClubTeacher: boolean;
  isPrimaryTeacher: boolean;
  isMentor: boolean;
  isTeamStudent: boolean;
  isStaffViewer: boolean;
};

// Ngarkon projektin bashke me metadatat e klubit dhe vitit shkollor
async function loadProjectContext(
  projectId: string,
  client: pg.Pool | pg.PoolClient = db,
  forUpdate = false,
): Promise<ProjectManualContext> {
  const lock = forUpdate ? 'FOR UPDATE OF p' : '';
  const { rows } = await client.query<ProjectManualContext>(
    `SELECT p.*,
            c.status AS club_status,
            c.name AS club_name,
            c.department_id AS club_department_id,
            c.category AS club_category,
            c.created_by AS club_created_by,
            ay.code AS academic_year_code
     FROM club.projects p
     JOIN club.clubs c ON c.id = p.club_id
     JOIN club.academic_years ay ON ay.id = p.academic_year_id
     WHERE p.id = $1
     ${lock}`,
    [projectId],
  );
  if (rows.length === 0) {
    throw new AppError(404, 'PROJECT_NOT_FOUND', 'Projekti nuk u gjet.');
  }
  return rows[0];
}

// Verifikon nese Manuali Zyrtar (G1-G6, Alfa-Beta-Release, 3+n, Komisioni) zbatohet per kete projekt
function assertManualApplicable(project: ProjectManualContext): void {
  if (project.project_tier !== 'hard' && project.project_tier !== 'legendary') {
    throw new AppError(
      409,
      'MANUAL_NOT_APPLICABLE_FOR_MEDIUM',
      'Manuali Zyrtar (7 Fazat, G1–G6, Alfa–Beta–Release, Kapitulli 3+n dhe Komisioni) zbatohet vetëm për projektet Hard dhe Legendary.',
    );
  }
}

// Lexon pozicionin e plote te perdoruesit ne klub, ekip dhe komisionin vleresues
async function resolveActorProjectAccess(
  project: ProjectManualContext,
  user: { id: string; schoolRole: SchoolRole },
  client: pg.Pool | pg.PoolClient = db,
): Promise<ActorProjectAccess> {
  const [clubMemRes, teamMemRes, commMemRes] = await Promise.all([
    client.query<{ member_role: string }>(
      `SELECT member_role FROM club.club_members
       WHERE club_id = $1 AND user_id = $2 AND status = 'active' LIMIT 1`,
      [project.club_id, user.id],
    ),
    client.query<{ team_role: 'leader' | 'member' | 'mentor' }>(
      `SELECT team_role FROM club.project_members
       WHERE project_id = $1 AND user_id = $2 LIMIT 1`,
      [project.id, user.id],
    ),
    client.query<{ commission_role: 'chair' | 'member' }>(
      `SELECT commission_role FROM club.project_commission_members
       WHERE project_id = $1 AND user_id = $2 LIMIT 1`,
      [project.id, user.id],
    ),
  ]);

  const isOversight = OVERSIGHT_SCHOOL_ROLES.has(user.schoolRole);
  const isAdmin = user.schoolRole === 'Admin';
  const clubRole = clubMemRes.rows[0]?.member_role ?? null;
  const teamRole = teamMemRes.rows[0]?.team_role ?? null;
  const commissionRole = commMemRes.rows[0]?.commission_role ?? null;
  const isPrimaryTeacher = clubRole === 'primary_teacher';
  const isMentor = clubRole === 'mentor' || teamRole === 'mentor';
  const isClubTeacher = isPrimaryTeacher || isMentor;
  const isTeamStudent = teamRole === 'leader' || teamRole === 'member';
  const isStaffViewer = isOversight || isClubTeacher || commissionRole !== null;

  return {
    isOversight,
    isAdmin,
    clubRole,
    teamRole,
    commissionRole,
    isClubTeacher,
    isPrimaryTeacher,
    isMentor,
    isTeamStudent,
    isStaffViewer,
  };
}

// Kontrollon qasjen e leximit ne dosjen/manualin e projektit (respekton izolimin mes klubeve)
async function assertCanReadProjectManual(
  project: ProjectManualContext,
  user: { id: string; schoolRole: SchoolRole },
): Promise<ActorProjectAccess> {
  const canViewClub = await canViewUnpublishedClub(
    { id: project.club_id, status: project.club_status, created_by: project.club_created_by },
    user,
  );
  const access = await resolveActorProjectAccess(project, user);
  if (!canViewClub && access.commissionRole === null) {
    throw new AppError(403, 'FORBIDDEN', 'Nuk keni qasje në këtë klub të papublikuar.');
  }
  if (
    project.visibility !== 'school_public' &&
    !access.isStaffViewer &&
    !access.isTeamStudent
  ) {
    throw new AppError(403, 'FORBIDDEN', 'Nuk keni qasje në dokumentacionin e këtij projekti.');
  }
  return access;
}

// Kontrollon rolin miratues specifik per cdo Gate (G1–G6) dhe formular (alfa/beta/release)
function assertGateReviewerRole(
  gateCode: GateCode,
  userRole: SchoolRole,
  effectiveClubRole: ClubRoleCode | null,
  isDeptHeadForClub: boolean,
): void {
  if (userRole === 'Admin') return;
  const isPrimar = effectiveClubRole === 'Mesues_Primar';
  const isMentor = effectiveClubRole === 'Mesues_Mentor';
  const isShef = userRole === 'Shef_Departamenti' && isDeptHeadForClub;

  if (gateCode === 'G3') {
    if (isPrimar || isShef) return;
    throw new AppError(
      403,
      'GATE_ROLE_FORBIDDEN',
      'Porta G3 (FAZA ALFA) miratohet vetëm nga Mësuesi Primar, Shefi i Departamentit ose Admin.',
    );
  }
  if (gateCode === 'G6') {
    if (isPrimar) return;
    throw new AppError(
      403,
      'GATE_ROLE_FORBIDDEN',
      'Porta G6 (RELEASE) miratohet vetëm nga Mësuesi Primar ose Admin.',
    );
  }
  // G1, G2, G4, G5
  if (isPrimar || isMentor) return;
  throw new AppError(
    403,
    'GATE_ROLE_FORBIDDEN',
    `Porta ${gateCode} miratohet vetëm nga Mësuesi Mentor, Mësuesi Primar ose Admin.`,
  );
}

function formTypeToGateCode(formType: CertificationFormType): GateCode {
  if (formType === 'alfa') return 'G3';
  if (formType === 'beta') return 'G5';
  return 'G6';
}

function serializeIso(val: unknown): string | null {
  if (val === null || val === undefined) return null;
  return new Date(val as string).toISOString();
}

export async function projectManualRoutes(app: FastifyInstance): Promise<void> {
  const r = app.withTypeProvider<ZodTypeProvider>();
  r.addHook('preHandler', authenticateRequest);

  // ===========================================================================
  // 1. PORTAT SEKUENCIALE G1–G6 (Kreu I & II i Manualit)
  // ===========================================================================
  r.get(
    '/api/v1/projects/:projectId/gates',
    {
      schema: {
        tags: ['Project Manual'],
        summary: 'List sequential G1–G6 gates and certification forms for a Hard/Legendary project',
        params: z.object({ projectId: z.string().uuid() }),
      },
    },
    async (req) => {
      const project = await loadProjectContext(req.params.projectId);
      await assertCanReadProjectManual(project, req.user!);

      if (project.project_tier !== 'hard' && project.project_tier !== 'legendary') {
        return {
          manual_applicable: false,
          current_phase: project.current_phase,
          professional_field: project.professional_field,
          gates: [],
          certifications: [],
        };
      }

      // Inicializim lazy qe edhe projektet Hard/Legendary ekzistuese te kene G1-G6
      await ensureProjectGates(db, project.id);

      const [gatesRes, certRes] = await Promise.all([
        db.query<Record<string, unknown>>(
          `SELECT * FROM club.project_gates WHERE project_id = $1 ORDER BY phase_number ASC`,
          [project.id],
        ),
        db.query<Record<string, unknown>>(
          `SELECT * FROM club.project_certification_forms WHERE project_id = $1 ORDER BY form_type ASC`,
          [project.id],
        ),
      ]);

      const userIds = [
        ...gatesRes.rows.flatMap((g) => [g.submitted_by as string | null, g.reviewed_by as string | null]),
        ...certRes.rows.map((c) => c.signed_by as string | null),
      ].filter((id): id is string => Boolean(id));
      const profiles = await fetchUsersBatch(userIds, req.log);

      return {
        manual_applicable: true,
        current_phase: project.current_phase,
        professional_field: project.professional_field,
        gates: gatesRes.rows.map((g) => ({
          ...g,
          submitted_at: serializeIso(g.submitted_at),
          reviewed_at: serializeIso(g.reviewed_at),
          created_at: serializeIso(g.created_at),
          updated_at: serializeIso(g.updated_at),
          submitter: g.submitted_by ? (profiles.get(g.submitted_by as string) ?? null) : null,
          reviewer: g.reviewed_by ? (profiles.get(g.reviewed_by as string) ?? null) : null,
        })),
        certifications: certRes.rows.map((c) => ({
          ...c,
          signed_at: serializeIso(c.signed_at),
          created_at: serializeIso(c.created_at),
          updated_at: serializeIso(c.updated_at),
          signer: c.signed_by ? (profiles.get(c.signed_by as string) ?? null) : null,
        })),
      };
    },
  );

  // Dorezimi i nje porte G1–G6 nga Leader_Projekti / Mesues_Primar / Admin
  r.post(
    '/api/v1/projects/:projectId/gates/:gateCode/submit',
    {
      schema: {
        tags: ['Project Manual'],
        summary: 'Submit a project gate (G1–G6) sequentially for review',
        params: z.object({
          projectId: z.string().uuid(),
          gateCode: GateCodeSchema,
        }),
        body: z.object({
          deliverable_summary: z.string().min(10).max(4000),
        }),
      },
    },
    async (req) => {
      const client = await db.connect();
      let project: ProjectManualContext;
      let updatedGate: Record<string, unknown>;
      let notifyIds: string[] = [];

      try {
        await client.query('BEGIN');
        project = await loadProjectContext(req.params.projectId, client, true);
        assertManualApplicable(project);

        if (project.club_status === 'archived') {
          throw new AppError(409, 'CLUB_ARCHIVED', 'Ky klub është i arkivuar (read-only).');
        }

        const access = await resolveActorProjectAccess(project, req.user!, client);
        const canSubmit = access.isAdmin || access.isPrimaryTeacher || access.teamRole === 'leader';
        if (!canSubmit) {
          throw new AppError(
            403,
            'FORBIDDEN',
            'Vetëm Leader_Projekti, Mësuesi Primar ose Admin mund të dorëzojnë një portë Gate.',
          );
        }

        await ensureProjectGates(client, project.id);
        const gateDef = getGateDefinition(req.params.gateCode);

        // Kontroll sekuencial strikt: porta e meparshme duhet te jete 'approved'
        if (gateDef.phaseNumber > 1) {
          const prevDef = GATE_DEFINITIONS.find((g) => g.phaseNumber === gateDef.phaseNumber - 1)!;
          const prevRes = await client.query<{ status: string }>(
            `SELECT status FROM club.project_gates WHERE project_id = $1 AND gate_code = $2`,
            [project.id, prevDef.code],
          );
          if (prevRes.rows[0]?.status !== 'approved') {
            throw new AppError(
              409,
              'PREVIOUS_GATE_NOT_APPROVED',
              `Nuk mund të dorëzohet porta ${gateDef.code} përpara se të miratohet porta ${prevDef.code}.`,
            );
          }
        }

        const gRes = await client.query<{ status: string }>(
          `SELECT status FROM club.project_gates WHERE project_id = $1 AND gate_code = $2 FOR UPDATE`,
          [project.id, gateDef.code],
        );
        if (gRes.rows[0]?.status === 'approved') {
          throw new AppError(
            409,
            'GATE_ALREADY_APPROVED',
            `Porta ${gateDef.code} është tashmë e miratuar.`,
          );
        }

        const updRes = await client.query<Record<string, unknown>>(
          `UPDATE club.project_gates
           SET status = 'submitted',
               deliverable_summary = $3,
               submitted_by = $4,
               submitted_at = NOW()
           WHERE project_id = $1 AND gate_code = $2
           RETURNING *`,
          [project.id, gateDef.code, req.body.deliverable_summary.trim(), req.user!.id],
        );
        updatedGate = updRes.rows[0];

        // Njofto mentoret, mesuesin primar (dhe Shef_Departamenti per G3)
        const staffRes = await client.query<{ user_id: string }>(
          `SELECT DISTINCT user_id FROM (
             SELECT user_id FROM club.club_members
              WHERE club_id = $1 AND status = 'active' AND member_role IN ('primary_teacher', 'mentor')
             UNION
             SELECT user_id FROM club.project_members
              WHERE project_id = $2 AND team_role = 'mentor'
           ) t`,
          [project.club_id, project.id],
        );
        notifyIds = staffRes.rows.map((s) => s.user_id);

        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }

      if (req.params.gateCode === 'G3') {
        const deptHeads = await fetchDepartmentHeadOrAdminFallbackIds(project.club_department_id, req.log);
        notifyIds = Array.from(new Set([...notifyIds, ...deptHeads]));
      }

      await dispatchNotification(
        {
          recipientUserIds: notifyIds,
          category: 'project_gate',
          title: `Portë e dorëzuar: ${req.params.gateCode} — ${project.title}`,
          body: `${req.user!.name} dorëzoi portën ${req.params.gateCode} të projektit "${project.title}" për shqyrtim.`,
          payload: { club_id: project.club_id, project_id: project.id, gate_code: req.params.gateCode },
        },
        req.log,
      );
      await emitAuditLog(
        {
          actorId: req.user!.id,
          action: 'project_gate.submitted',
          resourceType: 'project_gate',
          resourceId: String(updatedGate.id),
          metadata: { project_id: project.id, gate_code: req.params.gateCode },
        },
        req.log,
      );

      return {
        gate: {
          ...updatedGate,
          submitted_at: serializeIso(updatedGate.submitted_at),
          reviewed_at: serializeIso(updatedGate.reviewed_at),
          created_at: serializeIso(updatedGate.created_at),
          updated_at: serializeIso(updatedGate.updated_at),
        },
      };
    },
  );

  // Miratimi ose kthimi (needs_revision) i nje porte G1–G6 sipas matrices se roleve dhe formularit
  r.post(
    '/api/v1/projects/:projectId/gates/:gateCode/review',
    {
      schema: {
        tags: ['Project Manual'],
        summary: 'Approve or return (needs_revision) a project gate G1–G6',
        params: z.object({
          projectId: z.string().uuid(),
          gateCode: GateCodeSchema,
        }),
        body: z.object({
          decision: z.enum(['approve', 'needs_revision']),
          review_note: z.string().max(2000).default(''),
        }),
      },
    },
    async (req) => {
      const note = req.body.review_note.trim();
      if (req.body.decision === 'needs_revision' && !note) {
        throw new AppError(
          400,
          'REVIEW_NOTE_REQUIRED',
          'Komenti i shqyrtimit është i detyrueshëm kur porta kthehet për rishikim.',
        );
      }

      const client = await db.connect();
      let project: ProjectManualContext;
      let updatedGate: Record<string, unknown>;
      let teamIds: string[] = [];

      try {
        await client.query('BEGIN');
        project = await loadProjectContext(req.params.projectId, client, true);
        assertManualApplicable(project);

        const isDeptHead = await isDepartmentHeadForUser(project.club_department_id, req.user!, client);
        const rbac = await assertRbac(
          {
            user_id: req.user!.id,
            school_role: req.user!.schoolRole,
            action: 'project.gate_review',
            resource_type: 'project_gate',
            resource_id: project.id,
            club_id: project.club_id,
            club_status: project.club_status,
            is_department_head: isDeptHead,
          },
          req.log,
        );
        assertGateReviewerRole(req.params.gateCode, req.user!.schoolRole, rbac.effective_club_role, isDeptHead);

        await ensureProjectGates(client, project.id);
        const gateDef = getGateDefinition(req.params.gateCode);

        const gRes = await client.query<{ id: string; status: string; submitted_by: string | null }>(
          `SELECT id, status, submitted_by
           FROM club.project_gates
           WHERE project_id = $1 AND gate_code = $2
           FOR UPDATE`,
          [project.id, gateDef.code],
        );
        const currentGate = gRes.rows[0];
        if (currentGate.status !== 'submitted' && !(req.body.decision === 'needs_revision' && currentGate.status === 'approved')) {
          throw new AppError(
            409,
            'INVALID_STATUS_TRANSITION',
            `Vetëm portat në status 'submitted' mund të miratohen (aktual: ${currentGate.status}).`,
          );
        }

        // Separation of Duties: dorezuesi i portes nuk mund ta miratoje vete (pervec Admin)
        if (
          req.body.decision === 'approve' &&
          req.user!.schoolRole !== 'Admin' &&
          currentGate.submitted_by === req.user!.id
        ) {
          throw new AppError(
            403,
            'SELF_APPROVAL_FORBIDDEN',
            'Nuk mund të miratoni një portë Gate që e keni dorëzuar vetë.',
          );
        }

        if (req.body.decision === 'approve') {
          // Kontroll sekuencial strikt
          if (gateDef.phaseNumber > 1) {
            const prevDef = GATE_DEFINITIONS.find((g) => g.phaseNumber === gateDef.phaseNumber - 1)!;
            const prevRes = await client.query<{ status: string }>(
              `SELECT status FROM club.project_gates WHERE project_id = $1 AND gate_code = $2`,
              [project.id, prevDef.code],
            );
            if (prevRes.rows[0]?.status !== 'approved') {
              throw new AppError(
                409,
                'PREVIOUS_GATE_NOT_APPROVED',
                `Porta e mëparshme (${prevDef.code}) nuk është miratuar ende.`,
              );
            }
          }

          // Lidhja e detyrueshme me formularet Alfa (G3), Beta (G5) dhe Release (G6)
          if (gateDef.requiredForm) {
            const formRes = await client.query<{ decision: string }>(
              `SELECT decision FROM club.project_certification_forms
               WHERE project_id = $1 AND form_type = $2`,
              [project.id, gateDef.requiredForm],
            );
            if (formRes.rows[0]?.decision !== 'certified') {
              throw new AppError(
                409,
                'CERTIFICATION_REQUIRED',
                `Kalimi i portës ${gateDef.code} kërkon plotësimin dhe certifikimin e formularit "${gateDef.requiredForm.toUpperCase()}" (decision = 'certified').`,
              );
            }
          }
        } else if (gateDef.phaseNumber < 6) {
          // Mos lejo kthimin e nje porte nese porta pasardhese eshte miratuar tashme
          const nextDef = GATE_DEFINITIONS.find((g) => g.phaseNumber === gateDef.phaseNumber + 1)!;
          const nextRes = await client.query<{ status: string }>(
            `SELECT status FROM club.project_gates WHERE project_id = $1 AND gate_code = $2`,
            [project.id, nextDef.code],
          );
          if (nextRes.rows[0]?.status === 'approved') {
            throw new AppError(
              409,
              'LATER_GATE_ALREADY_APPROVED',
              `Porta ${gateDef.code} nuk mund të kthehet sepse porta pasardhëse (${nextDef.code}) është miratuar tashmë.`,
            );
          }
        }

        const nextStatus = req.body.decision === 'approve' ? 'approved' : 'needs_revision';
        const updRes = await client.query<Record<string, unknown>>(
          `UPDATE club.project_gates
           SET status = $3,
               reviewed_by = $4,
               reviewed_at = NOW(),
               review_note = $5
           WHERE project_id = $1 AND gate_code = $2
           RETURNING *`,
          [project.id, gateDef.code, nextStatus, req.user!.id, note],
        );
        updatedGate = updRes.rows[0];

        // Avanco ose kthe current_phase ne club.projects (deri ne Fazen 7 pas G6)
        const nextPhase =
          req.body.decision === 'approve'
            ? Math.min(7, gateDef.phaseNumber + 1)
            : gateDef.phaseNumber;
        await client.query(
          `UPDATE club.projects SET current_phase = $2 WHERE id = $1`,
          [project.id, nextPhase],
        );

        const memRes = await client.query<{ user_id: string }>(
          `SELECT user_id FROM club.project_members WHERE project_id = $1`,
          [project.id],
        );
        teamIds = memRes.rows.map((m) => m.user_id);

        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }

      await dispatchNotification(
        {
          recipientUserIds: teamIds,
          category: 'project_gate',
          title:
            req.body.decision === 'approve'
              ? `Porta ${req.params.gateCode} u miratua: ${project.title}`
              : `Porta ${req.params.gateCode} kërkon rishikim: ${project.title}`,
          body:
            req.body.decision === 'approve'
              ? `Porta ${req.params.gateCode} u miratua nga ${req.user!.name}.${note ? ` Shënim: ${note}` : ''}`
              : `Porta ${req.params.gateCode} u kthye për rishikim. Komenti: ${note}`,
          payload: { club_id: project.club_id, project_id: project.id, gate_code: req.params.gateCode },
        },
        req.log,
      );
      await emitAuditLog(
        {
          actorId: req.user!.id,
          action: req.body.decision === 'approve' ? 'project_gate.approved' : 'project_gate.needs_revision',
          resourceType: 'project_gate',
          resourceId: String(updatedGate.id),
          metadata: { project_id: project.id, gate_code: req.params.gateCode, note },
        },
        req.log,
      );

      return {
        gate: {
          ...updatedGate,
          submitted_at: serializeIso(updatedGate.submitted_at),
          reviewed_at: serializeIso(updatedGate.reviewed_at),
          created_at: serializeIso(updatedGate.created_at),
          updated_at: serializeIso(updatedGate.updated_at),
        },
      };
    },
  );

  // ===========================================================================
  // 2. FORMULARËT DIGJITALË TË CERTIFIKIMIT (Alfa – Beta – Release — Kreu V)
  // ===========================================================================
  r.get(
    '/api/v1/projects/:projectId/certifications',
    {
      schema: {
        tags: ['Project Manual'],
        summary: 'Get Alfa, Beta, and Release certification forms for a project',
        params: z.object({ projectId: z.string().uuid() }),
      },
    },
    async (req) => {
      const project = await loadProjectContext(req.params.projectId);
      await assertCanReadProjectManual(project, req.user!);
      const { rows } = await db.query<Record<string, unknown>>(
        `SELECT * FROM club.project_certification_forms WHERE project_id = $1 ORDER BY form_type ASC`,
        [project.id],
      );
      const profiles = await fetchUsersBatch(
        rows.map((r) => r.signed_by as string),
        req.log,
      );
      return {
        certifications: rows.map((c) => ({
          ...c,
          signed_at: serializeIso(c.signed_at),
          created_at: serializeIso(c.created_at),
          updated_at: serializeIso(c.updated_at),
          signer: profiles.get(c.signed_by as string) ?? null,
        })),
      };
    },
  );

  r.put(
    '/api/v1/projects/:projectId/certifications/:formType',
    {
      schema: {
        tags: ['Project Manual'],
        summary: 'Sign or update an Alfa (G3), Beta (G5), or Release (G6) certification form',
        params: z.object({
          projectId: z.string().uuid(),
          formType: CertificationFormTypeSchema,
        }),
        body: z.object({
          submission_id: z.string().uuid().nullable().optional(),
          criteria_responses: z.record(z.unknown()).default({}),
          technical_risk: z.string().max(4000).default(''),
          stability_status: z.string().max(64).default(''),
          measurable_performance: z.string().max(4000).default(''),
          smart_fulfillment: z.string().max(4000).default(''),
          mentor_comments: z.string().max(4000).default(''),
          decision: CertificationDecisionSchema,
        }),
      },
    },
    async (req) => {
      const client = await db.connect();
      let project: ProjectManualContext;
      let savedForm: Record<string, unknown>;
      let teamIds: string[] = [];

      try {
        await client.query('BEGIN');
        project = await loadProjectContext(req.params.projectId, client, true);
        assertManualApplicable(project);

        const isDeptHead = await isDepartmentHeadForUser(project.club_department_id, req.user!, client);
        const rbac = await assertRbac(
          {
            user_id: req.user!.id,
            school_role: req.user!.schoolRole,
            action: 'project.gate_review',
            resource_type: 'project_gate',
            resource_id: project.id,
            club_id: project.club_id,
            club_status: project.club_status,
            is_department_head: isDeptHead,
          },
          req.log,
        );
        const linkedGate = formTypeToGateCode(req.params.formType);
        assertGateReviewerRole(linkedGate, req.user!.schoolRole, rbac.effective_club_role, isDeptHead);

        // Mos lejo ndryshimin e formularit nese porta pasardhese eshte miratuar tashme
        const gateDef = getGateDefinition(linkedGate);
        if (gateDef.phaseNumber < 6) {
          const nextDef = GATE_DEFINITIONS.find((g) => g.phaseNumber === gateDef.phaseNumber + 1)!;
          const nextRes = await client.query<{ status: string }>(
            `SELECT status FROM club.project_gates WHERE project_id = $1 AND gate_code = $2`,
            [project.id, nextDef.code],
          );
          if (nextRes.rows[0]?.status === 'approved') {
            throw new AppError(
              409,
              'LATER_GATE_ALREADY_APPROVED',
              `Formulari ${req.params.formType.toUpperCase()} nuk mund të ndryshohet sepse porta ${nextDef.code} është miratuar.`,
            );
          }
        }

        // Nese lidhet me nje dorezim, verifiko qe i perket ketij projekti
        if (req.body.submission_id) {
          const subRes = await client.query(
            `SELECT 1 FROM club.project_submissions WHERE id = $1 AND project_id = $2`,
            [req.body.submission_id, project.id],
          );
          if (subRes.rows.length === 0) {
            throw new AppError(400, 'INVALID_SUBMISSION_REF', 'Dorëzimi i zgjedhur nuk i përket këtij projekti.');
          }
        }

        const { rows } = await client.query<Record<string, unknown>>(
          `INSERT INTO club.project_certification_forms
             (project_id, form_type, submission_id, criteria_responses,
              technical_risk, stability_status, measurable_performance,
              smart_fulfillment, mentor_comments, decision, signed_by, signed_at)
           VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8, $9, $10, $11, NOW())
           ON CONFLICT (project_id, form_type) DO UPDATE
           SET submission_id = EXCLUDED.submission_id,
               criteria_responses = EXCLUDED.criteria_responses,
               technical_risk = EXCLUDED.technical_risk,
               stability_status = EXCLUDED.stability_status,
               measurable_performance = EXCLUDED.measurable_performance,
               smart_fulfillment = EXCLUDED.smart_fulfillment,
               mentor_comments = EXCLUDED.mentor_comments,
               decision = EXCLUDED.decision,
               signed_by = EXCLUDED.signed_by,
               signed_at = NOW()
           RETURNING *`,
          [
            project.id,
            req.params.formType,
            req.body.submission_id ?? null,
            JSON.stringify(req.body.criteria_responses ?? {}),
            req.body.technical_risk.trim(),
            req.body.stability_status.trim(),
            req.body.measurable_performance.trim(),
            req.body.smart_fulfillment.trim(),
            req.body.mentor_comments.trim(),
            req.body.decision,
            req.user!.id,
          ],
        );
        savedForm = rows[0];

        const memRes = await client.query<{ user_id: string }>(
          `SELECT user_id FROM club.project_members WHERE project_id = $1`,
          [project.id],
        );
        teamIds = memRes.rows.map((m) => m.user_id);

        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }

      await dispatchNotification(
        {
          recipientUserIds: teamIds,
          category: 'project_gate',
          title: `Certifikimi ${req.params.formType.toUpperCase()}: ${project.title}`,
          body: `${req.user!.name} nënshkroi formularin ${req.params.formType.toUpperCase()} me vendimin "${req.body.decision}".`,
          payload: { club_id: project.club_id, project_id: project.id, form_type: req.params.formType },
        },
        req.log,
      );
      await emitAuditLog(
        {
          actorId: req.user!.id,
          action: 'project_certification.signed',
          resourceType: 'project_gate',
          resourceId: String(savedForm.id),
          metadata: {
            project_id: project.id,
            form_type: req.params.formType,
            decision: req.body.decision,
          },
        },
        req.log,
      );

      return {
        certification: {
          ...savedForm,
          signed_at: serializeIso(savedForm.signed_at),
          created_at: serializeIso(savedForm.created_at),
          updated_at: serializeIso(savedForm.updated_at),
        },
      };
    },
  );

  // ===========================================================================
  // 3. KAPITULLI INDIVIDUAL 3+n & DEKLARATA E AUTORËSISË (Kreu III)
  // ===========================================================================
  r.get(
    '/api/v1/projects/:projectId/chapters',
    {
      schema: {
        tags: ['Project Manual'],
        summary: 'List individual 3+n chapters (peers see submitted/verified; staff sees all)',
        params: z.object({ projectId: z.string().uuid() }),
      },
    },
    async (req) => {
      const project = await loadProjectContext(req.params.projectId);
      const access = await assertCanReadProjectManual(project, req.user!);

      const params: unknown[] = [project.id];
      let filterSql = '';
      if (!access.isStaffViewer) {
        params.push(req.user!.id);
        filterSql = `AND (ch.user_id = $2::uuid OR ch.status IN ('submitted', 'verified'))`;
      }

      const [chapRes, studentsRes] = await Promise.all([
        db.query<Record<string, unknown>>(
          `SELECT ch.* FROM club.project_individual_chapters ch
           WHERE ch.project_id = $1 ${filterSql}
           ORDER BY ch.submitted_at DESC NULLS LAST, ch.updated_at DESC`,
          params,
        ),
        db.query<{ user_id: string; team_role: string }>(
          `SELECT user_id, team_role FROM club.project_members
           WHERE project_id = $1 AND team_role IN ('leader', 'member')`,
          [project.id],
        ),
      ]);

      const userIds = [
        ...chapRes.rows.flatMap((c) => [c.user_id as string, c.verified_by as string | null]),
        ...studentsRes.rows.map((s) => s.user_id),
      ].filter((id): id is string => Boolean(id));
      const profiles = await fetchUsersBatch(userIds, req.log);

      const submittedSet = new Set(
        chapRes.rows
          .filter((c) => c.status === 'submitted' || c.status === 'verified')
          .map((c) => c.user_id as string),
      );

      return {
        manual_applicable: project.project_tier === 'hard' || project.project_tier === 'legendary',
        chapters: chapRes.rows.map((c) => ({
          ...c,
          authorship_accepted_at: serializeIso(c.authorship_accepted_at),
          submitted_at: serializeIso(c.submitted_at),
          verified_at: serializeIso(c.verified_at),
          created_at: serializeIso(c.created_at),
          updated_at: serializeIso(c.updated_at),
          student: profiles.get(c.user_id as string) ?? null,
          verifier: c.verified_by ? (profiles.get(c.verified_by as string) ?? null) : null,
        })),
        team_completion: studentsRes.rows.map((s) => ({
          user_id: s.user_id,
          team_role: s.team_role,
          student: profiles.get(s.user_id) ?? null,
          has_submitted: submittedSet.has(s.user_id),
        })),
      };
    },
  );

  // Ruajtje draft e kapitullit individual 3+n te vet nxenesit
  r.put(
    '/api/v1/projects/:projectId/chapters/me',
    {
      schema: {
        tags: ['Project Manual'],
        summary: 'Save draft of the current student own 3+n individual chapter',
        params: z.object({ projectId: z.string().uuid() }),
        body: z.object({
          role_and_responsibilities: z.string().max(4000).default(''),
          personal_objectives: z.string().max(4000).default(''),
          theoretical_basis: z.string().max(8000).default(''),
          practical_implementation: z.string().max(12000).default(''),
          steps_documentation: z.string().max(8000).default(''),
          problems_and_solutions: z.string().max(8000).default(''),
          testing_notes: z.string().max(6000).default(''),
          system_integration: z.string().max(6000).default(''),
          measurable_contributions: z.string().max(6000).default(''),
          external_contributions: z.string().max(4000).default(''),
          apa_references: z.string().max(6000).default(''),
          authorship_declaration_accepted: z.boolean().default(false),
        }),
      },
    },
    async (req) => {
      const project = await loadProjectContext(req.params.projectId);
      assertManualApplicable(project);
      if (project.club_status === 'archived') {
        throw new AppError(409, 'CLUB_ARCHIVED', 'Ky klub është i arkivuar (read-only).');
      }

      const access = await resolveActorProjectAccess(project, req.user!);
      if (!access.isTeamStudent) {
        throw new AppError(
          403,
          'ONLY_TEAM_STUDENTS',
          'Vetëm anëtarët nxënës të ekipit mund të plotësojnë Kapitullin Individual 3+n.',
        );
      }

      const existing = await db.query<{ status: string }>(
        `SELECT status FROM club.project_individual_chapters WHERE project_id = $1 AND user_id = $2`,
        [project.id, req.user!.id],
      );
      if (existing.rows[0]?.status === 'verified') {
        throw new AppError(
          409,
          'CHAPTER_LOCKED',
          'Kapitulli juaj individual është verifikuar tashmë nga mentori dhe nuk mund të modifikohet.',
        );
      }

      const { rows } = await db.query<Record<string, unknown>>(
        `INSERT INTO club.project_individual_chapters
           (project_id, user_id, role_and_responsibilities, personal_objectives,
            theoretical_basis, practical_implementation, steps_documentation,
            problems_and_solutions, testing_notes, system_integration,
            measurable_contributions, external_contributions, apa_references,
            authorship_declaration_accepted, authorship_accepted_at, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14,
                 CASE WHEN $14 THEN NOW() ELSE NULL END, 'draft')
         ON CONFLICT (project_id, user_id) DO UPDATE
         SET role_and_responsibilities = EXCLUDED.role_and_responsibilities,
             personal_objectives = EXCLUDED.personal_objectives,
             theoretical_basis = EXCLUDED.theoretical_basis,
             practical_implementation = EXCLUDED.practical_implementation,
             steps_documentation = EXCLUDED.steps_documentation,
             problems_and_solutions = EXCLUDED.problems_and_solutions,
             testing_notes = EXCLUDED.testing_notes,
             system_integration = EXCLUDED.system_integration,
             measurable_contributions = EXCLUDED.measurable_contributions,
             external_contributions = EXCLUDED.external_contributions,
             apa_references = EXCLUDED.apa_references,
             authorship_declaration_accepted = EXCLUDED.authorship_declaration_accepted,
             authorship_accepted_at = CASE
               WHEN EXCLUDED.authorship_declaration_accepted
                 THEN COALESCE(club.project_individual_chapters.authorship_accepted_at, NOW())
               ELSE NULL
             END,
             status = 'draft'
         RETURNING *`,
        [
          project.id,
          req.user!.id,
          req.body.role_and_responsibilities.trim(),
          req.body.personal_objectives.trim(),
          req.body.theoretical_basis.trim(),
          req.body.practical_implementation.trim(),
          req.body.steps_documentation.trim(),
          req.body.problems_and_solutions.trim(),
          req.body.testing_notes.trim(),
          req.body.system_integration.trim(),
          req.body.measurable_contributions.trim(),
          req.body.external_contributions.trim(),
          req.body.apa_references.trim(),
          req.body.authorship_declaration_accepted,
        ],
      );
      const ch = rows[0];
      return {
        chapter: {
          ...ch,
          authorship_accepted_at: serializeIso(ch.authorship_accepted_at),
          submitted_at: serializeIso(ch.submitted_at),
          verified_at: serializeIso(ch.verified_at),
          created_at: serializeIso(ch.created_at),
          updated_at: serializeIso(ch.updated_at),
        },
      };
    },
  );

  // Dorezimi zyrtar i Kapitullit Individual 3+n (kerkon Deklaraten e Autoresise)
  r.post(
    '/api/v1/projects/:projectId/chapters/me/submit',
    {
      schema: {
        tags: ['Project Manual'],
        summary: 'Submit student individual 3+n chapter (requires accepted authorship declaration)',
        params: z.object({ projectId: z.string().uuid() }),
      },
    },
    async (req) => {
      const project = await loadProjectContext(req.params.projectId);
      assertManualApplicable(project);
      if (project.club_status === 'archived') {
        throw new AppError(409, 'CLUB_ARCHIVED', 'Ky klub është i arkivuar (read-only).');
      }
      const access = await resolveActorProjectAccess(project, req.user!);
      if (!access.isTeamStudent) {
        throw new AppError(403, 'ONLY_TEAM_STUDENTS', 'Vetëm nxënësit e ekipit mund të dorëzojnë kapitullin individual.');
      }

      const existingRes = await db.query<{
        status: string;
        role_and_responsibilities: string;
        practical_implementation: string;
        measurable_contributions: string;
        authorship_declaration_accepted: boolean;
      }>(
        `SELECT status, role_and_responsibilities, practical_implementation,
                measurable_contributions, authorship_declaration_accepted
         FROM club.project_individual_chapters
         WHERE project_id = $1 AND user_id = $2`,
        [project.id, req.user!.id],
      );
      if (existingRes.rows.length === 0) {
        throw new AppError(404, 'CHAPTER_NOT_FOUND', 'Ruani fillimisht draftin e Kapitullit Individual 3+n.');
      }
      const ch = existingRes.rows[0];
      if (ch.status === 'verified') {
        throw new AppError(409, 'CHAPTER_LOCKED', 'Kapitulli është verifikuar tashmë.');
      }
      if (!ch.authorship_declaration_accepted) {
        throw new AppError(
          422,
          'AUTHORSHIP_DECLARATION_REQUIRED',
          'Duhet të pranoni Deklaratën e Autorësisë përpara dorëzimit të kapitullit individual.',
        );
      }
      if (
        !ch.role_and_responsibilities.trim() ||
        !ch.practical_implementation.trim() ||
        !ch.measurable_contributions.trim()
      ) {
        throw new AppError(
          422,
          'CHAPTER_INCOMPLETE',
          'Plotësoni të paktën seksionet: Roli & Përgjegjësitë, Implementimi Praktik dhe Kontributet e Matshme.',
        );
      }

      const { rows } = await db.query<Record<string, unknown>>(
        `UPDATE club.project_individual_chapters
         SET status = 'submitted',
             submitted_at = NOW(),
             authorship_accepted_at = COALESCE(authorship_accepted_at, NOW())
         WHERE project_id = $1 AND user_id = $2
         RETURNING *`,
        [project.id, req.user!.id],
      );

      const mentorsRes = await db.query<{ user_id: string }>(
        `SELECT DISTINCT user_id FROM (
           SELECT user_id FROM club.project_members WHERE project_id = $1 AND team_role = 'mentor'
           UNION
           SELECT user_id FROM club.club_members WHERE club_id = $2 AND status = 'active' AND member_role = 'primary_teacher'
         ) t`,
        [project.id, project.club_id],
      );
      await dispatchNotification(
        {
          recipientUserIds: mentorsRes.rows.map((m) => m.user_id),
          category: 'project_gate',
          title: `Kapitull Individual 3+n i dorëzuar: ${project.title}`,
          body: `${req.user!.name} dorëzoi Kapitullin Individual 3+n për projektin "${project.title}".`,
          payload: { club_id: project.club_id, project_id: project.id, student_id: req.user!.id },
        },
        req.log,
      );

      return {
        chapter: {
          ...rows[0],
          authorship_accepted_at: serializeIso(rows[0].authorship_accepted_at),
          submitted_at: serializeIso(rows[0].submitted_at),
          verified_at: serializeIso(rows[0].verified_at),
          created_at: serializeIso(rows[0].created_at),
          updated_at: serializeIso(rows[0].updated_at),
        },
      };
    },
  );

  // Verifikimi ose kthimi i kapitullit individual nga Mesues_Mentor / Mesues_Primar / Admin
  r.post(
    '/api/v1/projects/:projectId/chapters/:userId/review',
    {
      schema: {
        tags: ['Project Manual'],
        summary: 'Verify or return a student 3+n individual chapter',
        params: z.object({ projectId: z.string().uuid(), userId: z.string().uuid() }),
        body: z.object({
          decision: z.enum(['verify', 'return']),
          mentor_feedback: z.string().max(2000).default(''),
        }),
      },
    },
    async (req) => {
      const fb = req.body.mentor_feedback.trim();
      if (req.body.decision === 'return' && !fb) {
        throw new AppError(400, 'REVIEW_NOTE_REQUIRED', 'Komentet janë të detyrueshme kur kapitulli kthehet për rishikim.');
      }
      const project = await loadProjectContext(req.params.projectId);
      assertManualApplicable(project);

      const isDeptHead = await isDepartmentHeadForUser(project.club_department_id, req.user!);
      const rbac = await assertRbac(
        {
          user_id: req.user!.id,
          school_role: req.user!.schoolRole,
          action: 'project.gate_review',
          resource_type: 'project_gate',
          resource_id: project.id,
          club_id: project.club_id,
          club_status: project.club_status,
          is_department_head: isDeptHead,
        },
        req.log,
      );
      if (
        req.user!.schoolRole !== 'Admin' &&
        rbac.effective_club_role !== 'Mesues_Primar' &&
        rbac.effective_club_role !== 'Mesues_Mentor'
      ) {
        throw new AppError(403, 'FORBIDDEN', 'Vetëm Mësuesi Mentor, Mësuesi Primar ose Admin mund të verifikojnë kapitujt 3+n.');
      }

      const nextStatus = req.body.decision === 'verify' ? 'verified' : 'draft';
      const { rows } = await db.query<Record<string, unknown>>(
        `UPDATE club.project_individual_chapters
         SET status = $3,
             mentor_feedback = $4,
             verified_by = CASE WHEN $3 = 'verified' THEN $5::uuid ELSE NULL END,
             verified_at = CASE WHEN $3 = 'verified' THEN NOW() ELSE NULL END
         WHERE project_id = $1 AND user_id = $2 AND status IN ('submitted', 'verified')
         RETURNING *`,
        [project.id, req.params.userId, nextStatus, fb, req.user!.id],
      );
      if (rows.length === 0) {
        throw new AppError(404, 'CHAPTER_NOT_SUBMITTED', 'Kapitulli individual nuk është dorëzuar ende.');
      }

      await dispatchNotification(
        {
          recipientUserIds: [req.params.userId],
          category: 'project_gate',
          title:
            req.body.decision === 'verify'
              ? `Kapitulli 3+n u verifikua: ${project.title}`
              : `Kapitulli 3+n u kthye për rishikim: ${project.title}`,
          body: fb || `Vendimi i mentorit: ${req.body.decision}.`,
          payload: { club_id: project.club_id, project_id: project.id },
        },
        req.log,
      );

      return {
        chapter: {
          ...rows[0],
          authorship_accepted_at: serializeIso(rows[0].authorship_accepted_at),
          submitted_at: serializeIso(rows[0].submitted_at),
          verified_at: serializeIso(rows[0].verified_at),
          created_at: serializeIso(rows[0].created_at),
          updated_at: serializeIso(rows[0].updated_at),
        },
      };
    },
  );

  // ===========================================================================
  // 4. REGJISTRI JAVOR "DI – BËN – REKLAMON" (Kreu II)
  // ===========================================================================
  r.get(
    '/api/v1/projects/:projectId/weekly-logs',
    {
      schema: {
        tags: ['Project Manual'],
        summary: 'List weekly progress logs (Di – Bën – Reklamon)',
        params: z.object({ projectId: z.string().uuid() }),
      },
    },
    async (req) => {
      const project = await loadProjectContext(req.params.projectId);
      await assertCanReadProjectManual(project, req.user!);

      const { rows } = await db.query<Record<string, unknown>>(
        `SELECT * FROM club.project_weekly_logs
         WHERE project_id = $1
         ORDER BY week_number DESC, created_at DESC`,
        [project.id],
      );
      const profiles = await fetchUsersBatch(
        rows.flatMap((l) => [l.user_id as string, l.verified_by as string | null]).filter((id): id is string => Boolean(id)),
        req.log,
      );
      return {
        logs: rows.map((l) => ({
          ...l,
          verified_at: serializeIso(l.verified_at),
          created_at: serializeIso(l.created_at),
          updated_at: serializeIso(l.updated_at),
          student: profiles.get(l.user_id as string) ?? null,
          verifier: l.verified_by ? (profiles.get(l.verified_by as string) ?? null) : null,
        })),
      };
    },
  );

  r.put(
    '/api/v1/projects/:projectId/weekly-logs/:weekNumber',
    {
      schema: {
        tags: ['Project Manual'],
        summary: 'Upsert current student weekly Di–Bën–Reklamon log',
        params: z.object({
          projectId: z.string().uuid(),
          weekNumber: z.coerce.number().int().min(1).max(52),
        }),
        body: z.object({
          di_theory: z.string().min(2).max(4000),
          ben_practice: z.string().min(2).max(4000),
          reklamon_demo: z.string().min(2).max(4000),
          blockers: z.string().max(2000).default(''),
        }),
      },
    },
    async (req) => {
      const project = await loadProjectContext(req.params.projectId);
      assertManualApplicable(project);
      if (project.club_status === 'archived') {
        throw new AppError(409, 'CLUB_ARCHIVED', 'Ky klub është i arkivuar (read-only).');
      }
      const access = await resolveActorProjectAccess(project, req.user!);
      if (!access.isTeamStudent) {
        throw new AppError(403, 'ONLY_TEAM_STUDENTS', 'Vetëm nxënësit e ekipit mund të plotësojnë regjistrin javor.');
      }

      const existing = await db.query<{ verified_at: string | null }>(
        `SELECT verified_at FROM club.project_weekly_logs
         WHERE project_id = $1 AND user_id = $2 AND week_number = $3`,
        [project.id, req.user!.id, req.params.weekNumber],
      );
      if (existing.rows[0]?.verified_at) {
        throw new AppError(409, 'WEEKLY_LOG_LOCKED', 'Ky regjistër javor është verifikuar tashmë nga mentori.');
      }

      const { rows } = await db.query<Record<string, unknown>>(
        `INSERT INTO club.project_weekly_logs
           (project_id, user_id, week_number, di_theory, ben_practice, reklamon_demo, blockers)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (project_id, user_id, week_number) DO UPDATE
         SET di_theory = EXCLUDED.di_theory,
             ben_practice = EXCLUDED.ben_practice,
             reklamon_demo = EXCLUDED.reklamon_demo,
             blockers = EXCLUDED.blockers
         RETURNING *`,
        [
          project.id,
          req.user!.id,
          req.params.weekNumber,
          req.body.di_theory.trim(),
          req.body.ben_practice.trim(),
          req.body.reklamon_demo.trim(),
          req.body.blockers.trim(),
        ],
      );
      return {
        log: {
          ...rows[0],
          verified_at: serializeIso(rows[0].verified_at),
          created_at: serializeIso(rows[0].created_at),
          updated_at: serializeIso(rows[0].updated_at),
        },
      };
    },
  );

  r.post(
    '/api/v1/projects/:projectId/weekly-logs/:logId/verify',
    {
      schema: {
        tags: ['Project Manual'],
        summary: 'Mentor verification of a weekly Di–Bën–Reklamon log entry',
        params: z.object({ projectId: z.string().uuid(), logId: z.string().uuid() }),
        body: z.object({
          mentor_note: z.string().max(2000).default(''),
        }),
      },
    },
    async (req) => {
      const project = await loadProjectContext(req.params.projectId);
      assertManualApplicable(project);

      const isDeptHead = await isDepartmentHeadForUser(project.club_department_id, req.user!);
      const rbac = await assertRbac(
        {
          user_id: req.user!.id,
          school_role: req.user!.schoolRole,
          action: 'project.gate_review',
          resource_type: 'project_gate',
          resource_id: project.id,
          club_id: project.club_id,
          club_status: project.club_status,
          is_department_head: isDeptHead,
        },
        req.log,
      );
      if (
        req.user!.schoolRole !== 'Admin' &&
        rbac.effective_club_role !== 'Mesues_Primar' &&
        rbac.effective_club_role !== 'Mesues_Mentor'
      ) {
        throw new AppError(403, 'FORBIDDEN', 'Vetëm Mësuesi Mentor, Mësuesi Primar ose Admin mund të verifikojnë regjistrin javor.');
      }

      const { rows } = await db.query<Record<string, unknown>>(
        `UPDATE club.project_weekly_logs
         SET mentor_note = $3,
             verified_by = $4,
             verified_at = NOW()
         WHERE id = $1 AND project_id = $2
         RETURNING *`,
        [req.params.logId, project.id, req.body.mentor_note.trim(), req.user!.id],
      );
      if (rows.length === 0) {
        throw new AppError(404, 'WEEKLY_LOG_NOT_FOUND', 'Regjistri javor nuk u gjet.');
      }
      return {
        log: {
          ...rows[0],
          verified_at: serializeIso(rows[0].verified_at),
          created_at: serializeIso(rows[0].created_at),
          updated_at: serializeIso(rows[0].updated_at),
        },
      };
    },
  );

  // ===========================================================================
  // 5. KOMISIONI VLERËSUES & VLERËSIMI I DYFISHTË A+B (Kreu IV)
  // ===========================================================================
  r.get(
    '/api/v1/projects/:projectId/commission',
    {
      schema: {
        tags: ['Project Manual'],
        summary: 'Get evaluation commission members, scores, and computed averages',
        params: z.object({ projectId: z.string().uuid() }),
      },
    },
    async (req) => {
      const project = await loadProjectContext(req.params.projectId);
      const access = await assertCanReadProjectManual(project, req.user!);

      const [membersRes, scoresRes, studentsRes] = await Promise.all([
        db.query<{
          project_id: string;
          user_id: string;
          commission_role: 'chair' | 'member';
          assigned_by: string;
          assigned_at: string;
        }>(
          `SELECT * FROM club.project_commission_members
           WHERE project_id = $1
           ORDER BY CASE commission_role WHEN 'chair' THEN 1 ELSE 2 END, assigned_at ASC`,
          [project.id],
        ),
        db.query<Record<string, unknown>>(
          `SELECT * FROM club.project_commission_scores
           WHERE project_id = $1
           ORDER BY score_scope ASC, created_at ASC`,
          [project.id],
        ),
        db.query<{ user_id: string; team_role: string }>(
          `SELECT user_id, team_role FROM club.project_members
           WHERE project_id = $1 AND team_role IN ('leader', 'member')`,
          [project.id],
        ),
      ]);

      const isFinalized = Boolean(project.commission_finalized_at);
      // Nxenesit nuk shohin notat e paperfunduara dhe as notat individuale te shokeve te ekipit
      const visibleScores = access.isStaffViewer
        ? scoresRes.rows
        : isFinalized
          ? scoresRes.rows.filter(
              (s) =>
                s.score_scope === 'project' ||
                (s.score_scope === 'individual' && s.target_user_id === req.user!.id),
            )
          : [];

      const averages = computeCommissionAverages(visibleScores as never);

      const userIds = [
        ...membersRes.rows.map((m) => m.user_id),
        ...studentsRes.rows.map((s) => s.user_id),
        ...visibleScores.map((s) => s.evaluator_id as string),
        ...(project.commission_finalized_by ? [project.commission_finalized_by] : []),
      ];
      const profiles = await fetchUsersBatch(userIds, req.log);

      return {
        finalized: isFinalized,
        finalized_at: serializeIso(project.commission_finalized_at),
        finalized_by: project.commission_finalized_by
          ? (profiles.get(project.commission_finalized_by) ?? null)
          : null,
        final_project_score:
          project.commission_final_project_score !== null
            ? Number(project.commission_final_project_score)
            : null,
        final_project_grade: project.commission_final_project_grade,
        final_note: project.commission_final_note,
        members: membersRes.rows.map((m) => ({
          ...m,
          assigned_at: serializeIso(m.assigned_at),
          user: profiles.get(m.user_id) ?? null,
        })),
        students: studentsRes.rows.map((s) => ({
          user_id: s.user_id,
          team_role: s.team_role,
          user: profiles.get(s.user_id) ?? null,
          average: averages.individualAverages[s.user_id] ?? null,
        })),
        scores: visibleScores.map((s) => ({
          ...s,
          technical_quality: s.technical_quality !== null ? Number(s.technical_quality) : null,
          functionality_score: s.functionality_score !== null ? Number(s.functionality_score) : null,
          integration_score: s.integration_score !== null ? Number(s.integration_score) : null,
          documentation_score: s.documentation_score !== null ? Number(s.documentation_score) : null,
          personal_contribution: s.personal_contribution !== null ? Number(s.personal_contribution) : null,
          technical_depth: s.technical_depth !== null ? Number(s.technical_depth) : null,
          problem_solving: s.problem_solving !== null ? Number(s.problem_solving) : null,
          presentation_score: s.presentation_score !== null ? Number(s.presentation_score) : null,
          total_score: Number(s.total_score),
          created_at: serializeIso(s.created_at),
          updated_at: serializeIso(s.updated_at),
          evaluator: profiles.get(s.evaluator_id as string) ?? null,
        })),
        project_average: isFinalized || access.isStaffViewer ? averages.projectAverage : null,
        individual_averages:
          isFinalized || access.isStaffViewer ? averages.individualAverages : {},
      };
    },
  );

  // Caktimi i anetareve te Komisionit Vleresues (min. 2 anetare staf, ekzakt 1 chair)
  r.put(
    '/api/v1/projects/:projectId/commission/members',
    {
      schema: {
        tags: ['Project Manual'],
        summary: 'Assign project evaluation commission members (min 2 staff, exactly 1 chair)',
        params: z.object({ projectId: z.string().uuid() }),
        body: z.object({
          members: z
            .array(
              z.object({
                user_id: z.string().uuid(),
                commission_role: CommissionRoleSchema,
              }),
            )
            .min(2)
            .max(9),
        }),
      },
    },
    async (req) => {
      const project = await loadProjectContext(req.params.projectId);
      assertManualApplicable(project);

      await assertRbac(
        {
          user_id: req.user!.id,
          school_role: req.user!.schoolRole,
          action: 'project.commission_manage',
          resource_type: 'project_commission',
          resource_id: project.id,
          club_id: project.club_id,
          club_status: project.club_status,
          is_department_head: await isDepartmentHeadForUser(project.club_department_id, req.user!),
        },
        req.log,
      );

      if (project.commission_finalized_at && req.user!.schoolRole !== 'Admin') {
        throw new AppError(
          409,
          'COMMISSION_ALREADY_FINALIZED',
          'Procesverbali i Komisionit është mbyllur dhe përbërja nuk mund të ndryshohet.',
        );
      }

      const uniqueIds = new Set(req.body.members.map((m) => m.user_id));
      if (uniqueIds.size !== req.body.members.length) {
        throw new AppError(422, 'DUPLICATE_COMMISSION_MEMBER', 'Përdoruesit e Komisionit duhet të jenë unikë.');
      }
      const chairs = req.body.members.filter((m) => m.commission_role === 'chair');
      if (chairs.length !== 1) {
        throw new AppError(422, 'COMMISSION_CHAIR_REQUIRED', 'Komisioni duhet të ketë saktësisht 1 Kryetar (chair).');
      }

      // Verifiko ne authC qe te gjithe jane staf aktiv ekzistues (pa rol te 11-te ne AD)
      for (const m of req.body.members) {
        const profile = await fetchUserByIdStrict(m.user_id, req.log);
        if (!profile || !profile.is_active) {
          throw new AppError(422, 'INVALID_COMMISSION_MEMBER', 'Të gjithë anëtarët e Komisionit duhet të jenë llogari aktive.');
        }
        if (!CLUB_TEACHER_ELIGIBLE_ROLES.has(profile.school_role)) {
          throw new AppError(
            422,
            'INVALID_COMMISSION_MEMBER',
            `Përdoruesi "${profile.username}" nuk është staf i autorizuar për Komisionin Vlerësues.`,
          );
        }
      }

      const client = await db.connect();
      try {
        await client.query('BEGIN');
        await client.query(`DELETE FROM club.project_commission_members WHERE project_id = $1`, [project.id]);
        for (const m of req.body.members) {
          await client.query(
            `INSERT INTO club.project_commission_members (project_id, user_id, commission_role, assigned_by)
             VALUES ($1, $2, $3, $4)`,
            [project.id, m.user_id, m.commission_role, req.user!.id],
          );
        }
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }

      await dispatchNotification(
        {
          recipientUserIds: req.body.members.map((m) => m.user_id),
          category: 'commission_evaluation',
          title: `Caktim në Komisionin Vlerësues: ${project.title}`,
          body: `Ju jeni caktuar në Komisionin Vlerësues për projektin "${project.title}" (${project.club_name}).`,
          payload: { club_id: project.club_id, project_id: project.id },
        },
        req.log,
      );
      await emitAuditLog(
        {
          actorId: req.user!.id,
          action: 'project_commission.members_updated',
          resourceType: 'project_commission',
          resourceId: project.id,
          metadata: { club_id: project.club_id, member_count: req.body.members.length },
        },
        req.log,
      );

      return { ok: true, member_count: req.body.members.length };
    },
  );

  // Vleresimi i Komponentit A (Projekti — 0-100 pike / nota 4-10) — Perjashtim nga Archived Guard!
  r.put(
    '/api/v1/projects/:projectId/commission/scores/project',
    {
      schema: {
        tags: ['Project Manual'],
        summary: 'Submit or update Komponenti A (project) score as assigned commission member',
        params: z.object({ projectId: z.string().uuid() }),
        body: z.object({
          technical_quality: z.number().min(0).max(100),
          functionality_score: z.number().min(0).max(100),
          integration_score: z.number().min(0).max(100),
          documentation_score: z.number().min(0).max(100),
          comments: z.string().max(4000).default(''),
        }),
      },
    },
    async (req) => {
      const project = await loadProjectContext(req.params.projectId);
      assertManualApplicable(project);

      // Kontroll strikt i caktimit real ne Komision + RBAC global (lejon staf jashte klubit & Archived Guard exception)
      const commRes = await db.query<{ commission_role: 'chair' | 'member' }>(
        `SELECT commission_role FROM club.project_commission_members
         WHERE project_id = $1 AND user_id = $2`,
        [project.id, req.user!.id],
      );
      if (commRes.rows.length === 0) {
        throw new AppError(403, 'NOT_COMMISSION_MEMBER', 'Nuk jeni anëtar i caktuar i Komisionit Vlerësues për këtë projekt.');
      }
      await assertRbac(
        {
          user_id: req.user!.id,
          school_role: req.user!.schoolRole,
          action: 'project.commission_evaluate',
          resource_type: 'project_commission',
          resource_id: project.id,
          club_id: null,
          club_status: project.club_status,
        },
        req.log,
      );

      if (project.commission_finalized_at) {
        throw new AppError(409, 'COMMISSION_ALREADY_FINALIZED', 'Procesverbali është mbyllur dhe notat nuk mund të ndryshohen.');
      }

      const totalScore = roundTwo(
        (req.body.technical_quality +
          req.body.functionality_score +
          req.body.integration_score +
          req.body.documentation_score) /
          4,
      );
      const grade = scoreToGrade(totalScore);

      const { rows } = await db.query<Record<string, unknown>>(
        `INSERT INTO club.project_commission_scores
           (project_id, evaluator_id, score_scope, target_user_id,
            technical_quality, functionality_score, integration_score, documentation_score,
            total_score, grade, comments)
         VALUES ($1, $2, 'project', NULL, $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT (project_id, evaluator_id) WHERE score_scope = 'project' DO UPDATE
         SET technical_quality = EXCLUDED.technical_quality,
             functionality_score = EXCLUDED.functionality_score,
             integration_score = EXCLUDED.integration_score,
             documentation_score = EXCLUDED.documentation_score,
             total_score = EXCLUDED.total_score,
             grade = EXCLUDED.grade,
             comments = EXCLUDED.comments
         RETURNING *`,
        [
          project.id,
          req.user!.id,
          req.body.technical_quality,
          req.body.functionality_score,
          req.body.integration_score,
          req.body.documentation_score,
          totalScore,
          grade,
          req.body.comments.trim(),
        ],
      );
      return {
        score: {
          ...rows[0],
          total_score: Number(rows[0].total_score),
        },
      };
    },
  );

  // Vleresimi i Komponentit B (Individual 3+n & Di-Ben-Reklamon) — Perjashtim nga Archived Guard!
  r.put(
    '/api/v1/projects/:projectId/commission/scores/individual/:studentUserId',
    {
      schema: {
        tags: ['Project Manual'],
        summary: 'Submit or update Komponenti B (individual student) score as assigned commission member',
        params: z.object({ projectId: z.string().uuid(), studentUserId: z.string().uuid() }),
        body: z.object({
          personal_contribution: z.number().min(0).max(100),
          technical_depth: z.number().min(0).max(100),
          problem_solving: z.number().min(0).max(100),
          presentation_score: z.number().min(0).max(100),
          comments: z.string().max(4000).default(''),
        }),
      },
    },
    async (req) => {
      const project = await loadProjectContext(req.params.projectId);
      assertManualApplicable(project);

      const commRes = await db.query(
        `SELECT 1 FROM club.project_commission_members WHERE project_id = $1 AND user_id = $2`,
        [project.id, req.user!.id],
      );
      if (commRes.rows.length === 0) {
        throw new AppError(403, 'NOT_COMMISSION_MEMBER', 'Nuk jeni anëtar i caktuar i Komisionit Vlerësues për këtë projekt.');
      }
      await assertRbac(
        {
          user_id: req.user!.id,
          school_role: req.user!.schoolRole,
          action: 'project.commission_evaluate',
          resource_type: 'project_commission',
          resource_id: project.id,
          club_id: null,
          club_status: project.club_status,
        },
        req.log,
      );

      if (project.commission_finalized_at) {
        throw new AppError(409, 'COMMISSION_ALREADY_FINALIZED', 'Procesverbali është mbyllur dhe notat nuk mund të ndryshohen.');
      }

      const memRes = await db.query(
        `SELECT 1 FROM club.project_members
         WHERE project_id = $1 AND user_id = $2 AND team_role IN ('leader', 'member')`,
        [project.id, req.params.studentUserId],
      );
      if (memRes.rows.length === 0) {
        throw new AppError(404, 'STUDENT_NOT_IN_PROJECT', 'Nxënësi i zgjedhur nuk është anëtar i ekipit të këtij projekti.');
      }

      const totalScore = roundTwo(
        (req.body.personal_contribution +
          req.body.technical_depth +
          req.body.problem_solving +
          req.body.presentation_score) /
          4,
      );
      const grade = scoreToGrade(totalScore);

      const { rows } = await db.query<Record<string, unknown>>(
        `INSERT INTO club.project_commission_scores
           (project_id, evaluator_id, score_scope, target_user_id,
            personal_contribution, technical_depth, problem_solving, presentation_score,
            total_score, grade, comments)
         VALUES ($1, $2, 'individual', $3, $4, $5, $6, $7, $8, $9, $10)
         ON CONFLICT (project_id, evaluator_id, target_user_id) WHERE score_scope = 'individual' DO UPDATE
         SET personal_contribution = EXCLUDED.personal_contribution,
             technical_depth = EXCLUDED.technical_depth,
             problem_solving = EXCLUDED.problem_solving,
             presentation_score = EXCLUDED.presentation_score,
             total_score = EXCLUDED.total_score,
             grade = EXCLUDED.grade,
             comments = EXCLUDED.comments
         RETURNING *`,
        [
          project.id,
          req.user!.id,
          req.params.studentUserId,
          req.body.personal_contribution,
          req.body.technical_depth,
          req.body.problem_solving,
          req.body.presentation_score,
          totalScore,
          grade,
          req.body.comments.trim(),
        ],
      );
      return {
        score: {
          ...rows[0],
          total_score: Number(rows[0].total_score),
        },
      };
    },
  );

  // Mbyllja dhe konfirmimi final i procesverbalit nga Kryetari i Komisionit (chair) — Perjashtim nga Archived Guard!
  r.post(
    '/api/v1/projects/:projectId/commission/finalize',
    {
      schema: {
        tags: ['Project Manual'],
        summary: 'Finalize commission procesverbal and compute official average scores/grades',
        params: z.object({ projectId: z.string().uuid() }),
        body: z.object({
          final_note: z.string().max(4000).default(''),
        }),
      },
    },
    async (req) => {
      const client = await db.connect();
      let project: ProjectManualContext;
      let finalScore = 0;
      let finalGrade = 4;
      let recipientIds: string[] = [];

      try {
        await client.query('BEGIN');
        project = await loadProjectContext(req.params.projectId, client, true);
        assertManualApplicable(project);

        await assertRbac(
          {
            user_id: req.user!.id,
            school_role: req.user!.schoolRole,
            action: 'project.commission_evaluate',
            resource_type: 'project_commission',
            resource_id: project.id,
            club_id: null,
            club_status: project.club_status,
          },
          req.log,
        );

        if (project.commission_finalized_at) {
          throw new AppError(409, 'COMMISSION_ALREADY_FINALIZED', 'Procesverbali është mbyllur tashmë.');
        }

        const commRes = await client.query<{ user_id: string; commission_role: 'chair' | 'member' }>(
          `SELECT user_id, commission_role FROM club.project_commission_members WHERE project_id = $1`,
          [project.id],
        );
        if (commRes.rows.length < 2) {
          throw new AppError(422, 'COMMISSION_TOO_SMALL', 'Komisioni duhet të ketë të paktën 2 anëtarë për të mbyllur procesverbalin.');
        }
        const isChair = commRes.rows.some(
          (m) => m.user_id === req.user!.id && m.commission_role === 'chair',
        );
        if (!isChair && req.user!.schoolRole !== 'Admin') {
          throw new AppError(403, 'ONLY_CHAIR_FINALIZES', 'Vetëm Kryetari i Komisionit (chair) ose Admin mund të mbyllë procesverbalin.');
        }

        const [studentsRes, scoresRes] = await Promise.all([
          client.query<{ user_id: string }>(
            `SELECT user_id FROM club.project_members
             WHERE project_id = $1 AND team_role IN ('leader', 'member')`,
            [project.id],
          ),
          client.query<Record<string, unknown>>(
            `SELECT * FROM club.project_commission_scores WHERE project_id = $1`,
            [project.id],
          ),
        ]);

        const evaluatorIds = commRes.rows.map((m) => m.user_id);
        const studentIds = studentsRes.rows.map((s) => s.user_id);

        // Siguro qe cdo anetar i komisionit ka vleresuar Komponentin A (projekt)
        const scoredProjEvaluators = new Set(
          scoresRes.rows
            .filter((s) => s.score_scope === 'project')
            .map((s) => s.evaluator_id as string),
        );
        const missingProjEval = evaluatorIds.filter((id) => !scoredProjEvaluators.has(id));
        if (missingProjEval.length > 0) {
          throw new AppError(
            422,
            'INCOMPLETE_COMMISSION_SCORES',
            'Të gjithë anëtarët e Komisionit duhet të plotësojnë vlerësimin e Projektit (Komponenti A) para mbylljes.',
          );
        }

        // Siguro qe cdo anetar i komisionit ka vleresuar Komponentin B per cdo nxenes
        for (const evalId of evaluatorIds) {
          const scoredStudents = new Set(
            scoresRes.rows
              .filter((s) => s.score_scope === 'individual' && s.evaluator_id === evalId)
              .map((s) => s.target_user_id as string),
          );
          const missingStudent = studentIds.filter((sid) => !scoredStudents.has(sid));
          if (missingStudent.length > 0) {
            throw new AppError(
              422,
              'INCOMPLETE_COMMISSION_SCORES',
              'Të gjithë anëtarët e Komisionit duhet të plotësojnë vlerësimin individual (Komponenti B) për çdo nxënës të ekipit.',
            );
          }
        }

        const avg = computeCommissionAverages(scoresRes.rows as never);
        finalScore = avg.projectAverage.total_score ?? 0;
        finalGrade = avg.projectAverage.grade ?? 4;

        await client.query(
          `UPDATE club.projects
           SET commission_finalized_at = NOW(),
               commission_finalized_by = $2,
               commission_final_project_score = $3,
               commission_final_project_grade = $4,
               commission_final_note = $5,
               current_status = 'evaluated'
           WHERE id = $1`,
          [project.id, req.user!.id, finalScore, finalGrade, req.body.final_note.trim()],
        );

        const allTeamRes = await client.query<{ user_id: string }>(
          `SELECT user_id FROM club.project_members WHERE project_id = $1`,
          [project.id],
        );
        recipientIds = Array.from(new Set([...allTeamRes.rows.map((m) => m.user_id), ...evaluatorIds]));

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
          category: 'commission_evaluation',
          title: `Procesverbali i Komisionit u mbyll: ${project.title}`,
          body: `Projekti "${project.title}" u vlerësua zyrtarisht me ${finalScore}/100 pikë (Nota: ${finalGrade}).`,
          payload: { club_id: project.club_id, project_id: project.id, score: finalScore, grade: finalGrade },
        },
        req.log,
      );
      await emitAuditLog(
        {
          actorId: req.user!.id,
          action: 'project_commission.finalized',
          resourceType: 'project_commission',
          resourceId: project.id,
          metadata: { club_id: project.club_id, final_score: finalScore, final_grade: finalGrade },
        },
        req.log,
      );

      return {
        ok: true,
        final_project_score: finalScore,
        final_project_grade: finalGrade,
      };
    },
  );

  // ===========================================================================
  // 6. DOSJA ZYRTARE E PROJEKTIT (Print / PDF-ready — GET /official-dossier)
  // ===========================================================================
  r.get(
    '/api/v1/projects/:projectId/official-dossier',
    {
      schema: {
        tags: ['Project Manual'],
        summary: 'Return full official project dossier for Print/PDF export',
        params: z.object({ projectId: z.string().uuid() }),
      },
    },
    async (req) => {
      const project = await loadProjectContext(req.params.projectId);
      const access = await assertCanReadProjectManual(project, req.user!);
      const manualApplicable =
        project.project_tier === 'hard' || project.project_tier === 'legendary';

      if (manualApplicable) {
        await ensureProjectGates(db, project.id);
      }

      const chapParams: unknown[] = [project.id];
      const chapFilterSql = access.isStaffViewer
        ? ''
        : (() => {
            chapParams.push(req.user!.id);
            return `AND (user_id = $2::uuid OR status IN ('submitted', 'verified'))`;
          })();

      const [teamRes, gatesRes, certRes, chapRes, logsRes, commMembersRes, commScoresRes] =
        await Promise.all([
          db.query<{ user_id: string; team_role: string; joined_at: string }>(
            `SELECT user_id, team_role, joined_at FROM club.project_members WHERE project_id = $1 ORDER BY team_role ASC, joined_at ASC`,
            [project.id],
          ),
          manualApplicable
            ? db.query<Record<string, unknown>>(
                `SELECT * FROM club.project_gates WHERE project_id = $1 ORDER BY phase_number ASC`,
                [project.id],
              )
            : Promise.resolve({ rows: [] as Record<string, unknown>[] }),
          manualApplicable
            ? db.query<Record<string, unknown>>(
                `SELECT * FROM club.project_certification_forms WHERE project_id = $1 ORDER BY form_type ASC`,
                [project.id],
              )
            : Promise.resolve({ rows: [] as Record<string, unknown>[] }),
          manualApplicable
            ? db.query<Record<string, unknown>>(
                `SELECT * FROM club.project_individual_chapters
                 WHERE project_id = $1 ${chapFilterSql}
                 ORDER BY submitted_at ASC NULLS LAST`,
                chapParams,
              )
            : Promise.resolve({ rows: [] as Record<string, unknown>[] }),
          manualApplicable
            ? db.query<Record<string, unknown>>(
                `SELECT * FROM club.project_weekly_logs
                 WHERE project_id = $1
                 ORDER BY week_number ASC, created_at ASC`,
                [project.id],
              )
            : Promise.resolve({ rows: [] as Record<string, unknown>[] }),
          manualApplicable
            ? db.query<{ user_id: string; commission_role: string; assigned_at: string }>(
                `SELECT user_id, commission_role, assigned_at FROM club.project_commission_members
                 WHERE project_id = $1
                 ORDER BY CASE commission_role WHEN 'chair' THEN 1 ELSE 2 END, assigned_at ASC`,
                [project.id],
              )
            : Promise.resolve({ rows: [] as { user_id: string; commission_role: string; assigned_at: string }[] }),
          manualApplicable
            ? db.query<Record<string, unknown>>(
                `SELECT * FROM club.project_commission_scores WHERE project_id = $1`,
                [project.id],
              )
            : Promise.resolve({ rows: [] as Record<string, unknown>[] }),
        ]);

      const isFinalized = Boolean(project.commission_finalized_at);
      const visibleScores = access.isStaffViewer
        ? commScoresRes.rows
        : isFinalized
          ? commScoresRes.rows.filter(
              (s) =>
                s.score_scope === 'project' ||
                (s.score_scope === 'individual' && s.target_user_id === req.user!.id),
            )
          : [];
      const averages = computeCommissionAverages(visibleScores as never);

      const allUserIds = [
        ...teamRes.rows.map((m) => m.user_id),
        ...gatesRes.rows.flatMap((g) => [g.submitted_by as string | null, g.reviewed_by as string | null]),
        ...certRes.rows.map((c) => c.signed_by as string | null),
        ...chapRes.rows.flatMap((c) => [c.user_id as string, c.verified_by as string | null]),
        ...logsRes.rows.flatMap((l) => [l.user_id as string, l.verified_by as string | null]),
        ...commMembersRes.rows.map((m) => m.user_id),
        ...visibleScores.map((s) => s.evaluator_id as string),
        project.commission_finalized_by,
      ].filter((id): id is string => Boolean(id));
      const profiles = await fetchUsersBatch(allUserIds, req.log);

      return {
        generated_at: new Date().toISOString(),
        manual_applicable: manualApplicable,
        project: {
          id: project.id,
          title: project.title,
          description: project.description,
          club_id: project.club_id,
          club_name: project.club_name,
          club_category: project.club_category,
          academic_year_code: project.academic_year_code,
          project_type: project.project_type,
          project_tier: project.project_tier,
          professional_field: project.professional_field,
          origin_type: project.origin_type,
          current_status: project.current_status,
          current_phase: project.current_phase,
          due_at: serializeIso(project.due_at),
          team: teamRes.rows.map((m) => ({
            user_id: m.user_id,
            team_role: m.team_role,
            joined_at: serializeIso(m.joined_at),
            user: profiles.get(m.user_id) ?? null,
          })),
        },
        gates: gatesRes.rows.map((g) => ({
          ...g,
          submitted_at: serializeIso(g.submitted_at),
          reviewed_at: serializeIso(g.reviewed_at),
          submitter: g.submitted_by ? (profiles.get(g.submitted_by as string) ?? null) : null,
          reviewer: g.reviewed_by ? (profiles.get(g.reviewed_by as string) ?? null) : null,
        })),
        certifications: certRes.rows.map((c) => ({
          ...c,
          signed_at: serializeIso(c.signed_at),
          signer: c.signed_by ? (profiles.get(c.signed_by as string) ?? null) : null,
        })),
        chapters: chapRes.rows.map((c) => ({
          ...c,
          authorship_accepted_at: serializeIso(c.authorship_accepted_at),
          submitted_at: serializeIso(c.submitted_at),
          verified_at: serializeIso(c.verified_at),
          student: profiles.get(c.user_id as string) ?? null,
          verifier: c.verified_by ? (profiles.get(c.verified_by as string) ?? null) : null,
        })),
        weekly_logs: logsRes.rows.map((l) => ({
          ...l,
          verified_at: serializeIso(l.verified_at),
          student: profiles.get(l.user_id as string) ?? null,
          verifier: l.verified_by ? (profiles.get(l.verified_by as string) ?? null) : null,
        })),
        commission: {
          finalized: isFinalized,
          finalized_at: serializeIso(project.commission_finalized_at),
          finalized_by: project.commission_finalized_by
            ? (profiles.get(project.commission_finalized_by) ?? null)
            : null,
          final_project_score:
            project.commission_final_project_score !== null
              ? Number(project.commission_final_project_score)
              : null,
          final_project_grade: project.commission_final_project_grade,
          final_note: project.commission_final_note,
          members: commMembersRes.rows.map((m) => ({
            ...m,
            assigned_at: serializeIso(m.assigned_at),
            user: profiles.get(m.user_id) ?? null,
          })),
          scores: visibleScores.map((s) => ({
            ...s,
            total_score: Number(s.total_score),
            evaluator: profiles.get(s.evaluator_id as string) ?? null,
          })),
          project_average: isFinalized || access.isStaffViewer ? averages.projectAverage : null,
          individual_averages:
            isFinalized || access.isStaffViewer ? averages.individualAverages : {},
        },
      };
    },
  );
}
