import type pg from 'pg';
import { AppError } from './errors.js';

export type StudentPolicyRow = {
  user_id: string;
  academic_year_id: string;
  eligibility_status: 'eligible' | 'suspended';
  max_clubs_override: number | null;
  note: string;
  updated_by: string;
  updated_at: string;
};

/**
 * Zbaton politiken kumulative per regjistrimin e nje nxenesi ne nje klub (Perditesimi #43):
 *   1) Nese eligibility_status = 'suspended' -> 403 STUDENT_ENROLLMENT_SUSPENDED.
 *   2) Kufiri total i shkolles: klube (active + pending_approval) ne gjithe shkollen
 *      <= student_policy.max_clubs_override ?? globalMaxClubs.
 *   3) Kufiri i departamentit: klube (active + pending_approval) brenda atij departamenti
 *      <= departmentMaxClubs (department.max_clubs_per_student ?? globalMaxClubs).
 */
export async function enforceStudentEnrollmentPolicy(
  client: pg.PoolClient,
  input: {
    userId: string;
    academicYearId: string;
    globalMaxClubs: number;
    departmentId?: string;
    departmentMaxClubs?: number;
    departmentName?: string;
    actorIsSelf?: boolean;
  },
): Promise<{ effectiveMaxClubs: number; activeClubsCount: number; departmentActiveClubsCount: number }> {
  const policyRes = await client.query<{
    eligibility_status: 'eligible' | 'suspended';
    max_clubs_override: number | null;
  }>(
    `SELECT eligibility_status, max_clubs_override
     FROM club.student_club_policies
     WHERE user_id = $1 AND academic_year_id = $2`,
    [input.userId, input.academicYearId],
  );

  const policy = policyRes.rows[0] ?? null;
  if (policy && policy.eligibility_status === 'suspended') {
    throw new AppError(
      403,
      'STUDENT_ENROLLMENT_SUSPENDED',
      input.actorIsSelf
        ? 'Regjistrimi juaj në klube të reja është pezulluar nga Zyra Mësimore.'
        : 'Regjistrimi i këtij nxënësi në klube të reja është pezulluar nga Zyra Mësimore.',
    );
  }

  const effectiveMaxClubs =
    policy && policy.max_clubs_override !== null
      ? policy.max_clubs_override
      : input.globalMaxClubs;

  // Numero vetem klubet active dhe pending_approval (per te shmangur spam-in e kerkesave),
  // duke perjashtuar draft, rejected dhe archived.
  const studentClubsRes = await client.query<{ count: string }>(
    `SELECT COUNT(DISTINCT m.club_id)::text AS count
     FROM club.club_members m
     JOIN club.clubs c ON c.id = m.club_id
     WHERE m.user_id = $1
       AND m.status = 'active'
       AND m.member_role IN ('student', 'coordinator')
       AND c.academic_year_id = $2
       AND c.status IN ('active', 'pending_approval')`,
    [input.userId, input.academicYearId],
  );
  const activeClubsCount = Number(studentClubsRes.rows[0].count);

  if (activeClubsCount >= effectiveMaxClubs) {
    throw new AppError(
      409,
      'MAX_CLUBS_REACHED',
      input.actorIsSelf
        ? `Keni arritur kufirin maksimal total prej ${effectiveMaxClubs} klubesh aktive për këtë vit shkollor.`
        : `Nxënësi ka arritur kufirin maksimal total prej ${effectiveMaxClubs} klubesh aktive për këtë vit shkollor.`,
    );
  }

  // Kontrolli i dyte (kumulativ): kufiri brenda departamentit te klubit
  let departmentActiveClubsCount = 0;
  if (input.departmentId && input.departmentMaxClubs !== undefined) {
    const deptClubsRes = await client.query<{ count: string }>(
      `SELECT COUNT(DISTINCT m.club_id)::text AS count
       FROM club.club_members m
       JOIN club.clubs c ON c.id = m.club_id
       WHERE m.user_id = $1
         AND m.status = 'active'
         AND m.member_role IN ('student', 'coordinator')
         AND c.academic_year_id = $2
         AND c.department_id = $3
         AND c.status IN ('active', 'pending_approval')`,
      [input.userId, input.academicYearId, input.departmentId],
    );
    departmentActiveClubsCount = Number(deptClubsRes.rows[0].count);
    if (departmentActiveClubsCount >= input.departmentMaxClubs) {
      const deptLabel = input.departmentName ? ` "${input.departmentName}"` : '';
      throw new AppError(
        409,
        'MAX_DEPT_CLUBS_REACHED',
        input.actorIsSelf
          ? `Keni arritur kufirin maksimal prej ${input.departmentMaxClubs} klubesh në departamentin${deptLabel} për këtë vit shkollor.`
          : `Nxënësi ka arritur kufirin maksimal prej ${input.departmentMaxClubs} klubesh në departamentin${deptLabel} për këtë vit shkollor.`,
      );
    }
  }

  return { effectiveMaxClubs, activeClubsCount, departmentActiveClubsCount };
}
