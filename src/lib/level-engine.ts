import type { FastifyBaseLogger } from 'fastify';
import type pg from 'pg';
import { db } from './clients.js';
import { dispatchNotification, emitAuditLog } from './internal-clients.js';
import type { GamificationLevel } from '../schemas/common.js';

export const LEVEL_RANK: Record<GamificationLevel, number> = {
  easy: 1,
  medium: 2,
  hard: 3,
  legendary: 4,
};

export function hasRequiredLevel(
  current: GamificationLevel,
  required: GamificationLevel,
): boolean {
  return LEVEL_RANK[current] >= LEVEL_RANK[required];
}

export async function getStudentClubLevel(
  client: pg.Pool | pg.PoolClient,
  userId: string,
  clubLineageId: string,
): Promise<{
  current_level: GamificationLevel;
  unlocked_medium_at: string | null;
  unlocked_hard_at: string | null;
  unlocked_legendary_at: string | null;
  last_promoted_by: string | null;
}> {
  const { rows } = await client.query<{
    current_level: GamificationLevel;
    unlocked_medium_at: string | null;
    unlocked_hard_at: string | null;
    unlocked_legendary_at: string | null;
    last_promoted_by: string | null;
  }>(
    `SELECT current_level, unlocked_medium_at, unlocked_hard_at, unlocked_legendary_at, last_promoted_by
     FROM club.student_club_levels
     WHERE user_id = $1 AND club_lineage_id = $2`,
    [userId, clubLineageId],
  );
  if (rows.length === 0) {
    return {
      current_level: 'easy',
      unlocked_medium_at: null,
      unlocked_hard_at: null,
      unlocked_legendary_at: null,
      last_promoted_by: null,
    };
  }
  const r = rows[0];
  return {
    current_level: r.current_level,
    unlocked_medium_at: r.unlocked_medium_at ? new Date(r.unlocked_medium_at).toISOString() : null,
    unlocked_hard_at: r.unlocked_hard_at ? new Date(r.unlocked_hard_at).toISOString() : null,
    unlocked_legendary_at: r.unlocked_legendary_at
      ? new Date(r.unlocked_legendary_at).toISOString()
      : null,
    last_promoted_by: r.last_promoted_by,
  };
}

export type EasyToMediumReadiness = {
  school_required_materials_total: number;
  school_required_materials_completed: number;
  club_required_materials_total: number;
  club_required_materials_completed: number;
  school_required_quizzes_total: number;
  school_required_quizzes_passed: number;
  club_required_quizzes_total: number;
  club_required_quizzes_passed: number;
  total_passed_easy_quizzes: number;
  eligible_for_auto_promotion: boolean;
};

/**
 * Llogarit gatishmerine e nxenesit per kalimin automatik Easy -> Medium:
 *  1) Te gjitha materialet e detyrueshme Easy (Shtresa 1 & Shtresa 2 sipas material_lineage_id) completed.
 *  2) Te gjitha kuizet e detyrueshme Easy (Shtresa 1 & Shtresa 2) te kaluara (passed=true).
 *  3) Te pakten 1 kuiz Easy i publikuar i kaluar (ne Shtresen 1 ose 2), qe te mos kete promocion bosh.
 */
export async function evaluateEasyToMediumReadiness(
  client: pg.Pool | pg.PoolClient,
  userId: string,
  clubId: string,
  clubLineageId: string,
): Promise<EasyToMediumReadiness> {
  const [schoolMatRes, clubMatRes, schoolQuizRes, clubQuizRes, anyPassedRes] = await Promise.all([
    client.query<{ total: string; completed: string }>(
      `SELECT
         COUNT(*)::text AS total,
         COUNT(*) FILTER (WHERE p.status = 'completed')::text AS completed
       FROM club.school_didactic_materials sm
       JOIN club.school_didactic_modules m ON m.id = sm.module_id
       LEFT JOIN club.student_school_material_progress p
         ON p.school_material_id = sm.id AND p.user_id = $1
       WHERE sm.status = 'active'
         AND sm.visibility = 'published'
         AND m.status = 'active'
         AND sm.target_level = 'easy'
         AND sm.is_required_for_level_up = TRUE`,
      [userId],
    ),
    client.query<{ total: string; completed: string }>(
      `SELECT
         COUNT(*)::text AS total,
         COUNT(*) FILTER (WHERE EXISTS (
           SELECT 1
           FROM club.student_club_material_progress p
           JOIN club.materials m_hist ON m_hist.id = p.material_id
           WHERE p.user_id = $1
             AND p.status = 'completed'
             AND m_hist.material_lineage_id = m.material_lineage_id
         ))::text AS completed
       FROM club.materials m
       WHERE m.club_id = $2
         AND m.status = 'active'
         AND m.visibility IN ('club_only', 'school_public')
         AND m.target_level = 'easy'
         AND m.is_required_for_level_up = TRUE`,
      [userId, clubId],
    ),
    client.query<{ total: string; passed: string }>(
      `SELECT
         COUNT(*)::text AS total,
         COUNT(*) FILTER (WHERE EXISTS (
           SELECT 1 FROM club.quiz_attempts a
           WHERE a.quiz_id = q.id AND a.user_id = $1 AND a.status = 'submitted' AND a.passed = TRUE
         ))::text AS passed
       FROM club.quizzes q
       WHERE q.scope = 'school'
         AND q.status = 'active'
         AND q.visibility = 'published'
         AND q.target_level = 'easy'
         AND q.is_required_for_level_up = TRUE`,
      [userId],
    ),
    client.query<{ total: string; passed: string }>(
      `SELECT
         COUNT(*)::text AS total,
         COUNT(*) FILTER (WHERE EXISTS (
           SELECT 1 FROM club.quiz_attempts a
           WHERE a.quiz_id = q.id AND a.user_id = $1 AND a.status = 'submitted' AND a.passed = TRUE
         ))::text AS passed
       FROM club.quizzes q
       WHERE q.scope = 'club'
         AND q.club_lineage_id = $2
         AND q.status = 'active'
         AND q.visibility = 'published'
         AND q.target_level = 'easy'
         AND q.is_required_for_level_up = TRUE`,
      [userId, clubLineageId],
    ),
    client.query<{ count: string }>(
      `SELECT COUNT(DISTINCT q.id)::text AS count
       FROM club.quizzes q
       JOIN club.quiz_attempts a ON a.quiz_id = q.id
       WHERE a.user_id = $1
         AND a.status = 'submitted'
         AND a.passed = TRUE
         AND q.status = 'active'
         AND q.visibility = 'published'
         AND q.target_level = 'easy'
         AND (q.scope = 'school' OR (q.scope = 'club' AND q.club_lineage_id = $2))`,
      [userId, clubLineageId],
    ),
  ]);

  const sMatTotal = Number(schoolMatRes.rows[0].total);
  const sMatDone = Number(schoolMatRes.rows[0].completed);
  const cMatTotal = Number(clubMatRes.rows[0].total);
  const cMatDone = Number(clubMatRes.rows[0].completed);
  const sQuizTotal = Number(schoolQuizRes.rows[0].total);
  const sQuizDone = Number(schoolQuizRes.rows[0].passed);
  const cQuizTotal = Number(clubQuizRes.rows[0].total);
  const cQuizDone = Number(clubQuizRes.rows[0].passed);
  const totalPassed = Number(anyPassedRes.rows[0].count);

  const eligible =
    sMatDone >= sMatTotal &&
    cMatDone >= cMatTotal &&
    sQuizDone >= sQuizTotal &&
    cQuizDone >= cQuizTotal &&
    totalPassed >= 1;

  return {
    school_required_materials_total: sMatTotal,
    school_required_materials_completed: sMatDone,
    club_required_materials_total: cMatTotal,
    club_required_materials_completed: cMatDone,
    school_required_quizzes_total: sQuizTotal,
    school_required_quizzes_passed: sQuizDone,
    club_required_quizzes_total: cQuizTotal,
    club_required_quizzes_passed: cQuizDone,
    total_passed_easy_quizzes: totalPassed,
    eligible_for_auto_promotion: eligible,
  };
}

/**
 * Kontrollon dhe ekzekuton promocionin automatik Easy -> Medium per nje klub specifik
 * (idempotent, me lock transaksional). Nese nxenesi promovohet, dergon njoftim 'level_progression'.
 */
export async function tryAutoPromoteEasyToMedium(
  input: {
    userId: string;
    clubId: string;
    clubLineageId: string;
    clubName: string;
  },
  log: FastifyBaseLogger,
): Promise<{ promoted: boolean; newLevel: GamificationLevel }> {
  const client = await db.connect();
  let promoted = false;
  let readiness: EasyToMediumReadiness | null = null;
  try {
    await client.query('BEGIN');
    await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [
      `level:${input.userId}:${input.clubLineageId}`,
    ]);

    const levelRow = await client.query<{ current_level: GamificationLevel }>(
      `SELECT current_level FROM club.student_club_levels
       WHERE user_id = $1 AND club_lineage_id = $2
       FOR UPDATE`,
      [input.userId, input.clubLineageId],
    );
    const currentLevel: GamificationLevel = levelRow.rows[0]?.current_level ?? 'easy';
    if (currentLevel !== 'easy') {
      await client.query('COMMIT');
      return { promoted: false, newLevel: currentLevel };
    }

    readiness = await evaluateEasyToMediumReadiness(
      client,
      input.userId,
      input.clubId,
      input.clubLineageId,
    );
    if (!readiness.eligible_for_auto_promotion) {
      await client.query('COMMIT');
      return { promoted: false, newLevel: 'easy' };
    }

    await client.query(
      `INSERT INTO club.student_club_levels
         (user_id, club_lineage_id, current_level, unlocked_medium_at, last_promoted_by, updated_at)
       VALUES ($1, $2, 'medium', NOW(), NULL, NOW())
       ON CONFLICT (user_id, club_lineage_id) DO UPDATE
       SET current_level = 'medium',
           unlocked_medium_at = COALESCE(club.student_club_levels.unlocked_medium_at, NOW()),
           last_promoted_by = NULL,
           updated_at = NOW()`,
      [input.userId, input.clubLineageId],
    );

    await client.query(
      `INSERT INTO club.level_promotion_logs
         (user_id, club_lineage_id, club_id, from_level, to_level, promotion_mode,
          actor_id, evidence_snapshot, note)
       VALUES ($1, $2, $3, 'easy', 'medium', 'auto_easy_to_medium', NULL, $4::jsonb, $5)`,
      [
        input.userId,
        input.clubLineageId,
        input.clubId,
        JSON.stringify(readiness),
        'Promocion automatik pas përfundimit të Bazave Didaktike dhe testeve të nivelit Easy.',
      ],
    );

    await client.query('COMMIT');
    promoted = true;
  } catch (err) {
    await client.query('ROLLBACK');
    log.warn({ err, userId: input.userId, clubId: input.clubId }, 'Auto-promotion check failed.');
    return { promoted: false, newLevel: 'easy' };
  } finally {
    client.release();
  }

  if (promoted) {
    await dispatchNotification(
      {
        recipientUserIds: [input.userId],
        category: 'level_progression',
        title: `Urime! U ngjitët në nivelin Medium — ${input.clubName}`,
        body: `Përfunduat të gjitha Bazat Didaktike dhe testet e detyrueshme të nivelit Easy për klubin "${input.clubName}". Tani mund të krijoni projekte individuale/lëndore të nivelit Medium!`,
        payload: {
          club_id: input.clubId,
          club_lineage_id: input.clubLineageId,
          from_level: 'easy',
          to_level: 'medium',
          promotion_mode: 'auto_easy_to_medium',
        },
      },
      log,
    );
    await emitAuditLog(
      {
        actorId: null,
        action: 'level.auto_promoted',
        resourceType: 'level',
        resourceId: `${input.userId}:${input.clubLineageId}`,
        metadata: {
          club_id: input.clubId,
          from_level: 'easy',
          to_level: 'medium',
          evidence: readiness,
        },
      },
      log,
    );
    return { promoted: true, newLevel: 'medium' };
  }

  return { promoted: false, newLevel: 'easy' };
}

/**
 * Kur nxenesi perfundon nje material ose kuiz te Shtreses 1 (shkollor),
 * verifikon te gjitha klubet aktive ku eshte aktualisht ne nivelin Easy.
 */
export async function tryAutoPromoteUserAcrossActiveClubs(
  userId: string,
  log: FastifyBaseLogger,
): Promise<Array<{ club_id: string; club_name: string; new_level: GamificationLevel }>> {
  const { rows } = await db.query<{
    club_id: string;
    club_lineage_id: string;
    club_name: string;
  }>(
    `SELECT c.id AS club_id, c.club_lineage_id, c.name AS club_name
     FROM club.club_members cm
     JOIN club.clubs c ON c.id = cm.club_id
     WHERE cm.user_id = $1
       AND cm.status = 'active'
       AND cm.member_role IN ('student', 'coordinator')
       AND c.status = 'active'`,
    [userId],
  );

  const promotedClubs: Array<{ club_id: string; club_name: string; new_level: GamificationLevel }> = [];
  for (const club of rows) {
    const res = await tryAutoPromoteEasyToMedium(
      {
        userId,
        clubId: club.club_id,
        clubLineageId: club.club_lineage_id,
        clubName: club.club_name,
      },
      log,
    );
    if (res.promoted) {
      promotedClubs.push({
        club_id: club.club_id,
        club_name: club.club_name,
        new_level: res.newLevel,
      });
    }
  }
  return promotedClubs;
}
