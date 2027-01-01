import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { canViewUnpublishedClub } from '../lib/club-access.js';
import { db } from '../lib/clients.js';
import { AppError } from '../lib/errors.js';
import {
  assertRbac,
  checkRbac,
  dispatchNotification,
  emitAuditLog,
  fetchUsersBatch,
} from '../lib/internal-clients.js';
import {
  evaluateEasyToMediumReadiness,
  getStudentClubLevel,
  LEVEL_RANK,
} from '../lib/level-engine.js';
import { authenticateRequest } from '../plugins/jwt-auth.js';
import { GamificationLevelSchema } from '../schemas/common.js';

type ClubMeta = {
  id: string;
  name: string;
  club_lineage_id: string;
  status: 'draft' | 'pending_approval' | 'active' | 'rejected' | 'archived';
  created_by: string;
};

async function loadClubMeta(clubId: string): Promise<ClubMeta> {
  const { rows } = await db.query<ClubMeta>(
    `SELECT id, name, club_lineage_id, status, created_by FROM club.clubs WHERE id = $1`,
    [clubId],
  );
  if (rows.length === 0) {
    throw new AppError(404, 'CLUB_NOT_FOUND', 'Club not found.');
  }
  return rows[0];
}

function serializeLevelDates<T extends Record<string, unknown>>(row: T): T {
  const out: Record<string, unknown> = { ...row };
  for (const field of [
    'unlocked_medium_at',
    'unlocked_hard_at',
    'unlocked_legendary_at',
    'reviewed_at',
    'created_at',
    'updated_at',
  ]) {
    if (out[field] !== undefined && out[field] !== null) {
      out[field] = new Date(out[field] as string).toISOString();
    }
  }
  return out as T;
}

export async function levelRoutes(app: FastifyInstance): Promise<void> {
  const r = app.withTypeProvider<ZodTypeProvider>();
  r.addHook('preHandler', authenticateRequest);

  // Niveli aktual i perdoruesit ne klub + checklist Easy->Medium + projektet Medium te perfunduara
  r.get(
    '/api/v1/clubs/:clubId/my-level',
    {
      schema: {
        tags: ['Levels'],
        summary: 'Get current user gamification level, Easy->Medium readiness, and Medium->Hard eligibility',
        params: z.object({ clubId: z.string().uuid() }),
      },
    },
    async (req) => {
      const club = await loadClubMeta(req.params.clubId);
      // Mbroj numëruesit e gatishmerise se klubit nga perdoruesit e paautorizuar
      if (!(await canViewUnpublishedClub(club, req.user!))) {
        throw new AppError(403, 'FORBIDDEN', 'Level details for this unpublished club are not accessible.');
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
      const [level, readiness, mediumProjectsRes, latestReqRes] = await Promise.all([
        getStudentClubLevel(db, req.user!.id, club.club_lineage_id),
        evaluateEasyToMediumReadiness(db, req.user!.id, club.id, club.club_lineage_id),
        db.query<{ id: string; title: string; current_status: string; updated_at: string }>(
          `SELECT p.id, p.title, p.current_status, p.updated_at
           FROM club.projects p
           JOIN club.clubs c ON c.id = p.club_id
           JOIN club.project_members pm ON pm.project_id = p.id
           WHERE c.club_lineage_id = $1
             AND pm.user_id = $2
             AND pm.team_role IN ('leader', 'member')
             AND p.project_tier = 'medium'
             AND p.current_status IN ('approved', 'evaluated')
           ORDER BY p.updated_at DESC`,
          [club.club_lineage_id, req.user!.id],
        ),
        db.query(
          `SELECT * FROM club.level_promotion_requests
           WHERE user_id = $1 AND club_lineage_id = $2
           ORDER BY created_at DESC
           LIMIT 1`,
          [req.user!.id, club.club_lineage_id],
        ),
      ]);

      return {
        club_id: club.id,
        club_lineage_id: club.club_lineage_id,
        ...level,
        readiness,
        completed_medium_projects: mediumProjectsRes.rows.map((p) => ({
          ...p,
          updated_at: new Date(p.updated_at).toISOString(),
        })),
        latest_request: latestReqRes.rows[0] ? serializeLevelDates(latestReqRes.rows[0]) : null,
      };
    },
  );

  // Pamja e stafit: nivelet e te gjithe nxenesve/koordinatoreve aktiv ne klub (via club_lineage_id)
  r.get(
    '/api/v1/clubs/:clubId/levels',
    {
      schema: {
        tags: ['Levels'],
        summary: 'List all active club students with their persistent gamification level',
        params: z.object({ clubId: z.string().uuid() }),
      },
    },
    async (req) => {
      const club = await loadClubMeta(req.params.clubId);
      await assertRbac(
        {
          user_id: req.user!.id,
          school_role: req.user!.schoolRole,
          action: 'level.read_all',
          resource_type: 'level',
          club_id: club.id,
          club_status: club.status,
        },
        req.log,
      );

      const { rows } = await db.query<{
        user_id: string;
        member_role: string;
        current_level: 'easy' | 'medium' | 'hard' | 'legendary';
        unlocked_medium_at: string | null;
        unlocked_hard_at: string | null;
        unlocked_legendary_at: string | null;
        completed_medium_projects_count: number;
        pending_request_id: string | null;
      }>(
        `SELECT cm.user_id,
                cm.member_role,
                COALESCE(l.current_level, 'easy') AS current_level,
                l.unlocked_medium_at,
                l.unlocked_hard_at,
                l.unlocked_legendary_at,
                (SELECT COUNT(DISTINCT p.id)::int
                 FROM club.projects p
                 JOIN club.clubs cc ON cc.id = p.club_id
                 JOIN club.project_members pm ON pm.project_id = p.id
                 WHERE cc.club_lineage_id = $2
                   AND pm.user_id = cm.user_id
                   AND pm.team_role IN ('leader', 'member')
                   AND p.project_tier = 'medium'
                   AND p.current_status IN ('approved', 'evaluated')) AS completed_medium_projects_count,
                (SELECT r.id FROM club.level_promotion_requests r
                 WHERE r.user_id = cm.user_id
                   AND r.club_lineage_id = $2
                   AND r.status = 'pending'
                 LIMIT 1) AS pending_request_id
         FROM club.club_members cm
         LEFT JOIN club.student_club_levels l
           ON l.user_id = cm.user_id AND l.club_lineage_id = $2
         WHERE cm.club_id = $1
           AND cm.status = 'active'
           AND cm.member_role IN ('student', 'coordinator')
         ORDER BY cm.joined_at ASC`,
        [club.id, club.club_lineage_id],
      );

      const profiles = await fetchUsersBatch(
        rows.map((row) => row.user_id),
        req.log,
      );

      return {
        club_id: club.id,
        club_lineage_id: club.club_lineage_id,
        students: rows.map((row) => ({
          ...serializeLevelDates(row),
          user: profiles.get(row.user_id) ?? null,
        })),
      };
    },
  );

  // Lista e kerkesave Medium -> Hard (stafi sheh te gjitha, nxenesi vetem te vetat)
  r.get(
    '/api/v1/clubs/:clubId/level-requests',
    {
      schema: {
        tags: ['Levels'],
        summary: 'List Medium->Hard motivation requests for a club',
        params: z.object({ clubId: z.string().uuid() }),
        querystring: z.object({
          status: z.enum(['pending', 'approved', 'rejected', 'cancelled']).optional(),
        }),
      },
    },
    async (req) => {
      const club = await loadClubMeta(req.params.clubId);
      if (!(await canViewUnpublishedClub(club, req.user!))) {
        throw new AppError(403, 'FORBIDDEN', 'Level requests for this unpublished club are not accessible.');
      }
      const readAll = await checkRbac(
        {
          user_id: req.user!.id,
          school_role: req.user!.schoolRole,
          action: 'level.read_all',
          resource_type: 'level',
          club_id: club.id,
          club_status: club.status,
        },
        req.log,
      );

      if (!readAll.allowed) {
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
      }

      const params: unknown[] = [club.club_lineage_id];
      const filters: string[] = [`r.club_lineage_id = $1`];
      if (!readAll.allowed) {
        params.push(req.user!.id);
        filters.push(`r.user_id = $${params.length}::uuid`);
      }
      if (req.query.status) {
        params.push(req.query.status);
        filters.push(`r.status = $${params.length}`);
      }

      const { rows } = await db.query<{
        user_id: string;
        evidence_project_title: string | null;
      } & Record<string, unknown>>(
        `SELECT r.*,
                p.title AS evidence_project_title
         FROM club.level_promotion_requests r
         LEFT JOIN club.projects p ON p.id = r.evidence_project_id
         WHERE ${filters.join(' AND ')}
         ORDER BY r.created_at DESC`,
        params,
      );

      const profiles = await fetchUsersBatch(
        rows.map((row) => row.user_id),
        req.log,
      );

      return {
        items: rows.map((row) => ({
          ...serializeLevelDates(row),
          user: profiles.get(row.user_id) ?? null,
        })),
      };
    },
  );

  // Dergimi i Formularit te Kerkeses & Motivimit per kalimin Medium -> Hard
  r.post(
    '/api/v1/clubs/:clubId/level-requests',
    {
      schema: {
        tags: ['Levels'],
        summary: 'Submit a Medium->Hard motivation request (requires >= 1 approved/evaluated Medium project)',
        params: z.object({ clubId: z.string().uuid() }),
        body: z.object({
          motivation_text: z.string().min(20).max(3000),
          achievements_summary: z.string().min(10).max(3000),
          goals_for_hard: z.string().max(2000).default(''),
          evidence_project_id: z.string().uuid().optional(),
        }),
      },
    },
    async (req, reply) => {
      const club = await loadClubMeta(req.params.clubId);
      if (club.status === 'archived') {
        throw new AppError(409, 'CLUB_ARCHIVED', 'This club is archived and read-only.');
      }

      const memberRes = await db.query(
        `SELECT 1 FROM club.club_members
         WHERE club_id = $1 AND user_id = $2 AND status = 'active'
           AND member_role IN ('student', 'coordinator')`,
        [club.id, req.user!.id],
      );
      if (memberRes.rows.length === 0) {
        throw new AppError(403, 'NOT_CLUB_MEMBER', 'Duhet të jeni nxënës aktiv i këtij klubi.');
      }

      const level = await getStudentClubLevel(db, req.user!.id, club.club_lineage_id);
      if (level.current_level !== 'medium') {
        throw new AppError(
          409,
          'INVALID_CURRENT_LEVEL',
          `Kërkesa e motivimit vlen vetëm për kalimin Medium -> Hard (niveli juaj aktual: ${level.current_level}).`,
        );
      }

      // Verifiko server-side >= 1 projekt Medium i realizuar (approved ose evaluated)
      const projRes = req.body.evidence_project_id
        ? await db.query<{ id: string }>(
            `SELECT p.id
             FROM club.projects p
             JOIN club.clubs c ON c.id = p.club_id
             JOIN club.project_members pm ON pm.project_id = p.id
             WHERE p.id = $1
               AND c.club_lineage_id = $2
               AND pm.user_id = $3
               AND pm.team_role IN ('leader', 'member')
               AND p.project_tier = 'medium'
               AND p.current_status IN ('approved', 'evaluated')`,
            [req.body.evidence_project_id, club.club_lineage_id, req.user!.id],
          )
        : await db.query<{ id: string }>(
            `SELECT p.id
             FROM club.projects p
             JOIN club.clubs c ON c.id = p.club_id
             JOIN club.project_members pm ON pm.project_id = p.id
             WHERE c.club_lineage_id = $1
               AND pm.user_id = $2
               AND pm.team_role IN ('leader', 'member')
               AND p.project_tier = 'medium'
               AND p.current_status IN ('approved', 'evaluated')
             ORDER BY p.updated_at DESC
             LIMIT 1`,
            [club.club_lineage_id, req.user!.id],
          );

      if (projRes.rows.length === 0) {
        throw new AppError(
          422,
          'MEDIUM_PROJECT_REQUIRED',
          'Për të kërkuar kalimin në nivelin Hard, duhet të keni të paktën 1 projekt të nivelit Medium të aprovuar ose të vlerësuar.',
        );
      }

      const { rows } = await db.query<{ id: string } & Record<string, unknown>>(
        `INSERT INTO club.level_promotion_requests
           (user_id, club_lineage_id, club_id, from_level, to_level,
            motivation_text, achievements_summary, goals_for_hard, evidence_project_id, status)
         VALUES ($1, $2, $3, 'medium', 'hard', $4, $5, $6, $7, 'pending')
         RETURNING *`,
        [
          req.user!.id,
          club.club_lineage_id,
          club.id,
          req.body.motivation_text.trim(),
          req.body.achievements_summary.trim(),
          req.body.goals_for_hard.trim(),
          projRes.rows[0].id,
        ],
      );

      // Njofto Mesues_Primar te klubit me kategorine 'level_progression'
      const teachers = await db.query<{ user_id: string }>(
        `SELECT user_id FROM club.club_members
         WHERE club_id = $1 AND status = 'active' AND member_role = 'primary_teacher'`,
        [club.id],
      );
      await dispatchNotification(
        {
          recipientUserIds: teachers.rows.map((t) => t.user_id),
          category: 'level_progression',
          title: `Kërkesë motivimi Medium → Hard: ${req.user!.name}`,
          body: `${req.user!.name} dorëzoi formularin e motivimit për kalimin në nivelin Hard në klubin "${club.name}".`,
          payload: {
            club_id: club.id,
            request_id: rows[0].id,
            user_id: req.user!.id,
            to_level: 'hard',
          },
        },
        req.log,
      );

      return reply.code(201).send({ request: serializeLevelDates(rows[0]) });
    },
  );

  // Miratimi ose refuzimi i kerkeses Medium -> Hard (vetem Mesues_Primar & Admin)
  r.post(
    '/api/v1/clubs/:clubId/level-requests/:requestId/review',
    {
      schema: {
        tags: ['Levels'],
        summary: 'Approve or reject a Medium->Hard motivation request (Mesues_Primar / Admin)',
        params: z.object({ clubId: z.string().uuid(), requestId: z.string().uuid() }),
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
          'Komenti i shqyrtimit është i detyrueshëm kur refuzohet kërkesa e motivimit.',
        );
      }

      const club = await loadClubMeta(req.params.clubId);
      await assertRbac(
        {
          user_id: req.user!.id,
          school_role: req.user!.schoolRole,
          action: 'level.promote',
          resource_type: 'level',
          resource_id: req.params.requestId,
          club_id: club.id,
          club_status: club.status,
        },
        req.log,
      );

      const client = await db.connect();
      let updatedReq: Record<string, unknown>;
      let studentUserId = '';
      try {
        await client.query('BEGIN');
        const reqRes = await client.query<{
          id: string;
          user_id: string;
          club_lineage_id: string;
          evidence_project_id: string | null;
          status: string;
        }>(
          `SELECT id, user_id, club_lineage_id, evidence_project_id, status
           FROM club.level_promotion_requests
           WHERE id = $1 AND club_lineage_id = $2
           FOR UPDATE`,
          [req.params.requestId, club.club_lineage_id],
        );
        if (reqRes.rows.length === 0) {
          throw new AppError(404, 'REQUEST_NOT_FOUND', 'Kërkesa e motivimit nuk u gjet.');
        }
        if (reqRes.rows[0].status !== 'pending') {
          throw new AppError(
            409,
            'INVALID_STATUS_TRANSITION',
            `Kërkesa është shqyrtuar tashmë (${reqRes.rows[0].status}).`,
          );
        }
        studentUserId = reqRes.rows[0].user_id;

        const updRes = await client.query(
          `UPDATE club.level_promotion_requests
           SET status = $2, reviewed_by = $3, reviewed_at = NOW(), review_note = $4
           WHERE id = $1
           RETURNING *`,
          [req.params.requestId, req.body.decision, req.user!.id, note],
        );
        updatedReq = updRes.rows[0];

        if (req.body.decision === 'approved') {
          await client.query(
            `INSERT INTO club.student_club_levels
               (user_id, club_lineage_id, current_level, unlocked_medium_at, unlocked_hard_at, last_promoted_by, updated_at)
             VALUES ($1, $2, 'hard', NOW(), NOW(), $3, NOW())
             ON CONFLICT (user_id, club_lineage_id) DO UPDATE
             SET current_level = 'hard',
                 unlocked_hard_at = COALESCE(club.student_club_levels.unlocked_hard_at, NOW()),
                 last_promoted_by = $3,
                 updated_at = NOW()`,
            [studentUserId, club.club_lineage_id, req.user!.id],
          );

          await client.query(
            `INSERT INTO club.level_promotion_logs
               (user_id, club_lineage_id, club_id, from_level, to_level, promotion_mode,
                actor_id, request_id, evidence_snapshot, note)
             VALUES ($1, $2, $3, 'medium', 'hard', 'request_approved', $4, $5, $6::jsonb, $7)`,
            [
              studentUserId,
              club.club_lineage_id,
              club.id,
              req.user!.id,
              req.params.requestId,
              JSON.stringify({ evidence_project_id: reqRes.rows[0].evidence_project_id }),
              note,
            ],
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
          recipientUserIds: [studentUserId],
          category: 'level_progression',
          title:
            req.body.decision === 'approved'
              ? `Urime! U ngjitët në nivelin Hard — ${club.name}`
              : `Kërkesa Medium → Hard u refuzua — ${club.name}`,
          body:
            req.body.decision === 'approved'
              ? `Kërkesa juaj e motivimit në klubin "${club.name}" u miratua! Tani mund të merrni pjesë në projektet shkollore të nivelit Hard.${note ? ` Shënim: ${note}` : ''}`
              : `Kërkesa juaj e motivimit për nivelin Hard u kthye. Komenti: ${note}`,
          payload: {
            club_id: club.id,
            request_id: req.params.requestId,
            decision: req.body.decision,
            to_level: req.body.decision === 'approved' ? 'hard' : 'medium',
          },
        },
        req.log,
      );

      await emitAuditLog(
        {
          actorId: req.user!.id,
          action: req.body.decision === 'approved' ? 'level.request_approved' : 'level.request_rejected',
          resourceType: 'level',
          resourceId: `${studentUserId}:${club.club_lineage_id}`,
          metadata: { club_id: club.id, request_id: req.params.requestId, note },
        },
        req.log,
      );

      return { request: serializeLevelDates(updatedReq) };
    },
  );

  // Ngritja manuale Hard -> Legendary (ose Admin override)
  r.post(
    '/api/v1/clubs/:clubId/members/:userId/promote-level',
    {
      schema: {
        tags: ['Levels'],
        summary: 'Manually promote student Hard->Legendary (Mesues_Primar) or override level (Admin)',
        params: z.object({ clubId: z.string().uuid(), userId: z.string().uuid() }),
        body: z.object({
          to_level: GamificationLevelSchema,
          note: z.string().min(5).max(1000),
        }),
      },
    },
    async (req) => {
      const club = await loadClubMeta(req.params.clubId);
      await assertRbac(
        {
          user_id: req.user!.id,
          school_role: req.user!.schoolRole,
          action: 'level.promote',
          resource_type: 'level',
          resource_id: req.params.userId,
          club_id: club.id,
          club_status: club.status,
        },
        req.log,
      );

      const client = await db.connect();
      let fromLevel: 'easy' | 'medium' | 'hard' | 'legendary' = 'easy';
      try {
        await client.query('BEGIN');
        // Verifiko qe perdoruesi i synuar eshte anetar aktiv nxenes ose koordinator i ketij klubi
        const memberRes = await client.query<{ member_role: string }>(
          `SELECT member_role FROM club.club_members
           WHERE club_id = $1 AND user_id = $2 AND status = 'active'
           LIMIT 1`,
          [club.id, req.params.userId],
        );
        if (memberRes.rows.length === 0) {
          throw new AppError(404, 'MEMBER_NOT_FOUND', 'Përdoruesi nuk është anëtar aktiv i këtij klubi.');
        }
        if (
          memberRes.rows[0].member_role !== 'student' &&
          memberRes.rows[0].member_role !== 'coordinator'
        ) {
          throw new AppError(
            422,
            'INVALID_LEVEL_TARGET',
            'Nivelet gamification vlejnë vetëm për nxënësit dhe koordinatorët e klubit.',
          );
        }

        const current = await getStudentClubLevel(client, req.params.userId, club.club_lineage_id);
        fromLevel = current.current_level;

        const isAdmin = req.user!.schoolRole === 'Admin';
        if (!isAdmin) {
          // Mesues_Primar ben caktim manual vetem per kalimin Hard -> Legendary
          if (fromLevel !== 'hard' || req.body.to_level !== 'legendary') {
            throw new AppError(
              422,
              'INVALID_MANUAL_PROMOTION',
              'Caktimi manual nga Mësuesi Primar zbatohet vetëm për kalimin Hard → Legendary (për Medium → Hard përdoret formulari i motivimit).',
            );
          }
        }
        if (fromLevel === req.body.to_level) {
          throw new AppError(409, 'LEVEL_UNCHANGED', `Nxënësi është tashmë në nivelin ${fromLevel}.`);
        }

        const promotionMode = isAdmin ? 'admin_override' : 'manual_teacher';
        await client.query(
          `INSERT INTO club.student_club_levels
             (user_id, club_lineage_id, current_level,
              unlocked_medium_at, unlocked_hard_at, unlocked_legendary_at,
              last_promoted_by, updated_at)
           VALUES (
             $1, $2, $3,
             CASE WHEN $4 >= 2 THEN NOW() ELSE NULL END,
             CASE WHEN $4 >= 3 THEN NOW() ELSE NULL END,
             CASE WHEN $4 >= 4 THEN NOW() ELSE NULL END,
             $5, NOW()
           )
           ON CONFLICT (user_id, club_lineage_id) DO UPDATE
           SET current_level = $3,
               unlocked_medium_at = CASE WHEN $4 >= 2 THEN COALESCE(club.student_club_levels.unlocked_medium_at, NOW()) ELSE club.student_club_levels.unlocked_medium_at END,
               unlocked_hard_at = CASE WHEN $4 >= 3 THEN COALESCE(club.student_club_levels.unlocked_hard_at, NOW()) ELSE club.student_club_levels.unlocked_hard_at END,
               unlocked_legendary_at = CASE WHEN $4 >= 4 THEN COALESCE(club.student_club_levels.unlocked_legendary_at, NOW()) ELSE club.student_club_levels.unlocked_legendary_at END,
               last_promoted_by = $5,
               updated_at = NOW()`,
          [
            req.params.userId,
            club.club_lineage_id,
            req.body.to_level,
            LEVEL_RANK[req.body.to_level],
            req.user!.id,
          ],
        );

        await client.query(
          `INSERT INTO club.level_promotion_logs
             (user_id, club_lineage_id, club_id, from_level, to_level, promotion_mode,
              actor_id, evidence_snapshot, note)
           VALUES ($1, $2, $3, $4, $5, $6, $7, '{}'::jsonb, $8)`,
          [
            req.params.userId,
            club.club_lineage_id,
            club.id,
            fromLevel,
            req.body.to_level,
            promotionMode,
            req.user!.id,
            req.body.note.trim(),
          ],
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
          recipientUserIds: [req.params.userId],
          category: 'level_progression',
          title: `Niveli juaj ndryshoi: ${req.body.to_level.toUpperCase()} — ${club.name}`,
          body: `${req.user!.name} ju caktoi në nivelin "${req.body.to_level}" në klubin "${club.name}". Arsyetimi: ${req.body.note.trim()}`,
          payload: {
            club_id: club.id,
            club_lineage_id: club.club_lineage_id,
            from_level: fromLevel,
            to_level: req.body.to_level,
          },
        },
        req.log,
      );

      await emitAuditLog(
        {
          actorId: req.user!.id,
          action: req.user!.schoolRole === 'Admin' ? 'level.admin_override' : 'level.manual_promoted',
          resourceType: 'level',
          resourceId: `${req.params.userId}:${club.club_lineage_id}`,
          metadata: {
            club_id: club.id,
            from_level: fromLevel,
            to_level: req.body.to_level,
            note: req.body.note.trim(),
          },
        },
        req.log,
      );

      return {
        user_id: req.params.userId,
        club_lineage_id: club.club_lineage_id,
        from_level: fromLevel,
        to_level: req.body.to_level,
      };
    },
  );

  // Anulimi i kerkeses pending Medium -> Hard nga vete nxenesi (status -> 'cancelled')
  r.post(
    '/api/v1/level-requests/:requestId/cancel',
    {
      schema: {
        tags: ['Levels'],
        summary: 'Cancel own pending Medium->Hard motivation request',
        params: z.object({ requestId: z.string().uuid() }),
      },
    },
    async (req) => {
      const client = await db.connect();
      let updatedReq: Record<string, unknown>;
      let clubId = '';
      try {
        await client.query('BEGIN');
        const reqRes = await client.query<{
          id: string;
          user_id: string;
          club_id: string;
          status: string;
          club_status: string;
        }>(
          `SELECT r.id, r.user_id, r.club_id, r.status, c.status AS club_status
           FROM club.level_promotion_requests r
           JOIN club.clubs c ON c.id = r.club_id
           WHERE r.id = $1
           FOR UPDATE OF r`,
          [req.params.requestId],
        );
        if (reqRes.rows.length === 0) {
          throw new AppError(404, 'REQUEST_NOT_FOUND', 'Kërkesa e motivimit nuk u gjet.');
        }
        const row = reqRes.rows[0];
        clubId = row.club_id;
        if (row.club_status === 'archived') {
          throw new AppError(409, 'CLUB_ARCHIVED', 'This club is archived and read-only.');
        }
        if (row.user_id !== req.user!.id) {
          throw new AppError(403, 'FORBIDDEN', 'Mund të anuloni vetëm kërkesat tuaja.');
        }
        if (row.status !== 'pending') {
          throw new AppError(
            409,
            'INVALID_STATUS_TRANSITION',
            `Vetëm kërkesat në pritje (pending) mund të anulohen (status aktual: ${row.status}).`,
          );
        }

        const updRes = await client.query(
          `UPDATE club.level_promotion_requests
           SET status = 'cancelled'
           WHERE id = $1
           RETURNING *`,
          [req.params.requestId],
        );
        updatedReq = updRes.rows[0];
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }

      await emitAuditLog(
        {
          actorId: req.user!.id,
          action: 'level.request_cancelled',
          resourceType: 'level',
          resourceId: req.params.requestId,
          metadata: { club_id: clubId },
        },
        req.log,
      );

      return { request: serializeLevelDates(updatedReq) };
    },
  );
}
