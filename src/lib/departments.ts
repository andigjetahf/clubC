import type { FastifyBaseLogger } from 'fastify';
import type pg from 'pg';
import { db, redis } from './clients.js';
import { AppError } from './errors.js';
import {
  fetchUserIdsByRoles,
  fetchUsersBatch,
  type DynamicSettings,
} from './internal-clients.js';
import type { SchoolRole } from '../schemas/common.js';

// Celesi i cache-it ne Redis DB 0 per listen e departamenteve (invalidohet menjehere ne POST/PATCH/DELETE)
const DEPARTMENTS_CACHE_KEY = 'clubc:departments:all';

export type DepartmentRow = {
  id: string;
  code: string;
  slug: string;
  name: string;
  description: string;
  head_user_id: string | null;
  max_clubs_per_student: number | null;
  max_projects_per_student: number | null;
  default_team_min: number | null;
  default_team_max: number | null;
  is_active: boolean;
  archived_at: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
};

export type EffectiveDepartmentLimits = {
  max_clubs_per_student: number;
  max_projects_per_student: number;
  default_team_min: number;
  default_team_max: number;
};

type DbExecutor = pg.Pool | pg.PoolClient;

export function serializeDepartmentRow(row: DepartmentRow): DepartmentRow {
  return {
    ...row,
    max_clubs_per_student:
      row.max_clubs_per_student !== null ? Number(row.max_clubs_per_student) : null,
    max_projects_per_student:
      row.max_projects_per_student !== null ? Number(row.max_projects_per_student) : null,
    default_team_min: row.default_team_min !== null ? Number(row.default_team_min) : null,
    default_team_max: row.default_team_max !== null ? Number(row.default_team_max) : null,
    archived_at: row.archived_at ? new Date(row.archived_at).toISOString() : null,
    created_at: new Date(row.created_at).toISOString(),
    updated_at: new Date(row.updated_at).toISOString(),
  };
}

/**
 * Invalidon cache-in e departamenteve ne Redis DB 0 (jo-bllokues).
 */
export async function invalidateDepartmentsCache(log?: FastifyBaseLogger): Promise<void> {
  try {
    if (redis.status === 'wait') await redis.connect();
    await redis.del(DEPARTMENTS_CACHE_KEY);
  } catch (err) {
    log?.warn({ err, key: DEPARTMENTS_CACHE_KEY }, 'Failed to invalidate departments cache in Redis DB 0.');
  }
}

/**
 * Kthen te gjitha departamentet nga Redis cache (TTL 60s) ose direkt nga PostgreSQL.
 */
export async function listDepartmentsCached(
  includeArchived: boolean,
  log?: FastifyBaseLogger,
): Promise<DepartmentRow[]> {
  let all: DepartmentRow[] | null = null;
  try {
    if (redis.status === 'wait') await redis.connect();
    const cached = await redis.get(DEPARTMENTS_CACHE_KEY);
    if (cached) {
      all = JSON.parse(cached) as DepartmentRow[];
    }
  } catch (err) {
    log?.warn({ err }, 'Redis read failed for departments cache; querying PostgreSQL directly.');
  }

  if (!all) {
    const { rows } = await db.query<DepartmentRow>(
      `SELECT id, code, slug, name, description, head_user_id,
              max_clubs_per_student, max_projects_per_student,
              default_team_min, default_team_max,
              is_active, archived_at, created_by, created_at, updated_at
       FROM club.departments
       ORDER BY is_active DESC, name ASC`,
    );
    all = rows.map(serializeDepartmentRow);
    try {
      if (redis.status === 'wait') await redis.connect();
      await redis.set(DEPARTMENTS_CACHE_KEY, JSON.stringify(all), 'EX', 60);
    } catch {
      // Injoro gabimin e shkrimit ne cache
    }
  }

  return includeArchived ? all : all.filter((d) => d.is_active);
}

/**
 * Ngarkon nje departament sipas ID-se (ose hedh 404 DEPARTMENT_NOT_FOUND).
 */
export async function getDepartmentById(
  departmentId: string,
  executor: DbExecutor = db,
  options?: { forUpdate?: boolean; requireActive?: boolean },
): Promise<DepartmentRow> {
  const lockSql = options?.forUpdate ? 'FOR UPDATE' : '';
  const { rows } = await executor.query<DepartmentRow>(
    `SELECT id, code, slug, name, description, head_user_id,
            max_clubs_per_student, max_projects_per_student,
            default_team_min, default_team_max,
            is_active, archived_at, created_by, created_at, updated_at
     FROM club.departments
     WHERE id = $1
     ${lockSql}`,
    [departmentId],
  );
  if (rows.length === 0) {
    throw new AppError(404, 'DEPARTMENT_NOT_FOUND', 'Departamenti nuk u gjet.');
  }
  const dept = serializeDepartmentRow(rows[0]);
  if (options?.requireActive && !dept.is_active) {
    throw new AppError(409, 'DEPARTMENT_ARCHIVED', 'Ky departament është arkivuar dhe nuk pranon lidhje të reja.');
  }
  return dept;
}

/**
 * Llogarit kufijte efektive te departamentit duke kombinuar vlerat e club.departments
 * me fallback-et globale nga core.system_settings.
 */
export function resolveEffectiveDepartmentLimits(
  department: Pick<
    DepartmentRow,
    'max_clubs_per_student' | 'max_projects_per_student' | 'default_team_min' | 'default_team_max'
  >,
  globalSettings: DynamicSettings,
): EffectiveDepartmentLimits {
  const maxClubs =
    department.max_clubs_per_student !== null
      ? department.max_clubs_per_student
      : globalSettings.max_clubs_per_student;
  const maxProjects =
    department.max_projects_per_student !== null
      ? department.max_projects_per_student
      : globalSettings.max_projects_per_student;

  // Per medium/hard default-i vjen nga departamenti (brenda 1..6), fallback global 2..5
  const rawMin =
    department.default_team_min !== null
      ? department.default_team_min
      : globalSettings.default_project_team_min;
  const rawMax =
    department.default_team_max !== null
      ? department.default_team_max
      : globalSettings.default_project_team_max;
  const teamMin = Math.max(1, Math.min(rawMin, 6));
  const teamMax = Math.max(teamMin, Math.min(rawMax, 6));

  return {
    max_clubs_per_student: maxClubs,
    max_projects_per_student: maxProjects,
    default_team_min: teamMin,
    default_team_max: teamMax,
  };
}

/**
 * Verifikon nese perdoruesi aktual eshte Shefi aktiv i departamentit (Opsioni A:
 * duhet te kete rolin AD `Shef_Departamenti` DHE te jete `head_user_id` i departamentit).
 */
export async function isDepartmentHeadForUser(
  departmentId: string,
  user: { id: string; schoolRole: SchoolRole },
  executor: DbExecutor = db,
): Promise<boolean> {
  if (user.schoolRole !== 'Shef_Departamenti') {
    return false;
  }
  const { rows } = await executor.query(
    `SELECT 1 FROM club.departments
     WHERE id = $1 AND head_user_id = $2 AND is_active = TRUE
     LIMIT 1`,
    [departmentId, user.id],
  );
  return rows.length > 0;
}

/**
 * Kthen ID-te e departamenteve aktive qe drejton nje Shef_Departamenti.
 */
export async function fetchHeadedDepartmentIds(
  userId: string,
  schoolRole: SchoolRole,
  executor: DbExecutor = db,
): Promise<string[]> {
  if (schoolRole !== 'Shef_Departamenti') {
    return [];
  }
  const { rows } = await executor.query<{ id: string }>(
    `SELECT id FROM club.departments
     WHERE head_user_id = $1 AND is_active = TRUE`,
    [userId],
  );
  return rows.map((r) => r.id);
}

/**
 * Zgjidh marresit e njoftimeve per nje departament specifik:
 *   1) Nese departamenti ka `head_user_id` aktiv ne AD me rolin `Shef_Departamenti`,
 *      njoftohet vetem ai.
 *   2) Perndryshe (head_user_id IS NULL, i caktivizuar ne AD, ose jo Shef_Departamenti),
 *      njoftimet bien automatikisht te Admin-et aktive (asnje shef i departamenteve te tjera).
 */
export async function fetchDepartmentHeadOrAdminFallbackIds(
  departmentId: string,
  log: FastifyBaseLogger,
): Promise<string[]> {
  const { rows } = await db.query<{ head_user_id: string | null }>(
    `SELECT head_user_id FROM club.departments WHERE id = $1 AND is_active = TRUE`,
    [departmentId],
  );
  const headUserId = rows[0]?.head_user_id ?? null;

  if (headUserId) {
    const users = await fetchUsersBatch([headUserId], log);
    const headUser = users.get(headUserId);
    if (headUser && headUser.is_active && headUser.school_role === 'Shef_Departamenti') {
      return [headUser.id];
    }
    log.warn(
      { departmentId, headUserId, active: headUser?.is_active ?? false, role: headUser?.school_role ?? null },
      'Assigned department head is missing, inactive in AD, or lacks Shef_Departamenti role; falling back to Admin.',
    );
  }

  const admins = await fetchUserIdsByRoles(['Admin'], log);
  if (admins.length > 0 && !headUserId) {
    log.warn(
      { departmentId, fallbackAdminCount: admins.length },
      'Department has no assigned head_user_id; falling back to active Admins for approval notification.',
    );
  }
  return admins;
}

/**
 * Zbaton kufirin `max_projects_per_student` per nxenes brenda nje departamenti
 * ne vitin shkollor aktiv (te gjitha nivelet medium, hard, legendary; vetem leader/member, jo mentor).
 * Numërohen vetëm projektet e pa-mbyllura: draft, submitted, needs_revision.
 */
export async function enforceStudentProjectQuota(
  client: pg.PoolClient,
  input: {
    userId: string;
    academicYearId: string;
    departmentId: string;
    maxProjectsPerStudent: number;
    excludeProjectId?: string;
    actorIsSelf?: boolean;
  },
): Promise<number> {
  const params: unknown[] = [input.userId, input.academicYearId, input.departmentId];
  let excludeSql = '';
  if (input.excludeProjectId) {
    params.push(input.excludeProjectId);
    excludeSql = `AND p.id <> $${params.length}::uuid`;
  }

  const { rows } = await client.query<{ count: string }>(
    `SELECT COUNT(DISTINCT p.id)::text AS count
     FROM club.projects p
     JOIN club.clubs c ON c.id = p.club_id
     JOIN club.project_members pm ON pm.project_id = p.id
     WHERE pm.user_id = $1::uuid
       AND pm.team_role IN ('leader', 'member')
       AND p.academic_year_id = $2::uuid
       AND c.department_id = $3::uuid
       AND p.current_status IN ('draft', 'submitted', 'needs_revision')
       ${excludeSql}`,
    params,
  );
  const activeCount = Number(rows[0].count);
  if (activeCount >= input.maxProjectsPerStudent) {
    throw new AppError(
      409,
      'MAX_PROJECTS_REACHED',
      input.actorIsSelf
        ? `Keni arritur kufirin maksimal prej ${input.maxProjectsPerStudent} projektesh aktive në këtë departament për vitin shkollor aktual.`
        : `Nxënësi ka arritur kufirin maksimal prej ${input.maxProjectsPerStudent} projektesh aktive në këtë departament për vitin shkollor aktual.`,
    );
  }
  return activeCount;
}

/**
 * Kontrollon nese klubi i kaluar ne kerkese ka nje departament qe drejtohet nga perdoruesi aktual
 * dhe kthen vleren booleane per flamurin `is_department_head` qe i dergohet routeC.
 */
export async function resolveIsDepartmentHeadForClub(
  clubId: string,
  user: { id: string; schoolRole: SchoolRole },
  executor: DbExecutor = db,
): Promise<boolean> {
  if (user.schoolRole !== 'Shef_Departamenti') {
    return false;
  }
  const { rows } = await executor.query(
    `SELECT 1
     FROM club.clubs c
     JOIN club.departments d ON d.id = c.department_id
     WHERE c.id = $1 AND d.head_user_id = $2 AND d.is_active = TRUE
     LIMIT 1`,
    [clubId, user.id],
  );
  return rows.length > 0;
}
