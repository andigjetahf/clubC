import type { FastifyBaseLogger } from 'fastify';
import { env } from '../config/env.js';
import { authRedis, redis } from './clients.js';
import { AppError } from './errors.js';
import type { SchoolRole } from '../schemas/common.js';

export type ClubRoleCode =
  | 'Mesues_Primar'
  | 'Mesues_Mentor'
  | 'Koordinator_Klubi'
  | 'Leader_Projekti'
  | 'Mesues'
  | 'Nxenes';
export type MemberRoleDb = 'primary_teacher' | 'mentor' | 'coordinator' | 'student';

/**
 * Konverton rolin ne club.club_members ne kodin zyrtar te route.roles.
 */
export function memberRoleToRouteCode(role: MemberRoleDb): ClubRoleCode {
  if (role === 'primary_teacher') return 'Mesues_Primar';
  if (role === 'mentor') return 'Mesues_Mentor';
  if (role === 'coordinator') return 'Koordinator_Klubi';
  return 'Nxenes';
}

export type RbacCheckRequest = {
  user_id: string;
  school_role: SchoolRole;
  action: string;
  resource_type:
    | 'system'
    | 'academic_year'
    | 'club'
    | 'module'
    | 'material'
    | 'school_material'
    | 'equipment'
    | 'quiz'
    | 'level'
    | 'project'
    | 'submission'
    | 'file'
    | 'report'
    | 'purchase_order'
    | 'equipment_reservation'
    | 'catalog_topic'
    | 'catalog_match'
    | 'project_gate'
    | 'project_commission'
    | 'department';
  resource_id?: string | null;
  club_id?: string | null;
  club_status?: 'draft' | 'pending_approval' | 'active' | 'rejected' | 'archived' | null;
  visibility?: 'club_only' | 'school_public' | 'draft' | 'scheduled' | null;
  is_team_member?: boolean;
  // Flamur konteksti qe clubC kalon nga club.departments.head_user_id
  is_department_head?: boolean;
};

export type RbacDecision = {
  allowed: boolean;
  reason: string;
  policy_version: number;
  effective_club_role: ClubRoleCode | null;
};

export type DynamicSettings = {
  max_clubs_per_student: number;
  max_projects_per_student: number;
  max_upload_size_mb: number;
  allowed_upload_extensions: string[];
  default_project_team_min: number;
  default_project_team_max: number;
  presigned_put_ttl_seconds: number;
  presigned_get_ttl_seconds: number;
};

const DEFAULT_SETTINGS: DynamicSettings = {
  max_clubs_per_student: 3,
  max_projects_per_student: 2,
  max_upload_size_mb: env.MAX_UPLOAD_SIZE_MB,
  allowed_upload_extensions: [
    'pdf',
    'docx',
    'pptx',
    'zip',
    'png',
    'jpg',
    'jpeg',
    'webp',
    'gif',
    'mp4',
    'webm',
    'txt',
    'md',
  ],
  default_project_team_min: 2,
  default_project_team_max: 5,
  presigned_put_ttl_seconds: env.PRESIGNED_PUT_TTL_SECONDS,
  presigned_get_ttl_seconds: env.PRESIGNED_GET_TTL_SECONDS,
};

export type UserSummary = {
  id: string;
  username: string;
  email: string | null;
  full_name: string;
  school_role: SchoolRole;
  ad_ou: string | null;
  is_active: boolean;
};

async function fetchJsonWithTimeout<T>(
  url: string,
  init: RequestInit,
  timeoutMs = env.INTERNAL_FETCH_TIMEOUT_MS,
): Promise<{ ok: boolean; status: number; data: T | null; errorBody?: { code?: string; message?: string } }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      ...init,
      headers: {
        Accept: 'application/json',
        'X-Internal-Service-Token': env.INTERNAL_SERVICE_TOKEN,
        ...(init.headers ?? {}),
      },
      signal: controller.signal,
    });
    if (!response.ok) {
      let errorBody: { code?: string; message?: string } | undefined;
      try {
        errorBody = (await response.json()) as { code?: string; message?: string };
      } catch {
        // Ignore parse error
      }
      return { ok: false, status: response.status, data: null, errorBody };
    }
    const data = (await response.json()) as T;
    return { ok: true, status: response.status, data };
  } catch {
    return { ok: false, status: 0, data: null };
  } finally {
    clearTimeout(timer);
  }
}

export async function checkRbac(
  input: RbacCheckRequest,
  log: FastifyBaseLogger,
): Promise<RbacDecision> {
  const result = await fetchJsonWithTimeout<RbacDecision>(
    `${env.ROUTEC_INTERNAL_URL}/internal/rbac/check`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    },
  );
  if (!result.ok || !result.data) {
    log.warn({ status: result.status, action: input.action }, 'routeC unavailable during RBAC check.');
    return {
      allowed: false,
      reason: 'RBAC_UNAVAILABLE',
      policy_version: 0,
      effective_club_role: null,
    };
  }
  return result.data;
}

/**
 * Vlereson disa leje RBAC ne nje thirrje te vetme HTTP drejt routeC
 * (POST /internal/rbac/batch-check). Nese routeC nuk pergjigjet, fail-closed (false).
 */
export async function batchCheckRbac(
  checks: RbacCheckRequest[],
  log: FastifyBaseLogger,
): Promise<RbacDecision[]> {
  if (checks.length === 0) return [];
  const result = await fetchJsonWithTimeout<{ results: RbacDecision[] }>(
    `${env.ROUTEC_INTERNAL_URL}/internal/rbac/batch-check`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ checks }),
    },
  );
  if (!result.ok || !result.data || !Array.isArray(result.data.results)) {
    log.warn({ status: result.status, count: checks.length }, 'routeC unavailable during batch RBAC check.');
    return checks.map(() => ({
      allowed: false,
      reason: 'RBAC_UNAVAILABLE',
      policy_version: 0,
      effective_club_role: null,
    }));
  }
  return result.data.results;
}

export async function assertRbac(
  input: RbacCheckRequest,
  log: FastifyBaseLogger,
): Promise<RbacDecision> {
  const decision = await checkRbac(input, log);
  if (!decision.allowed) {
    if (decision.reason === 'CLUB_ARCHIVED') {
      throw new AppError(409, 'CLUB_ARCHIVED', 'This club is archived and read-only.');
    }
    if (decision.reason === 'RBAC_UNAVAILABLE') {
      throw new AppError(503, 'RBAC_UNAVAILABLE', 'Authorization service is temporarily unavailable.');
    }
    throw new AppError(403, 'FORBIDDEN', `Action denied (${decision.reason}).`);
  }
  return decision;
}

/**
 * Ndihmues per retry te shkurter per thirrjet e brendshme pas COMMIT (vetem per
 * gabime tranziente rrjeti/5xx; nuk riperserit kurre gabime validimi 4xx).
 */
async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

export async function syncClubRoleAssignment(
  input: {
    clubId: string;
    userId: string;
    roleCode: ClubRoleCode;
    grantedBy: string;
    expiresAt?: string | null;
    overrides?: Array<{ permission_code: string; effect: 'allow' | 'deny' }>;
  },
  log: FastifyBaseLogger,
): Promise<void> {
  const retryDelays = [0, 150, 300];
  let lastResult: { ok: boolean; status: number; data: unknown; errorBody?: { code?: string; message?: string } } = {
    ok: false,
    status: 0,
    data: null,
  };

  for (let attempt = 0; attempt < retryDelays.length; attempt++) {
    if (retryDelays[attempt] > 0) {
      await sleep(retryDelays[attempt]);
    }
    lastResult = await fetchJsonWithTimeout(
      `${env.ROUTEC_INTERNAL_URL}/internal/rbac/clubs/${encodeURIComponent(input.clubId)}/assignments/${encodeURIComponent(input.userId)}`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          role_code: input.roleCode,
          granted_by: input.grantedBy,
          expires_at: input.expiresAt ?? null,
          ...(input.overrides ? { overrides: input.overrides } : {}),
        }),
      },
    );
    if (lastResult.ok || (lastResult.status >= 400 && lastResult.status < 500)) {
      break;
    }
    log.warn(
      { attempt: attempt + 1, status: lastResult.status, clubId: input.clubId, userId: input.userId },
      'Transient failure syncing club role in routeC; retrying.',
    );
  }

  if (!lastResult.ok) {
    log.error({ status: lastResult.status, clubId: input.clubId, userId: input.userId }, 'Failed to sync club role in routeC.');
    if (lastResult.status === 400) {
      throw new AppError(
        400,
        lastResult.errorBody?.code ?? 'INVALID_ROLE_ASSIGNMENT',
        lastResult.errorBody?.message ?? 'Invalid role assignment or non-delegable override.',
      );
    }
    throw new AppError(503, 'RBAC_SYNC_FAILED', 'Unable to synchronize role assignment with routeC.');
  }
}

export type ClubAssignmentSummary = {
  id: string;
  user_id: string;
  club_id: string;
  role_code: ClubRoleCode;
  overrides: Array<{
    permission_code: string;
    effect: 'allow' | 'deny';
    is_delegable: boolean;
  }>;
};

/**
 * Lexon caktimet aktive te roleve dhe overrides e deleguara nga routeC
 * (GET /internal/rbac/clubs/:clubId/assignments). Kthen null nese routeC eshte
 * i paarritshëm qe thirresit te zgjedhin fail-closed ose degradim te qete.
 */
export async function fetchClubAssignments(
  clubId: string,
  log: FastifyBaseLogger,
): Promise<Map<string, ClubAssignmentSummary> | null> {
  const result = await fetchJsonWithTimeout<{ assignments?: ClubAssignmentSummary[] }>(
    `${env.ROUTEC_INTERNAL_URL}/internal/rbac/clubs/${encodeURIComponent(clubId)}/assignments`,
    { method: 'GET' },
  );
  if (!result.ok || !result.data || !Array.isArray(result.data.assignments)) {
    log.warn({ status: result.status, clubId }, 'routeC club assignments unavailable.');
    return null;
  }
  const map = new Map<string, ClubAssignmentSummary>();
  for (const assignment of result.data.assignments) {
    map.set(assignment.user_id, assignment);
  }
  return map;
}

export async function revokeClubRoleAssignment(
  input: { clubId: string; userId: string; actorId: string },
  log: FastifyBaseLogger,
): Promise<void> {
  const url = `${env.ROUTEC_INTERNAL_URL}/internal/rbac/clubs/${encodeURIComponent(input.clubId)}/assignments/${encodeURIComponent(input.userId)}?actor_id=${encodeURIComponent(input.actorId)}`;
  const retryDelays = [0, 150, 300];
  let lastResult: { ok: boolean; status: number; data: unknown } = { ok: false, status: 0, data: null };

  for (let attempt = 0; attempt < retryDelays.length; attempt++) {
    if (retryDelays[attempt] > 0) {
      await sleep(retryDelays[attempt]);
    }
    lastResult = await fetchJsonWithTimeout(url, {
      method: 'DELETE',
      headers: { 'X-Actor-Id': input.actorId },
    });
    // 404 eshte e pranueshme gjate fshirjes (nese assignment nuk ekzistonte me)
    if (lastResult.ok || lastResult.status === 404 || (lastResult.status >= 400 && lastResult.status < 500)) {
      break;
    }
    log.warn(
      { attempt: attempt + 1, status: lastResult.status, clubId: input.clubId, userId: input.userId },
      'Transient failure revoking club role in routeC; retrying.',
    );
  }

  if (!lastResult.ok && lastResult.status !== 404) {
    log.error({ status: lastResult.status, clubId: input.clubId, userId: input.userId }, 'Failed to revoke club role in routeC.');
    throw new AppError(503, 'RBAC_SYNC_FAILED', 'Unable to revoke role assignment in routeC.');
  }
}

/**
 * Lexon cilesimet dinamike nga endpoint-i i brendshem i backendC (GET /internal/settings)
 * duke i ruajtur ne cache ne Redis DB 0 (`clubc:settings:public`, TTL 60s).
 * Invalidohet menjehere nga backendC sa here Admini ndryshon nje cilesim.
 * Nese backendC nuk pergjigjet, perdor fallback-et e sigurta nga .env.
 */
export async function fetchDynamicSettings(
  _accessToken: string | undefined,
  log: FastifyBaseLogger,
): Promise<DynamicSettings> {
  const cacheKey = 'clubc:settings:public';
  try {
    if (redis.status === 'wait') await redis.connect();
    const cached = await redis.get(cacheKey);
    if (cached) {
      const parsed = JSON.parse(cached) as Partial<DynamicSettings>;
      // Rifresko cache-in nese mungojne fushat e reja (gjate deploy-it gradual)
      if (
        typeof parsed.presigned_put_ttl_seconds === 'number' &&
        typeof parsed.presigned_get_ttl_seconds === 'number' &&
        typeof parsed.max_projects_per_student === 'number'
      ) {
        return { ...DEFAULT_SETTINGS, ...parsed };
      }
    }
  } catch {
    // Fallback te backendC ose vlerat default
  }

  // Thirrje e brendshme sherbim-me-sherbim per te marre edhe cilesimet jo-publike (TTL)
  const result = await fetchJsonWithTimeout<{
    settings?: Array<{ key: string; value: unknown }>;
  }>(`${env.BACKENDC_INTERNAL_URL}/internal/settings`, { method: 'GET' });

  if (!result.ok || !result.data) {
    log.warn(
      { status: result.status },
      'backendC internal settings unavailable; using safe fallback defaults.',
    );
    return DEFAULT_SETTINGS;
  }

  const merged: DynamicSettings = { ...DEFAULT_SETTINGS };
  for (const s of result.data.settings ?? []) {
    if (s.key === 'max_clubs_per_student' && typeof s.value === 'number') {
      merged.max_clubs_per_student = s.value;
    } else if (
      s.key === 'max_projects_per_student' &&
      typeof s.value === 'number' &&
      Number.isInteger(s.value) &&
      s.value > 0
    ) {
      merged.max_projects_per_student = s.value;
    } else if (s.key === 'max_upload_size_mb' && typeof s.value === 'number') {
      merged.max_upload_size_mb = s.value;
    } else if (s.key === 'allowed_upload_extensions' && Array.isArray(s.value)) {
      merged.allowed_upload_extensions = s.value
        .filter((x): x is string => typeof x === 'string')
        .map((x) => x.toLowerCase());
    } else if (s.key === 'default_project_team_min' && typeof s.value === 'number') {
      merged.default_project_team_min = s.value;
    } else if (s.key === 'default_project_team_max' && typeof s.value === 'number') {
      // Kufizim mbrojtes 2-5 edhe ne konsumim perputhur me dbC
      merged.default_project_team_max = Math.min(Math.max(s.value, 2), 5);
    } else if (
      s.key === 'presigned_put_ttl_seconds' &&
      typeof s.value === 'number' &&
      Number.isInteger(s.value) &&
      s.value > 0
    ) {
      merged.presigned_put_ttl_seconds = s.value;
    } else if (
      s.key === 'presigned_get_ttl_seconds' &&
      typeof s.value === 'number' &&
      Number.isInteger(s.value) &&
      s.value > 0
    ) {
      merged.presigned_get_ttl_seconds = s.value;
    }
  }

  try {
    if (redis.status === 'wait') await redis.connect();
    await redis.set(cacheKey, JSON.stringify(merged), 'EX', 60);
  } catch {
    // Injoro gabimin e shkrimit ne cache
  }
  return merged;
}

export async function dispatchNotification(
  input: {
    recipientUserIds: string[];
    category:
      | 'enrollment'
      | 'submission'
      | 'evaluation'
      | 'material'
      | 'system'
      | 'club_approval'
      | 'club_report'
      | 'level_progression'
      | 'purchase_order'
      | 'equipment_reservation'
      | 'catalog_match'
      | 'project_gate'
      | 'commission_evaluation';
    title: string;
    body: string;
    payload?: Record<string, unknown>;
  },
  log: FastifyBaseLogger,
): Promise<void> {
  if (input.recipientUserIds.length === 0) return;
  const result = await fetchJsonWithTimeout(
    `${env.BACKENDC_INTERNAL_URL}/internal/notifications/dispatch`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        recipient_user_ids: Array.from(new Set(input.recipientUserIds)),
        category: input.category,
        title: input.title,
        body: input.body,
        payload: input.payload ?? {},
      }),
    },
  );
  if (!result.ok) {
    log.warn({ status: result.status, title: input.title }, 'Notification dispatch failed (non-blocking).');
  }
}

export async function emitAuditLog(
  input: {
    actorId: string | null;
    action: string;
    resourceType: string;
    resourceId?: string | null;
    metadata?: Record<string, unknown>;
  },
  log: FastifyBaseLogger,
): Promise<void> {
  const result = await fetchJsonWithTimeout(
    `${env.BACKENDC_INTERNAL_URL}/internal/audit-logs`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        actor_id: input.actorId,
        service: 'clubC',
        action: input.action,
        resource_type: input.resourceType,
        resource_id: input.resourceId ?? null,
        metadata: input.metadata ?? {},
      }),
    },
  );
  if (!result.ok) {
    log.warn({ status: result.status, action: input.action }, 'Global audit log emit failed (non-blocking).');
  }
}

/**
 * Regjistron nje ekzekutim te detyrave ne sfond te worker-it ne backendC
 * (`core.background_jobs_log`) ne menyre jo-bllokuese.
 */
export async function emitBackgroundJobLog(
  input: {
    jobType: string;
    queueJobId: string;
    status: 'queued' | 'running' | 'completed' | 'failed';
    errorMessage?: string | null;
    startedAt?: string | null;
    finishedAt?: string | null;
  },
  log: FastifyBaseLogger,
): Promise<void> {
  const result = await fetchJsonWithTimeout(
    `${env.BACKENDC_INTERNAL_URL}/internal/jobs/log`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        job_type: input.jobType,
        queue_job_id: input.queueJobId,
        status: input.status,
        error_message: input.errorMessage ?? null,
        started_at: input.startedAt ?? null,
        finished_at: input.finishedAt ?? null,
      }),
    },
  );
  if (!result.ok) {
    log.warn(
      { status: result.status, jobType: input.jobType, jobStatus: input.status },
      'Background job log emit failed (non-blocking).',
    );
  }
}

export async function fetchUsersBatch(
  ids: string[],
  log: FastifyBaseLogger,
): Promise<Map<string, UserSummary>> {
  const map = new Map<string, UserSummary>();
  const uniqueIds = Array.from(new Set(ids.filter(Boolean)));
  if (uniqueIds.length === 0) return map;

  for (let i = 0; i < uniqueIds.length; i += 200) {
    const chunk = uniqueIds.slice(i, i + 200);
    const result = await fetchJsonWithTimeout<{ users: UserSummary[] }>(
      `${env.AUTHC_INTERNAL_URL}/internal/users/batch?ids=${encodeURIComponent(chunk.join(','))}`,
      { method: 'GET' },
    );
    if (!result.ok || !result.data) {
      log.warn({ status: result.status }, 'authC batch user enrichment unavailable.');
      continue;
    }
    for (const user of result.data.users) {
      map.set(user.id, user);
    }
  }
  return map;
}

/**
 * Lexon nje perdorues te vetem sipas UUID nga authC duke dalluar qarte
 * 404 (USER_NOT_FOUND) nga 503 (AUTHC_UNAVAILABLE) per kontrollet strikte te roleve.
 */
export async function fetchUserByIdStrict(
  userId: string,
  log: FastifyBaseLogger,
): Promise<UserSummary | null> {
  const result = await fetchJsonWithTimeout<{ users: UserSummary[] }>(
    `${env.AUTHC_INTERNAL_URL}/internal/users/batch?ids=${encodeURIComponent(userId)}`,
    { method: 'GET' },
  );
  if (!result.ok || !result.data) {
    log.warn({ status: result.status, userId }, 'authC /internal/users/batch unavailable.');
    throw new AppError(
      503,
      'AUTHC_UNAVAILABLE',
      'Shërbimi i përdoruesve (authC) nuk është i disponueshëm aktualisht.',
    );
  }
  return result.data.users.find((u) => u.id === userId) ?? null;
}

/**
 * Kerkon nje perdorues sipas username-it ne authC (GET /internal/users/by-username)
 * qe POST /api/v1/clubs/:clubId/members te pranoje si UUID, ashtu edhe username.
 */
export async function fetchUserByUsername(
  username: string,
  log: FastifyBaseLogger,
): Promise<UserSummary | null> {
  const trimmed = username.trim();
  if (!trimmed) return null;
  const result = await fetchJsonWithTimeout<{ user: UserSummary }>(
    `${env.AUTHC_INTERNAL_URL}/internal/users/by-username?username=${encodeURIComponent(trimmed)}`,
    { method: 'GET' },
  );
  if (result.status === 404) {
    return null;
  }
  if (!result.ok || !result.data?.user) {
    log.warn({ status: result.status, username: trimmed }, 'authC /internal/users/by-username unavailable.');
    throw new AppError(
      503,
      'AUTHC_UNAVAILABLE',
      'Shërbimi i përdoruesve (authC) nuk është i disponueshëm aktualisht.',
    );
  }
  return result.data.user;
}

/**
 * Merr UUID-te e perdoruesve aktive sipas roleve globale nga authC
 * (p.sh. per te njoftuar Shef_Departamenti kur krijohet nje klub ne pritje miratimi).
 */
export async function fetchUserIdsByRoles(
  roles: SchoolRole[],
  log: FastifyBaseLogger,
): Promise<string[]> {
  if (roles.length === 0) return [];
  const result = await fetchJsonWithTimeout<{ user_ids: string[] }>(
    `${env.AUTHC_INTERNAL_URL}/internal/users/by-roles?roles=${encodeURIComponent(roles.join(','))}`,
    { method: 'GET' },
  );
  if (!result.ok || !result.data || !Array.isArray(result.data.user_ids)) {
    log.warn({ status: result.status, roles }, 'authC /internal/users/by-roles unavailable.');
    return [];
  }
  return result.data.user_ids;
}

/**
 * @deprecated Nga Perditesimi #43 perdoret `fetchDepartmentHeadOrAdminFallbackIds(departmentId, log)`
 * ne `clubC/src/lib/departments.ts`, qe njofton vetem Shefin e Departamentit perkates (me fallback te Admin).
 * Kthen marresit globale te njoftimeve per miratimet departamentale:
 *   - Parim kryesor: vetem Shef_Departamenti aktiv (qe te mos mbytet inbox-i i IT Admin).
 *   - Fallback i sigurt: vetem nese nuk ekziston asnje Shef_Departamenti aktiv,
 *     njoftohet Admin qe kerkesa mos te mbetet e humbur pa marres.
 */
export async function fetchDeptHeadOrAdminFallbackIds(
  log: FastifyBaseLogger,
): Promise<string[]> {
  const deptHeads = await fetchUserIdsByRoles(['Shef_Departamenti'], log);
  if (deptHeads.length > 0) {
    return deptHeads;
  }
  const admins = await fetchUserIdsByRoles(['Admin'], log);
  if (admins.length > 0) {
    log.warn(
      { fallbackAdminCount: admins.length },
      'No active Shef_Departamenti found; falling back to Admin for approval notification.',
    );
  }
  return admins;
}

/**
 * Invalidon cache-in `auth:user_clubs:<userId>` ne Redis DB 2 (i perdorur nga authC
 * per GET /api/v1/auth/me) sa here ndryshon anetaresia, roli ose statusi i klubit/vitit.
 * Veprimi eshte jo-bllokues: nje gabim i perkohshem ne Redis nuk duhet te rrezoje
 * transaksionin e perfunduar ne PostgreSQL.
 */
export async function invalidateUserClubsCache(
  userIds: string[],
  log: FastifyBaseLogger,
): Promise<void> {
  const uniqueIds = Array.from(new Set(userIds.filter(Boolean)));
  if (uniqueIds.length === 0) return;

  try {
    if (authRedis.status === 'wait') {
      await authRedis.connect();
    }
    const keys = uniqueIds.map((id) => `auth:user_clubs:${id}`);
    // Fshi te gjithe celesat e prekur me nje komande te vetme DEL
    await authRedis.del(...keys);
  } catch (err) {
    log.warn(
      { err, count: uniqueIds.length },
      'Failed to invalidate auth:user_clubs cache in Redis DB 2 (non-blocking).',
    );
  }
}
