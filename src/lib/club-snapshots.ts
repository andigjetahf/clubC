import type pg from 'pg';
import { db } from './clients.js';

export type MaterialProgressRecord = {
  status: 'in_progress' | 'completed';
  first_opened_at: string;
  last_opened_at: string;
  completed_at: string | null;
};

/**
 * Nderton nje fotografi statistikore (JSONB) te nje klubi specifik per ruajtje
 * ne club.club_reports (p.sh. per Raport Fillimi Viti merret nga previous_club_id).
 */
export async function captureClubStatsSnapshot(
  client: pg.Pool | pg.PoolClient,
  clubId: string,
): Promise<Record<string, unknown>> {
  const { rows } = await client.query<{
    club_id: string;
    club_name: string;
    academic_year_code: string;
    club_status: string;
    active_students: number;
    active_coordinators: number;
    active_teachers: number;
    modules_count: number;
    active_materials_count: number;
    projects_total: number;
    projects_submitted: number;
    projects_approved_or_evaluated: number;
    submissions_total: number;
    evaluations_total: number;
  }>(
    `SELECT
       c.id AS club_id,
       c.name AS club_name,
       ay.code AS academic_year_code,
       c.status AS club_status,
       (SELECT COUNT(*)::int FROM club.club_members m
        WHERE m.club_id = c.id AND m.status = 'active' AND m.member_role = 'student') AS active_students,
       (SELECT COUNT(*)::int FROM club.club_members m
        WHERE m.club_id = c.id AND m.status = 'active' AND m.member_role = 'coordinator') AS active_coordinators,
       (SELECT COUNT(*)::int FROM club.club_members m
        WHERE m.club_id = c.id AND m.status = 'active' AND m.member_role IN ('primary_teacher', 'mentor')) AS active_teachers,
       (SELECT COUNT(*)::int FROM club.modules mod WHERE mod.club_id = c.id) AS modules_count,
       (SELECT COUNT(*)::int FROM club.materials mat
        WHERE mat.club_id = c.id AND mat.status = 'active') AS active_materials_count,
       (SELECT COUNT(*)::int FROM club.projects p WHERE p.club_id = c.id) AS projects_total,
       (SELECT COUNT(*)::int FROM club.projects p
        WHERE p.club_id = c.id AND p.current_status = 'submitted') AS projects_submitted,
       (SELECT COUNT(*)::int FROM club.projects p
        WHERE p.club_id = c.id AND p.current_status IN ('approved', 'evaluated')) AS projects_approved_or_evaluated,
       (SELECT COUNT(*)::int FROM club.project_submissions ps
        JOIN club.projects p ON p.id = ps.project_id
        WHERE p.club_id = c.id) AS submissions_total,
       (SELECT COUNT(*)::int FROM club.evaluations e
        JOIN club.project_submissions ps ON ps.id = e.submission_id
        JOIN club.projects p ON p.id = ps.project_id
        WHERE p.club_id = c.id) AS evaluations_total
     FROM club.clubs c
     JOIN club.academic_years ay ON ay.id = c.academic_year_id
     WHERE c.id = $1`,
    [clubId],
  );

  if (rows.length === 0) {
    return { captured_at: new Date().toISOString() };
  }

  return {
    ...rows[0],
    captured_at: new Date().toISOString(),
  };
}

/**
 * Nderton nje fotografi te inventarit aktiv te pajisjeve sipas club_lineage_id
 * qe raportet vjetore te ruajne historikun e pandryshueshem te gjendjes teknike.
 */
export async function captureEquipmentSnapshot(
  client: pg.Pool | pg.PoolClient,
  clubLineageId: string,
): Promise<Array<Record<string, unknown>>> {
  const { rows } = await client.query<{
    id: string;
    name: string;
    asset_tag: string | null;
    category: string;
    quantity: number;
    unit: string;
    condition_status: string;
    location: string;
    notes: string;
  }>(
    `SELECT id, name, asset_tag, category, quantity, unit, condition_status, location, notes
     FROM club.club_equipment
     WHERE club_lineage_id = $1 AND status = 'active'
     ORDER BY category ASC, name ASC`,
    [clubLineageId],
  );
  return rows;
}

/**
 * Regjistron hapjen (in_progress) ose perfundimin (completed) e nje materiali
 * te Shtreses 1 (Bazat Didaktike te Pergjithshme).
 */
export async function recordSchoolMaterialProgress(
  userId: string,
  schoolMaterialId: string,
  mode: 'open' | 'complete',
): Promise<MaterialProgressRecord> {
  const { rows } =
    mode === 'complete'
      ? await db.query<MaterialProgressRecord>(
          `INSERT INTO club.student_school_material_progress
             (user_id, school_material_id, status, first_opened_at, last_opened_at, completed_at)
           VALUES ($1, $2, 'completed', NOW(), NOW(), NOW())
           ON CONFLICT (user_id, school_material_id) DO UPDATE
           SET status = 'completed',
               last_opened_at = NOW(),
               completed_at = COALESCE(club.student_school_material_progress.completed_at, NOW())
           RETURNING status, first_opened_at, last_opened_at, completed_at`,
          [userId, schoolMaterialId],
        )
      : await db.query<MaterialProgressRecord>(
          `INSERT INTO club.student_school_material_progress
             (user_id, school_material_id, status, first_opened_at, last_opened_at, completed_at)
           VALUES ($1, $2, 'in_progress', NOW(), NOW(), NULL)
           ON CONFLICT (user_id, school_material_id) DO UPDATE
           SET last_opened_at = NOW()
           RETURNING status, first_opened_at, last_opened_at, completed_at`,
          [userId, schoolMaterialId],
        );

  const row = rows[0];
  return {
    status: row.status,
    first_opened_at: new Date(row.first_opened_at).toISOString(),
    last_opened_at: new Date(row.last_opened_at).toISOString(),
    completed_at: row.completed_at ? new Date(row.completed_at).toISOString() : null,
  };
}

/**
 * Regjistron hapjen (in_progress) ose perfundimin (completed) e nje materiali
 * te Shtreses 2 (material didaktik i klubit).
 */
export async function recordClubMaterialProgress(
  userId: string,
  clubId: string,
  materialId: string,
  mode: 'open' | 'complete',
): Promise<MaterialProgressRecord> {
  const { rows } =
    mode === 'complete'
      ? await db.query<MaterialProgressRecord>(
          `INSERT INTO club.student_club_material_progress
             (user_id, material_id, club_id, status, first_opened_at, last_opened_at, completed_at)
           VALUES ($1, $2, $3, 'completed', NOW(), NOW(), NOW())
           ON CONFLICT (user_id, material_id) DO UPDATE
           SET status = 'completed',
               last_opened_at = NOW(),
               completed_at = COALESCE(club.student_club_material_progress.completed_at, NOW())
           RETURNING status, first_opened_at, last_opened_at, completed_at`,
          [userId, materialId, clubId],
        )
      : await db.query<MaterialProgressRecord>(
          `INSERT INTO club.student_club_material_progress
             (user_id, material_id, club_id, status, first_opened_at, last_opened_at, completed_at)
           VALUES ($1, $2, $3, 'in_progress', NOW(), NOW(), NULL)
           ON CONFLICT (user_id, material_id) DO UPDATE
           SET last_opened_at = NOW()
           RETURNING status, first_opened_at, last_opened_at, completed_at`,
          [userId, materialId, clubId],
        );

  const row = rows[0];
  return {
    status: row.status,
    first_opened_at: new Date(row.first_opened_at).toISOString(),
    last_opened_at: new Date(row.last_opened_at).toISOString(),
    completed_at: row.completed_at ? new Date(row.completed_at).toISOString() : null,
  };
}
