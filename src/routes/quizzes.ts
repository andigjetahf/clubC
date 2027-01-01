import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { canViewUnpublishedClub } from '../lib/club-access.js';
import { db } from '../lib/clients.js';
import { AppError } from '../lib/errors.js';
import {
  assertRbac,
  checkRbac,
  emitAuditLog,
  fetchUsersBatch,
} from '../lib/internal-clients.js';
import {
  tryAutoPromoteEasyToMedium,
  tryAutoPromoteUserAcrossActiveClubs,
} from '../lib/level-engine.js';
import { authenticateRequest } from '../plugins/jwt-auth.js';
import {
  GamificationLevelSchema,
  QuizQuestionTypeSchema,
  QuizScopeSchema,
} from '../schemas/common.js';

type QuizRow = {
  id: string;
  scope: 'school' | 'club';
  club_lineage_id: string | null;
  title: string;
  description: string;
  target_level: 'easy' | 'medium' | 'hard' | 'legendary';
  is_required_for_level_up: boolean;
  pass_score_percent: number;
  max_attempts: number | null;
  cooldown_minutes: number;
  time_limit_minutes: number | null;
  shuffle_questions: boolean;
  visibility: 'draft' | 'published';
  status: 'active' | 'archived';
  version: number;
  created_by: string;
  updated_by: string;
  created_at: string;
  updated_at: string;
};

type ClubRef = {
  id: string;
  name: string;
  club_lineage_id: string;
  status: 'draft' | 'pending_approval' | 'active' | 'rejected' | 'archived';
  created_by: string;
};

function serializeQuizDates<T extends Record<string, unknown>>(row: T): T {
  const out: Record<string, unknown> = { ...row };
  for (const field of ['created_at', 'updated_at', 'started_at', 'expires_at', 'submitted_at']) {
    if (out[field] !== undefined && out[field] !== null) {
      out[field] = new Date(out[field] as string).toISOString();
    }
  }
  return out as T;
}

async function resolveClubByLineageForActor(
  clubLineageId: string,
  preferredClubId?: string,
): Promise<ClubRef | null> {
  const { rows } = preferredClubId
    ? await db.query<ClubRef>(
        `SELECT id, name, club_lineage_id, status, created_by
         FROM club.clubs
         WHERE id = $1 AND club_lineage_id = $2
         LIMIT 1`,
        [preferredClubId, clubLineageId],
      )
    : await db.query<ClubRef>(
        `SELECT id, name, club_lineage_id, status, created_by
         FROM club.clubs
         WHERE club_lineage_id = $1
         ORDER BY CASE status WHEN 'active' THEN 1 WHEN 'pending_approval' THEN 2 WHEN 'draft' THEN 3 ELSE 4 END,
                  created_at DESC
         LIMIT 1`,
        [clubLineageId],
      );
  return rows[0] ?? null;
}

async function getQuizAccess(
  quiz: QuizRow,
  user: { id: string; schoolRole: Parameters<typeof checkRbac>[0]['school_role'] },
  club: ClubRef | null,
  log: Parameters<typeof checkRbac>[1],
): Promise<{ canManage: boolean; canDraft: boolean }> {
  if (quiz.scope === 'school') {
    const decision = await checkRbac(
      {
        user_id: user.id,
        school_role: user.schoolRole,
        action: 'school_quiz.manage',
        resource_type: 'quiz',
        resource_id: quiz.id,
      },
      log,
    );
    return { canManage: decision.allowed, canDraft: decision.allowed };
  }
  if (!club) {
    return { canManage: false, canDraft: false };
  }
  const [manageDecision, draftDecision] = await Promise.all([
    checkRbac(
      {
        user_id: user.id,
        school_role: user.schoolRole,
        action: 'club_quiz.manage',
        resource_type: 'quiz',
        resource_id: quiz.id,
        club_id: club.id,
        club_status: club.status,
      },
      log,
    ),
    checkRbac(
      {
        user_id: user.id,
        school_role: user.schoolRole,
        action: 'club_quiz.draft',
        resource_type: 'quiz',
        resource_id: quiz.id,
        club_id: club.id,
        club_status: club.status,
      },
      log,
    ),
  ]);
  return {
    canManage: manageDecision.allowed,
    canDraft: manageDecision.allowed || draftDecision.allowed,
  };
}

/**
 * Ngarkon pyetjet dhe opsionet e nje kuizi.
 * SIGURIA: kur includeAnswers=false (nxenes), is_correct dhe explanation NUK kthehen kurre!
 */
async function loadQuizQuestions(quizId: string, includeAnswers: boolean) {
  const [qRes, oRes] = await Promise.all([
    db.query<{
      id: string;
      quiz_id: string;
      question_type: 'single_choice' | 'multiple_choice' | 'true_false';
      prompt: string;
      points: string;
      sort_order: number;
      explanation: string;
      is_active: boolean;
    }>(
      `SELECT id, quiz_id, question_type, prompt, points::text, sort_order, explanation, is_active
       FROM club.quiz_questions
       WHERE quiz_id = $1 AND is_active = TRUE
       ORDER BY sort_order ASC, created_at ASC`,
      [quizId],
    ),
    db.query<{
      id: string;
      question_id: string;
      label: string;
      is_correct: boolean;
      sort_order: number;
    }>(
      `SELECT o.id, o.question_id, o.label, o.is_correct, o.sort_order
       FROM club.quiz_options o
       JOIN club.quiz_questions q ON q.id = o.question_id
       WHERE q.quiz_id = $1 AND q.is_active = TRUE
       ORDER BY o.sort_order ASC`,
      [quizId],
    ),
  ]);

  const optionsByQuestion = new Map<string, Array<Record<string, unknown>>>();
  for (const opt of oRes.rows) {
    const arr = optionsByQuestion.get(opt.question_id) ?? [];
    arr.push(
      includeAnswers
        ? {
            id: opt.id,
            label: opt.label,
            is_correct: opt.is_correct,
            sort_order: opt.sort_order,
          }
        : {
            id: opt.id,
            label: opt.label,
            sort_order: opt.sort_order,
          },
    );
    optionsByQuestion.set(opt.question_id, arr);
  }

  return qRes.rows.map((q) => ({
    id: q.id,
    quiz_id: q.quiz_id,
    question_type: q.question_type,
    prompt: q.prompt,
    points: Number(q.points),
    sort_order: q.sort_order,
    ...(includeAnswers ? { explanation: q.explanation } : {}),
    options: optionsByQuestion.get(q.id) ?? [],
  }));
}

export async function quizRoutes(app: FastifyInstance): Promise<void> {
  const r = app.withTypeProvider<ZodTypeProvider>();
  r.addHook('preHandler', authenticateRequest);

  // Liston kuizet (scope=school ose scope=club me club_id) te pasuruara me rezultatet e perdoruesit
  r.get(
    '/api/v1/quizzes',
    {
      schema: {
        tags: ['Quizzes'],
        summary: 'List quizzes (Layer 1 school or Layer 2 club) with current user attempt summary',
        querystring: z.object({
          scope: QuizScopeSchema.default('school'),
          club_id: z.string().uuid().optional(),
          target_level: GamificationLevelSchema.optional(),
          visibility: z.enum(['draft', 'published']).optional(),
        }),
      },
    },
    async (req) => {
      let club: ClubRef | null = null;
      let canSeeDrafts = false;

      if (req.query.scope === 'school') {
        const dec = await checkRbac(
          {
            user_id: req.user!.id,
            school_role: req.user!.schoolRole,
            action: 'school_quiz.manage',
            resource_type: 'quiz',
          },
          req.log,
        );
        canSeeDrafts = dec.allowed;
      } else {
        if (!req.query.club_id) {
          throw new AppError(400, 'CLUB_ID_REQUIRED', 'club_id është i detyrueshëm për scope=club.');
        }
        const cRes = await db.query<ClubRef>(
          `SELECT id, name, club_lineage_id, status, created_by FROM club.clubs WHERE id = $1`,
          [req.query.club_id],
        );
        if (cRes.rows.length === 0) {
          throw new AppError(404, 'CLUB_NOT_FOUND', 'Club not found.');
        }
        club = cRes.rows[0];
        if (!(await canViewUnpublishedClub(club, req.user!))) {
          throw new AppError(403, 'FORBIDDEN', 'Quizzes for this unpublished club are not accessible.');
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
        const [manageDec, draftDec] = await Promise.all([
          checkRbac(
            {
              user_id: req.user!.id,
              school_role: req.user!.schoolRole,
              action: 'club_quiz.manage',
              resource_type: 'quiz',
              club_id: club.id,
              club_status: club.status,
            },
            req.log,
          ),
          checkRbac(
            {
              user_id: req.user!.id,
              school_role: req.user!.schoolRole,
              action: 'club_quiz.draft',
              resource_type: 'quiz',
              club_id: club.id,
              club_status: club.status,
            },
            req.log,
          ),
        ]);
        canSeeDrafts = manageDec.allowed || draftDec.allowed;
      }

      const params: unknown[] = [req.user!.id, req.query.scope];
      const conditions: string[] = [`q.status = 'active'`, `q.scope = $2`];

      if (club) {
        params.push(club.club_lineage_id);
        conditions.push(`q.club_lineage_id = $${params.length}::uuid`);
      }
      if (!canSeeDrafts) {
        conditions.push(`q.visibility = 'published'`);
      } else if (req.query.visibility) {
        params.push(req.query.visibility);
        conditions.push(`q.visibility = $${params.length}`);
      }
      if (req.query.target_level) {
        params.push(req.query.target_level);
        conditions.push(`q.target_level = $${params.length}`);
      }

      const { rows } = await db.query<{
        question_count: number;
        my_attempts_count: number;
        my_best_score_percent: string | null;
        my_passed: boolean;
        my_last_submitted_at: string | null;
        my_in_progress_attempt_id: string | null;
      } & QuizRow>(
        `SELECT q.*,
                (SELECT COUNT(*)::int FROM club.quiz_questions qq
                 WHERE qq.quiz_id = q.id AND qq.is_active = TRUE) AS question_count,
                (SELECT COUNT(*)::int FROM club.quiz_attempts a
                 WHERE a.quiz_id = q.id AND a.user_id = $1 AND a.status IN ('submitted', 'expired')) AS my_attempts_count,
                (SELECT MAX(a.score_percent)::text FROM club.quiz_attempts a
                 WHERE a.quiz_id = q.id AND a.user_id = $1 AND a.status = 'submitted') AS my_best_score_percent,
                EXISTS (
                  SELECT 1 FROM club.quiz_attempts a
                  WHERE a.quiz_id = q.id AND a.user_id = $1 AND a.status = 'submitted' AND a.passed = TRUE
                ) AS my_passed,
                (SELECT MAX(a.submitted_at) FROM club.quiz_attempts a
                 WHERE a.quiz_id = q.id AND a.user_id = $1 AND a.status = 'submitted') AS my_last_submitted_at,
                (SELECT a.id FROM club.quiz_attempts a
                 WHERE a.quiz_id = q.id AND a.user_id = $1 AND a.status = 'in_progress'
                   AND (a.expires_at IS NULL OR a.expires_at > NOW())
                 ORDER BY a.started_at DESC LIMIT 1) AS my_in_progress_attempt_id
         FROM club.quizzes q
         WHERE ${conditions.join(' AND ')}
         ORDER BY q.target_level ASC, q.created_at DESC`,
        params,
      );

      return {
        items: rows.map((row) => ({
          ...serializeQuizDates(row),
          my_best_score_percent:
            row.my_best_score_percent !== null ? Number(row.my_best_score_percent) : null,
          my_last_submitted_at: row.my_last_submitted_at
            ? new Date(row.my_last_submitted_at).toISOString()
            : null,
        })),
      };
    },
  );

  // Krijim i nje kuizi te ri (Shtresa 1: school_quiz.manage; Shtresa 2: club_quiz.draft/manage)
  r.post(
    '/api/v1/quizzes',
    {
      schema: {
        tags: ['Quizzes'],
        summary: 'Create a quiz (draft for mentor; draft/published for primary teacher/Admin/school managers)',
        body: z.object({
          scope: QuizScopeSchema,
          club_id: z.string().uuid().nullable().optional(),
          title: z.string().min(2).max(255),
          description: z.string().default(''),
          target_level: GamificationLevelSchema.default('easy'),
          is_required_for_level_up: z.boolean().default(true),
          pass_score_percent: z.number().int().min(1).max(100).default(70),
          max_attempts: z.number().int().min(1).nullable().default(3),
          cooldown_minutes: z.number().int().min(0).default(30),
          time_limit_minutes: z.number().int().min(1).nullable().default(null),
          shuffle_questions: z.boolean().default(false),
          visibility: z.enum(['draft', 'published']).default('draft'),
        }),
      },
    },
    async (req, reply) => {
      let clubLineageId: string | null = null;
      let clubId: string | null = null;

      if (req.body.scope === 'school') {
        await assertRbac(
          {
            user_id: req.user!.id,
            school_role: req.user!.schoolRole,
            action: 'school_quiz.manage',
            resource_type: 'quiz',
          },
          req.log,
        );
      } else {
        if (!req.body.club_id) {
          throw new AppError(400, 'CLUB_ID_REQUIRED', 'club_id është i detyrueshëm për kuizet e klubit.');
        }
        const cRes = await db.query<ClubRef>(
          `SELECT id, name, club_lineage_id, status, created_by FROM club.clubs WHERE id = $1`,
          [req.body.club_id],
        );
        if (cRes.rows.length === 0) {
          throw new AppError(404, 'CLUB_NOT_FOUND', 'Club not found.');
        }
        const club = cRes.rows[0];
        clubId = club.id;
        clubLineageId = club.club_lineage_id;

        if (req.body.visibility === 'published') {
          await assertRbac(
            {
              user_id: req.user!.id,
              school_role: req.user!.schoolRole,
              action: 'club_quiz.manage',
              resource_type: 'quiz',
              club_id: club.id,
              club_status: club.status,
            },
            req.log,
          );
        } else {
          await assertRbac(
            {
              user_id: req.user!.id,
              school_role: req.user!.schoolRole,
              action: 'club_quiz.draft',
              resource_type: 'quiz',
              club_id: club.id,
              club_status: club.status,
            },
            req.log,
          );
        }
      }

      const { rows } = await db.query<QuizRow>(
        `INSERT INTO club.quizzes
           (scope, club_lineage_id, title, description, target_level, is_required_for_level_up,
            pass_score_percent, max_attempts, cooldown_minutes, time_limit_minutes,
            shuffle_questions, visibility, status, created_by, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'active', $13, $13)
         RETURNING *`,
        [
          req.body.scope,
          clubLineageId,
          req.body.title.trim(),
          req.body.description,
          req.body.target_level,
          req.body.is_required_for_level_up,
          req.body.pass_score_percent,
          req.body.max_attempts,
          req.body.cooldown_minutes,
          req.body.time_limit_minutes,
          req.body.shuffle_questions,
          req.body.visibility,
          req.user!.id,
        ],
      );

      await emitAuditLog(
        {
          actorId: req.user!.id,
          action: 'quiz.created',
          resourceType: 'quiz',
          resourceId: rows[0].id,
          metadata: {
            scope: req.body.scope,
            club_id: clubId,
            target_level: req.body.target_level,
            visibility: req.body.visibility,
          },
        },
        req.log,
      );

      return reply.code(201).send({ quiz: serializeQuizDates(rows[0]) });
    },
  );

  // Detajet e kuizit + pyetjet (pa is_correct / explanation per nxenesit!)
  r.get(
    '/api/v1/quizzes/:quizId',
    {
      schema: {
        tags: ['Quizzes'],
        summary: 'Get quiz metadata and questions (answers stripped for students)',
        params: z.object({ quizId: z.string().uuid() }),
        querystring: z.object({ club_id: z.string().uuid().optional() }),
      },
    },
    async (req) => {
      const qRes = await db.query<QuizRow>(
        `SELECT * FROM club.quizzes WHERE id = $1 AND status = 'active'`,
        [req.params.quizId],
      );
      if (qRes.rows.length === 0) {
        throw new AppError(404, 'QUIZ_NOT_FOUND', 'Quiz not found.');
      }
      const quiz = qRes.rows[0];
      const club = quiz.club_lineage_id
        ? await resolveClubByLineageForActor(quiz.club_lineage_id, req.query.club_id)
        : null;
      const access = await getQuizAccess(quiz, req.user!, club, req.log);

      if (quiz.visibility !== 'published' && !access.canDraft) {
        throw new AppError(403, 'FORBIDDEN', 'Ky kuiz është ende Draft dhe nuk është i dukshëm.');
      }
      if (quiz.scope === 'club' && club && !access.canDraft) {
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

      const questions = await loadQuizQuestions(quiz.id, access.canDraft);
      const attemptCountRes = await db.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM club.quiz_attempts WHERE quiz_id = $1`,
        [quiz.id],
      );

      return {
        quiz: serializeQuizDates(quiz),
        questions,
        has_attempts: Number(attemptCountRes.rows[0].count) > 0,
        can_manage: access.canManage,
        can_draft: access.canDraft,
      };
    },
  );

  // Editimi i kuizit (Mentori editon vetem drafte dhe nuk mund ta publikoje!)
  r.patch(
    '/api/v1/quizzes/:quizId',
    {
      schema: {
        tags: ['Quizzes'],
        summary: 'Update quiz settings or publish (publishing requires club_quiz.manage / school_quiz.manage)',
        params: z.object({ quizId: z.string().uuid() }),
        body: z.object({
          club_id: z.string().uuid().optional(),
          title: z.string().min(2).max(255).optional(),
          description: z.string().optional(),
          target_level: GamificationLevelSchema.optional(),
          is_required_for_level_up: z.boolean().optional(),
          pass_score_percent: z.number().int().min(1).max(100).optional(),
          max_attempts: z.number().int().min(1).nullable().optional(),
          cooldown_minutes: z.number().int().min(0).optional(),
          time_limit_minutes: z.number().int().min(1).nullable().optional(),
          shuffle_questions: z.boolean().optional(),
          visibility: z.enum(['draft', 'published']).optional(),
        }),
      },
    },
    async (req) => {
      const qRes = await db.query<QuizRow>(
        `SELECT * FROM club.quizzes WHERE id = $1 AND status = 'active'`,
        [req.params.quizId],
      );
      if (qRes.rows.length === 0) {
        throw new AppError(404, 'QUIZ_NOT_FOUND', 'Quiz not found.');
      }
      const quiz = qRes.rows[0];
      const club = quiz.club_lineage_id
        ? await resolveClubByLineageForActor(quiz.club_lineage_id, req.body.club_id)
        : null;
      const access = await getQuizAccess(quiz, req.user!, club, req.log);

      if (!access.canManage) {
        if (!access.canDraft) {
          throw new AppError(403, 'FORBIDDEN', 'Nuk keni leje për të modifikuar këtë kuiz.');
        }
        if (quiz.visibility !== 'draft' || req.body.visibility === 'published') {
          throw new AppError(
            403,
            'QUIZ_PUBLISH_FORBIDDEN',
            'Mësuesi Mentor mund të modifikojë vetëm draft-kuize. Publikimi bëhet vetëm nga Mësuesi Primar ose Admin.',
          );
        }
      }

      // Mos lejo publikimin e nje kuizi bosh pa asnje pyetje aktive
      if (req.body.visibility === 'published') {
        const qCountRes = await db.query<{ count: string }>(
          `SELECT COUNT(*)::text AS count
           FROM club.quiz_questions
           WHERE quiz_id = $1 AND is_active = TRUE`,
          [quiz.id],
        );
        if (Number(qCountRes.rows[0].count) === 0) {
          throw new AppError(
            422,
            'EMPTY_QUIZ',
            'Shtoni të paktën një pyetje aktive përpara se ta publikoni kuizin.',
          );
        }
      }

      const { rows } = await db.query<QuizRow>(
        `UPDATE club.quizzes
         SET title = COALESCE($2, title),
             description = COALESCE($3, description),
             target_level = COALESCE($4, target_level),
             is_required_for_level_up = COALESCE($5, is_required_for_level_up),
             pass_score_percent = COALESCE($6, pass_score_percent),
             max_attempts = CASE WHEN $7::boolean THEN $8::int ELSE max_attempts END,
             cooldown_minutes = COALESCE($9, cooldown_minutes),
             time_limit_minutes = CASE WHEN $10::boolean THEN $11::int ELSE time_limit_minutes END,
             shuffle_questions = COALESCE($12, shuffle_questions),
             visibility = COALESCE($13, visibility),
             version = version + 1,
             updated_by = $14
         WHERE id = $1
         RETURNING *`,
        [
          quiz.id,
          req.body.title?.trim() ?? null,
          req.body.description ?? null,
          req.body.target_level ?? null,
          req.body.is_required_for_level_up ?? null,
          req.body.pass_score_percent ?? null,
          req.body.max_attempts !== undefined,
          req.body.max_attempts ?? null,
          req.body.cooldown_minutes ?? null,
          req.body.time_limit_minutes !== undefined,
          req.body.time_limit_minutes ?? null,
          req.body.shuffle_questions ?? null,
          req.body.visibility ?? null,
          req.user!.id,
        ],
      );

      await emitAuditLog(
        {
          actorId: req.user!.id,
          action: req.body.visibility === 'published' ? 'quiz.published' : 'quiz.updated',
          resourceType: 'quiz',
          resourceId: quiz.id,
          metadata: { fields: Object.keys(req.body) },
        },
        req.log,
      );

      return { quiz: serializeQuizDates(rows[0]) };
    },
  );

  // Soft-delete (arkivim) i kuizit — ruan historikun e tentativave per audit
  r.delete(
    '/api/v1/quizzes/:quizId',
    {
      schema: {
        tags: ['Quizzes'],
        summary: 'Archive (soft-delete) a quiz',
        params: z.object({ quizId: z.string().uuid() }),
        querystring: z.object({ club_id: z.string().uuid().optional() }),
      },
    },
    async (req) => {
      const qRes = await db.query<QuizRow>(
        `SELECT * FROM club.quizzes WHERE id = $1 AND status = 'active'`,
        [req.params.quizId],
      );
      if (qRes.rows.length === 0) {
        throw new AppError(404, 'QUIZ_NOT_FOUND', 'Quiz not found.');
      }
      const quiz = qRes.rows[0];
      const club = quiz.club_lineage_id
        ? await resolveClubByLineageForActor(quiz.club_lineage_id, req.query.club_id)
        : null;
      const access = await getQuizAccess(quiz, req.user!, club, req.log);
      if (!access.canManage) {
        throw new AppError(403, 'FORBIDDEN', 'Vetëm menaxherët e kuizit mund ta arkivojnë atë.');
      }

      await db.query(
        `UPDATE club.quizzes SET status = 'archived', updated_by = $2 WHERE id = $1`,
        [quiz.id, req.user!.id],
      );
      await emitAuditLog(
        {
          actorId: req.user!.id,
          action: 'quiz.archived',
          resourceType: 'quiz',
          resourceId: quiz.id,
        },
        req.log,
      );
      return { ok: true };
    },
  );

  // Shtimi i nje pyetjeje auto-graded (single_choice, multiple_choice, true_false)
  r.post(
    '/api/v1/quizzes/:quizId/questions',
    {
      schema: {
        tags: ['Quizzes'],
        summary: 'Add an auto-graded question with options to a quiz',
        params: z.object({ quizId: z.string().uuid() }),
        body: z.object({
          club_id: z.string().uuid().optional(),
          question_type: QuizQuestionTypeSchema,
          prompt: z.string().min(2).max(2000),
          points: z.number().positive().max(100).default(1),
          sort_order: z.number().int().min(0).default(0),
          explanation: z.string().max(1000).default(''),
          options: z
            .array(
              z.object({
                label: z.string().min(1).max(500),
                is_correct: z.boolean(),
              }),
            )
            .min(2)
            .max(10),
        }),
      },
    },
    async (req, reply) => {
      const correctCount = req.body.options.filter((o) => o.is_correct).length;
      if (
        (req.body.question_type === 'single_choice' || req.body.question_type === 'true_false') &&
        correctCount !== 1
      ) {
        throw new AppError(
          422,
          'INVALID_CORRECT_OPTIONS',
          'Pyetjet single_choice dhe true_false duhet të kenë saktësisht 1 alternativë të saktë.',
        );
      }
      if (req.body.question_type === 'multiple_choice' && correctCount < 1) {
        throw new AppError(
          422,
          'INVALID_CORRECT_OPTIONS',
          'Pyetjet multiple_choice duhet të kenë të paktën 1 alternativë të saktë.',
        );
      }

      const qRes = await db.query<QuizRow>(
        `SELECT * FROM club.quizzes WHERE id = $1 AND status = 'active'`,
        [req.params.quizId],
      );
      if (qRes.rows.length === 0) {
        throw new AppError(404, 'QUIZ_NOT_FOUND', 'Quiz not found.');
      }
      const quiz = qRes.rows[0];
      const club = quiz.club_lineage_id
        ? await resolveClubByLineageForActor(quiz.club_lineage_id, req.body.club_id)
        : null;
      const access = await getQuizAccess(quiz, req.user!, club, req.log);
      if (!access.canManage && !(access.canDraft && quiz.visibility === 'draft')) {
        throw new AppError(403, 'FORBIDDEN', 'Nuk keni leje për të shtuar pyetje në këtë kuiz.');
      }

      const client = await db.connect();
      try {
        await client.query('BEGIN');
        // Lock rreshtin e kuizit per te shmangur race condition me fillimin e nje tentative
        await client.query(`SELECT id FROM club.quizzes WHERE id = $1 FOR UPDATE`, [quiz.id]);

        // Mbroj historikun: nuk lejohet shtimi i pyetjeve pasi kuizi ka tentativa te regjistruara
        const attRes = await client.query<{ count: string }>(
          `SELECT COUNT(*)::text AS count FROM club.quiz_attempts WHERE quiz_id = $1`,
          [quiz.id],
        );
        if (Number(attRes.rows[0].count) > 0) {
          throw new AppError(
            409,
            'QUIZ_HAS_ATTEMPTS',
            'Pyetjet e reja nuk mund të shtohen pasi kuizi ka tentativa të regjistruara. Krijoni një kuiz të ri.',
          );
        }

        const insertedQ = await client.query<{ id: string } & Record<string, unknown>>(
          `INSERT INTO club.quiz_questions
             (quiz_id, question_type, prompt, points, sort_order, explanation, is_active)
           VALUES ($1, $2, $3, $4, $5, $6, TRUE)
           RETURNING *`,
          [
            quiz.id,
            req.body.question_type,
            req.body.prompt.trim(),
            req.body.points,
            req.body.sort_order,
            req.body.explanation.trim(),
          ],
        );
        const question = insertedQ.rows[0];
        const savedOptions = [];
        for (let i = 0; i < req.body.options.length; i++) {
          const opt = req.body.options[i];
          const optRes = await client.query(
            `INSERT INTO club.quiz_options (question_id, label, is_correct, sort_order)
             VALUES ($1, $2, $3, $4)
             RETURNING id, label, is_correct, sort_order`,
            [question.id, opt.label.trim(), opt.is_correct, i],
          );
          savedOptions.push(optRes.rows[0]);
        }
        // Rrit versionin e kuizit pas shtimit te nje pyetjeje te re
        await client.query(
          `UPDATE club.quizzes SET version = version + 1 WHERE id = $1`,
          [quiz.id],
        );
        await client.query('COMMIT');
        return reply.code(201).send({
          question: {
            ...question,
            points: Number(question.points),
            options: savedOptions,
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

  // Editimi i nje pyetjeje dhe opsioneve te saj (bllokohet me 409 QUIZ_HAS_ATTEMPTS kur ka tentativa)
  r.patch(
    '/api/v1/quizzes/:quizId/questions/:questionId',
    {
      schema: {
        tags: ['Quizzes'],
        summary: 'Update a quiz question and its options (blocked if quiz already has attempts)',
        params: z.object({ quizId: z.string().uuid(), questionId: z.string().uuid() }),
        body: z.object({
          club_id: z.string().uuid().optional(),
          question_type: QuizQuestionTypeSchema.optional(),
          prompt: z.string().min(2).max(2000).optional(),
          points: z.number().positive().max(100).optional(),
          sort_order: z.number().int().min(0).optional(),
          explanation: z.string().max(1000).optional(),
          options: z
            .array(
              z.object({
                label: z.string().min(1).max(500),
                is_correct: z.boolean(),
              }),
            )
            .min(2)
            .max(10)
            .optional(),
        }),
      },
    },
    async (req) => {
      const qRes = await db.query<QuizRow>(
        `SELECT * FROM club.quizzes WHERE id = $1 AND status = 'active'`,
        [req.params.quizId],
      );
      if (qRes.rows.length === 0) {
        throw new AppError(404, 'QUIZ_NOT_FOUND', 'Quiz not found.');
      }
      const quiz = qRes.rows[0];
      const club = quiz.club_lineage_id
        ? await resolveClubByLineageForActor(quiz.club_lineage_id, req.body.club_id)
        : null;
      const access = await getQuizAccess(quiz, req.user!, club, req.log);
      if (!access.canManage && !(access.canDraft && quiz.visibility === 'draft')) {
        throw new AppError(403, 'FORBIDDEN', 'Nuk keni leje për të modifikuar pyetjet e këtij kuizi.');
      }

      const client = await db.connect();
      try {
        await client.query('BEGIN');
        // Mbroj historikun: nuk lejohet editimi i pyetjeve kur kuizi ka tentativa
        const attRes = await client.query<{ count: string }>(
          `SELECT COUNT(*)::text AS count FROM club.quiz_attempts WHERE quiz_id = $1`,
          [quiz.id],
        );
        if (Number(attRes.rows[0].count) > 0) {
          throw new AppError(
            409,
            'QUIZ_HAS_ATTEMPTS',
            'Pyetjet nuk mund të modifikohen pasi kuizi ka tentativa të regjistruara. Krijoni një kuiz të ri.',
          );
        }

        const existingQRes = await client.query<{
          id: string;
          question_type: 'single_choice' | 'multiple_choice' | 'true_false';
        }>(
          `SELECT id, question_type FROM club.quiz_questions
           WHERE id = $1 AND quiz_id = $2 AND is_active = TRUE
           FOR UPDATE`,
          [req.params.questionId, quiz.id],
        );
        if (existingQRes.rows.length === 0) {
          throw new AppError(404, 'QUESTION_NOT_FOUND', 'Pyetja nuk u gjet.');
        }

        const effectiveType = req.body.question_type ?? existingQRes.rows[0].question_type;
        if (req.body.options) {
          const correctCount = req.body.options.filter((o) => o.is_correct).length;
          if (
            (effectiveType === 'single_choice' || effectiveType === 'true_false') &&
            correctCount !== 1
          ) {
            throw new AppError(
              422,
              'INVALID_CORRECT_OPTIONS',
              'Pyetjet single_choice dhe true_false duhet të kenë saktësisht 1 alternativë të saktë.',
            );
          }
          if (effectiveType === 'multiple_choice' && correctCount < 1) {
            throw new AppError(
              422,
              'INVALID_CORRECT_OPTIONS',
              'Pyetjet multiple_choice duhet të kenë të paktën 1 alternativë të saktë.',
            );
          }
        }

        const updQRes = await client.query<Record<string, unknown>>(
          `UPDATE club.quiz_questions
           SET question_type = COALESCE($2, question_type),
               prompt = COALESCE($3, prompt),
               points = COALESCE($4, points),
               sort_order = COALESCE($5, sort_order),
               explanation = COALESCE($6, explanation)
           WHERE id = $1
           RETURNING *`,
          [
            req.params.questionId,
            req.body.question_type ?? null,
            req.body.prompt?.trim() ?? null,
            req.body.points ?? null,
            req.body.sort_order ?? null,
            req.body.explanation !== undefined ? req.body.explanation.trim() : null,
          ],
        );

        let savedOptions: Array<Record<string, unknown>> = [];
        if (req.body.options) {
          await client.query(`DELETE FROM club.quiz_options WHERE question_id = $1`, [
            req.params.questionId,
          ]);
          for (let i = 0; i < req.body.options.length; i++) {
            const opt = req.body.options[i];
            const optIns = await client.query(
              `INSERT INTO club.quiz_options (question_id, label, is_correct, sort_order)
               VALUES ($1, $2, $3, $4)
               RETURNING id, label, is_correct, sort_order`,
              [req.params.questionId, opt.label.trim(), opt.is_correct, i],
            );
            savedOptions.push(optIns.rows[0]);
          }
        } else {
          const optRes = await client.query(
            `SELECT id, label, is_correct, sort_order
             FROM club.quiz_options
             WHERE question_id = $1
             ORDER BY sort_order ASC`,
            [req.params.questionId],
          );
          savedOptions = optRes.rows;
        }

        await client.query(`UPDATE club.quizzes SET version = version + 1, updated_by = $2 WHERE id = $1`, [
          quiz.id,
          req.user!.id,
        ]);
        await client.query('COMMIT');

        return {
          question: {
            ...updQRes.rows[0],
            points: Number(updQRes.rows[0].points),
            options: savedOptions,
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

  // Heqja e pyetjes (bllokohet me 409 QUIZ_HAS_ATTEMPTS kur kuizi ka tentativa te regjistruara)
  r.delete(
    '/api/v1/quizzes/:quizId/questions/:questionId',
    {
      schema: {
        tags: ['Quizzes'],
        summary: 'Deactivate (soft-delete) a quiz question (blocked if quiz has attempts)',
        params: z.object({ quizId: z.string().uuid(), questionId: z.string().uuid() }),
        querystring: z.object({ club_id: z.string().uuid().optional() }),
      },
    },
    async (req) => {
      const qRes = await db.query<QuizRow>(
        `SELECT * FROM club.quizzes WHERE id = $1 AND status = 'active'`,
        [req.params.quizId],
      );
      if (qRes.rows.length === 0) {
        throw new AppError(404, 'QUIZ_NOT_FOUND', 'Quiz not found.');
      }
      const quiz = qRes.rows[0];
      const club = quiz.club_lineage_id
        ? await resolveClubByLineageForActor(quiz.club_lineage_id, req.query.club_id)
        : null;
      const access = await getQuizAccess(quiz, req.user!, club, req.log);
      if (!access.canManage && !(access.canDraft && quiz.visibility === 'draft')) {
        throw new AppError(403, 'FORBIDDEN', 'Nuk keni leje për të hequr pyetje nga ky kuiz.');
      }

      // Vendim (#37A): mos lejo heqjen e pyetjeve pasi kuizi ka tentativa te regjistruara
      const attRes = await db.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM club.quiz_attempts WHERE quiz_id = $1`,
        [quiz.id],
      );
      if (Number(attRes.rows[0].count) > 0) {
        throw new AppError(
          409,
          'QUIZ_HAS_ATTEMPTS',
          'Pyetjet nuk mund të hiqen pasi kuizi ka tentativa të regjistruara. Krijoni një kuiz të ri.',
        );
      }

      const { rowCount } = await db.query(
        `UPDATE club.quiz_questions
         SET is_active = FALSE
         WHERE id = $1 AND quiz_id = $2 AND is_active = TRUE`,
        [req.params.questionId, quiz.id],
      );
      if ((rowCount ?? 0) === 0) {
        throw new AppError(404, 'QUESTION_NOT_FOUND', 'Pyetja nuk u gjet.');
      }
      await db.query(`UPDATE club.quizzes SET version = version + 1, updated_by = $2 WHERE id = $1`, [
        quiz.id,
        req.user!.id,
      ]);
      return { ok: true };
    },
  );

  // Nis (ose rifillon) nje tentative kuizi me mbrojtje max_attempts, cooldown & anti-race lock
  r.post(
    '/api/v1/quizzes/:quizId/attempts/start',
    {
      schema: {
        tags: ['Quiz Attempts'],
        summary: 'Start or resume a quiz attempt (enforces max_attempts and cooldown_minutes)',
        params: z.object({ quizId: z.string().uuid() }),
        body: z.object({ club_id: z.string().uuid().optional() }).optional(),
      },
    },
    async (req, reply) => {
      const qRes = await db.query<QuizRow>(
        `SELECT * FROM club.quizzes WHERE id = $1 AND status = 'active' AND visibility = 'published'`,
        [req.params.quizId],
      );
      if (qRes.rows.length === 0) {
        throw new AppError(404, 'QUIZ_NOT_FOUND', 'Kuizi i publikuar nuk u gjet.');
      }
      const quiz = qRes.rows[0];
      if (quiz.scope === 'club') {
        const club = await resolveClubByLineageForActor(quiz.club_lineage_id!, req.body?.club_id);
        if (!club) {
          throw new AppError(404, 'CLUB_NOT_FOUND', 'Klubi i këtij kuizi nuk u gjet.');
        }
        // Vendim (#37A): blloko nisjen e kuizeve kur klubi nuk eshte aktiv (p.sh. i arkivuar)
        if (club.status === 'archived') {
          throw new AppError(409, 'CLUB_ARCHIVED', 'This club is archived and read-only.');
        }
        if (club.status !== 'active') {
          throw new AppError(
            409,
            'CLUB_NOT_ACTIVE',
            'Kuizet e klubit mund të kryhen vetëm kur klubi është aktiv.',
          );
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
      }

      const client = await db.connect();
      let attempt: Record<string, unknown>;
      try {
        await client.query('BEGIN');
        await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [
          `quiz:${quiz.id}:${req.user!.id}`,
        ]);

        // Mbyll tentativat e skaduara nga time_limit_minutes
        await client.query(
          `UPDATE club.quiz_attempts
           SET status = 'expired'
           WHERE quiz_id = $1 AND user_id = $2
             AND status = 'in_progress'
             AND expires_at IS NOT NULL
             AND expires_at <= NOW()`,
          [quiz.id, req.user!.id],
        );

        // Nese ka tentative aktive in_progress, rifilloje ate
        const activeRes = await client.query(
          `SELECT * FROM club.quiz_attempts
           WHERE quiz_id = $1 AND user_id = $2 AND status = 'in_progress'
           ORDER BY started_at DESC LIMIT 1`,
          [quiz.id, req.user!.id],
        );
        if (activeRes.rows.length > 0) {
          attempt = activeRes.rows[0];
          await client.query('COMMIT');
        } else {
          const histRes = await client.query<{
            total_attempts: string;
            last_finished_at: string | null;
          }>(
            `SELECT COUNT(*)::text AS total_attempts,
                    MAX(COALESCE(submitted_at, expires_at)) AS last_finished_at
             FROM club.quiz_attempts
             WHERE quiz_id = $1 AND user_id = $2`,
            [quiz.id, req.user!.id],
          );
          const totalAttempts = Number(histRes.rows[0].total_attempts);

          if (quiz.max_attempts !== null && totalAttempts >= quiz.max_attempts) {
            throw new AppError(
              409,
              'MAX_ATTEMPTS_REACHED',
              `Keni arritur numrin maksimal të tentativave (${quiz.max_attempts}) për këtë kuiz.`,
            );
          }

          if (quiz.cooldown_minutes > 0 && histRes.rows[0].last_finished_at) {
            const lastMs = new Date(histRes.rows[0].last_finished_at).getTime();
            const unlockMs = lastMs + quiz.cooldown_minutes * 60_000;
            if (Date.now() < unlockMs) {
              const remainingMin = Math.ceil((unlockMs - Date.now()) / 60_000);
              throw new AppError(
                429,
                'QUIZ_COOLDOWN_ACTIVE',
                `Duhet të prisni edhe ${remainingMin} minuta përpara tentativës së radhës.`,
                { retry_after_minutes: remainingMin },
              );
            }
          }

          const expiresAt = quiz.time_limit_minutes
            ? new Date(Date.now() + quiz.time_limit_minutes * 60_000).toISOString()
            : null;
          const insRes = await client.query(
            `INSERT INTO club.quiz_attempts
               (quiz_id, user_id, attempt_number, status, started_at, expires_at)
             VALUES ($1, $2, $3, 'in_progress', NOW(), $4)
             RETURNING *`,
            [quiz.id, req.user!.id, totalAttempts + 1, expiresAt],
          );
          attempt = insRes.rows[0];
          await client.query('COMMIT');
        }
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }

      // Nxenesit i dergohen pyetjet PA is_correct dhe PA explanation
      const questions = await loadQuizQuestions(quiz.id, false);
      if (quiz.shuffle_questions) {
        for (let i = questions.length - 1; i > 0; i--) {
          const j = Math.floor(Math.random() * (i + 1));
          [questions[i], questions[j]] = [questions[j], questions[i]];
        }
      }

      return reply.code(201).send({
        attempt: serializeQuizDates(attempt),
        quiz: {
          id: quiz.id,
          title: quiz.title,
          pass_score_percent: quiz.pass_score_percent,
          time_limit_minutes: quiz.time_limit_minutes,
        },
        questions,
      });
    },
  );

  // Dorezimi dhe vleresimi automatik 100% server-side + promocioni automatik Easy -> Medium
  r.post(
    '/api/v1/quizzes/:quizId/attempts/:attemptId/submit',
    {
      schema: {
        tags: ['Quiz Attempts'],
        summary: 'Submit answers for server-side auto-grading and trigger Easy->Medium promotion if eligible',
        params: z.object({ quizId: z.string().uuid(), attemptId: z.string().uuid() }),
        body: z.object({
          club_id: z.string().uuid().optional(),
          answers: z.array(
            z.object({
              question_id: z.string().uuid(),
              selected_option_ids: z.array(z.string().uuid()).max(10),
            }),
          ),
        }),
      },
    },
    async (req) => {
      const client = await db.connect();
      let quiz: QuizRow;
      let gradedAttempt: Record<string, unknown>;
      let passed = false;
      let scorePercent = 0;
      let questionFeedback: Array<{
        question_id: string;
        is_correct: boolean;
        points_earned: number;
        explanation: string;
      }> = [];

      try {
        await client.query('BEGIN');
        const qRes = await client.query<QuizRow>(
          `SELECT * FROM club.quizzes WHERE id = $1`,
          [req.params.quizId],
        );
        if (qRes.rows.length === 0) {
          throw new AppError(404, 'QUIZ_NOT_FOUND', 'Quiz not found.');
        }
        quiz = qRes.rows[0];
        if (quiz.status !== 'active') {
          throw new AppError(409, 'QUIZ_ARCHIVED', 'Ky kuiz është arkivuar dhe nuk pranon dorëzime.');
        }

        // Vendim (#37A): verifiko statusin aktiv dhe anetaresine edhe gjate dorezimit te kuizit
        if (quiz.scope === 'club') {
          const club = await resolveClubByLineageForActor(quiz.club_lineage_id!, req.body.club_id);
          if (!club) {
            throw new AppError(404, 'CLUB_NOT_FOUND', 'Klubi i këtij kuizi nuk u gjet.');
          }
          if (club.status === 'archived') {
            throw new AppError(409, 'CLUB_ARCHIVED', 'This club is archived and read-only.');
          }
          if (club.status !== 'active') {
            throw new AppError(
              409,
              'CLUB_NOT_ACTIVE',
              'Kuizet e klubit mund të dorëzohen vetëm kur klubi është aktiv.',
            );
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
        }

        const attRes = await client.query<{
          id: string;
          user_id: string;
          status: string;
          expires_at: string | null;
        }>(
          `SELECT id, user_id, status, expires_at
           FROM club.quiz_attempts
           WHERE id = $1 AND quiz_id = $2
           FOR UPDATE`,
          [req.params.attemptId, quiz.id],
        );
        if (attRes.rows.length === 0) {
          throw new AppError(404, 'ATTEMPT_NOT_FOUND', 'Tentativa nuk u gjet.');
        }
        const attempt = attRes.rows[0];
        if (attempt.user_id !== req.user!.id) {
          throw new AppError(403, 'FORBIDDEN', 'Nuk mund të dorëzoni tentativën e një përdoruesi tjetër.');
        }
        if (attempt.status !== 'in_progress') {
          throw new AppError(409, 'ATTEMPT_LOCKED', `Tentativa është mbyllur (${attempt.status}).`);
        }
        if (attempt.expires_at && new Date(attempt.expires_at).getTime() <= Date.now()) {
          await client.query(
            `UPDATE club.quiz_attempts SET status = 'expired' WHERE id = $1`,
            [attempt.id],
          );
          await client.query('COMMIT');
          throw new AppError(409, 'ATTEMPT_EXPIRED', 'Koha e lejuar për këtë kuiz ka skaduar.');
        }

        const questionsRes = await client.query<{
          id: string;
          points: string;
          explanation: string;
        }>(
          `SELECT id, points::text, explanation
           FROM club.quiz_questions
           WHERE quiz_id = $1 AND is_active = TRUE
           ORDER BY sort_order ASC, created_at ASC`,
          [quiz.id],
        );
        const optionsRes = await client.query<{
          id: string;
          question_id: string;
          is_correct: boolean;
        }>(
          `SELECT o.id, o.question_id, o.is_correct
           FROM club.quiz_options o
           JOIN club.quiz_questions q ON q.id = o.question_id
           WHERE q.quiz_id = $1 AND q.is_active = TRUE`,
          [quiz.id],
        );

        const correctByQuestion = new Map<string, Set<string>>();
        for (const opt of optionsRes.rows) {
          if (!opt.is_correct) continue;
          const set = correctByQuestion.get(opt.question_id) ?? new Set<string>();
          set.add(opt.id);
          correctByQuestion.set(opt.question_id, set);
        }

        const answerMap = new Map<string, string[]>();
        for (const ans of req.body.answers) {
          answerMap.set(ans.question_id, Array.from(new Set(ans.selected_option_ids)));
        }

        let totalScore = 0;
        let maxPoints = 0;
        for (const q of questionsRes.rows) {
          const pts = Number(q.points);
          maxPoints += pts;
          const selected = new Set(answerMap.get(q.id) ?? []);
          const correct = correctByQuestion.get(q.id) ?? new Set<string>();
          const isExactMatch =
            selected.size === correct.size &&
            Array.from(selected).every((id) => correct.has(id));
          const earned = isExactMatch ? pts : 0;
          totalScore += earned;
          // Ruaj vetem statusin is_correct, piket dhe explanation (pa ekspozuar opsionet e sakta)
          questionFeedback.push({
            question_id: q.id,
            is_correct: isExactMatch,
            points_earned: earned,
            explanation: q.explanation ?? '',
          });

          await client.query(
            `INSERT INTO club.quiz_attempt_answers
               (attempt_id, question_id, selected_option_ids, is_correct, points_earned)
             VALUES ($1, $2, $3::uuid[], $4, $5)
             ON CONFLICT (attempt_id, question_id) DO UPDATE
             SET selected_option_ids = EXCLUDED.selected_option_ids,
                 is_correct = EXCLUDED.is_correct,
                 points_earned = EXCLUDED.points_earned`,
            [attempt.id, q.id, Array.from(selected), isExactMatch, earned],
          );
        }

        scorePercent = maxPoints > 0 ? Math.round((totalScore / maxPoints) * 10000) / 100 : 0;
        passed = maxPoints > 0 && scorePercent >= quiz.pass_score_percent;

        const updRes = await client.query(
          `UPDATE club.quiz_attempts
           SET status = 'submitted',
               score_points = $2,
               max_points = $3,
               score_percent = $4,
               passed = $5,
               submitted_at = NOW()
           WHERE id = $1
           RETURNING *`,
          [attempt.id, totalScore, maxPoints, scorePercent, passed],
        );
        gradedAttempt = updRes.rows[0];
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }

      // Pas kalimit te nje kuizi Easy, kontrollo promocionin automatik Easy -> Medium
      let promotedClubs: Array<{ club_id: string; club_name: string; new_level: string }> = [];
      if (passed && quiz.target_level === 'easy' && req.user!.schoolRole === 'Nxenes') {
        if (quiz.scope === 'school') {
          promotedClubs = await tryAutoPromoteUserAcrossActiveClubs(req.user!.id, req.log);
        } else if (quiz.club_lineage_id) {
          const club = await resolveClubByLineageForActor(quiz.club_lineage_id, req.body.club_id);
          if (club) {
            const res = await tryAutoPromoteEasyToMedium(
              {
                userId: req.user!.id,
                clubId: club.id,
                clubLineageId: club.club_lineage_id,
                clubName: club.name,
              },
              req.log,
            );
            if (res.promoted) {
              promotedClubs.push({ club_id: club.id, club_name: club.name, new_level: res.newLevel });
            }
          }
        }
      }

      await emitAuditLog(
        {
          actorId: req.user!.id,
          action: passed ? 'quiz.attempt_passed' : 'quiz.attempt_failed',
          resourceType: 'quiz',
          resourceId: quiz.id,
          metadata: { attempt_id: req.params.attemptId, score_percent: scorePercent, passed },
        },
        req.log,
      );

      return {
        attempt: {
          ...serializeQuizDates(gradedAttempt),
          score_points: Number(gradedAttempt.score_points),
          max_points: Number(gradedAttempt.max_points),
          score_percent: Number(gradedAttempt.score_percent),
        },
        // Shpjegimet kthehen pas dorezimit qe nxenesi te mesoje nga gabimet
        question_feedback: questionFeedback,
        promoted_clubs: promotedClubs,
      };
    },
  );

  // Historiku i tentativave te vete perdoruesit
  r.get(
    '/api/v1/quizzes/:quizId/my-attempts',
    {
      schema: {
        tags: ['Quiz Attempts'],
        summary: 'List current user attempts for a quiz',
        params: z.object({ quizId: z.string().uuid() }),
      },
    },
    async (req) => {
      const { rows } = await db.query(
        `SELECT id, quiz_id, attempt_number, status, score_points::text, max_points::text,
                score_percent::text, passed, started_at, expires_at, submitted_at
         FROM club.quiz_attempts
         WHERE quiz_id = $1 AND user_id = $2
         ORDER BY attempt_number DESC`,
        [req.params.quizId, req.user!.id],
      );
      return {
        attempts: rows.map((a) => ({
          ...serializeQuizDates(a),
          score_points: Number(a.score_points),
          max_points: Number(a.max_points),
          score_percent: Number(a.score_percent),
        })),
      };
    },
  );

  // Pamja e stafit per rezultatet e te gjithe nxenesve ne nje kuiz
  r.get(
    '/api/v1/quizzes/:quizId/attempts',
    {
      schema: {
        tags: ['Quiz Attempts'],
        summary: 'List all student attempts for a quiz (staff/managers)',
        params: z.object({ quizId: z.string().uuid() }),
        querystring: z.object({ club_id: z.string().uuid().optional() }),
      },
    },
    async (req) => {
      const qRes = await db.query<QuizRow>(`SELECT * FROM club.quizzes WHERE id = $1`, [
        req.params.quizId,
      ]);
      if (qRes.rows.length === 0) {
        throw new AppError(404, 'QUIZ_NOT_FOUND', 'Quiz not found.');
      }
      const quiz = qRes.rows[0];
      const club = quiz.club_lineage_id
        ? await resolveClubByLineageForActor(quiz.club_lineage_id, req.query.club_id)
        : null;
      const readAll = await checkRbac(
        {
          user_id: req.user!.id,
          school_role: req.user!.schoolRole,
          action: 'level.read_all',
          resource_type: 'quiz',
          resource_id: quiz.id,
          club_id: club?.id ?? null,
          club_status: club?.status ?? null,
        },
        req.log,
      );
      if (!readAll.allowed) {
        throw new AppError(403, 'FORBIDDEN', 'Vetëm stafi mund të shohë rezultatet e nxënësve.');
      }

      const { rows } = await db.query<{
        user_id: string;
        score_points: string;
        max_points: string;
        score_percent: string;
      } & Record<string, unknown>>(
        `SELECT id, quiz_id, user_id, attempt_number, status, score_points::text,
                max_points::text, score_percent::text, passed, started_at, submitted_at
         FROM club.quiz_attempts
         WHERE quiz_id = $1
         ORDER BY submitted_at DESC NULLS LAST, started_at DESC`,
        [quiz.id],
      );
      const profiles = await fetchUsersBatch(
        rows.map((row) => row.user_id),
        req.log,
      );
      return {
        attempts: rows.map((a) => ({
          ...serializeQuizDates(a),
          score_points: Number(a.score_points),
          max_points: Number(a.max_points),
          score_percent: Number(a.score_percent),
          user: profiles.get(a.user_id) ?? null,
        })),
      };
    },
  );
}
