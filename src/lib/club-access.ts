import { db } from './clients.js';
import type { SchoolRole } from '../schemas/common.js';

// Rolet globale mbikqyrese qe lejohen te shohin klubet e papublikuara
export const OVERSIGHT_SCHOOL_ROLES = new Set<SchoolRole>([
  'Admin',
  'Drejtoria',
  'Zyra_Mesimore',
  'Shef_Departamenti',
]);

// Rolet e stafit qe lejohen te shtohen/promovohen si primary_teacher ose mentor ne nje klub
export const CLUB_TEACHER_ELIGIBLE_ROLES = new Set<SchoolRole>([
  'Admin',
  'Drejtoria',
  'Zyra_Mesimore',
  'Shef_Departamenti',
  'Mesues',
]);

export type ClubVisibilityStatus =
  | 'draft'
  | 'pending_approval'
  | 'active'
  | 'rejected'
  | 'archived';

/**
 * Verifikon nese perdoruesi ka te drejte te shohe nje klub te papublikuar
 * ('draft', 'pending_approval', 'rejected') dhe materialet/projektet e tij.
 * Stafi i klubit (primary_teacher/mentor/coordinator), krijuesi dhe rolet
 * mbikqyrese (Admin, Drejtoria, Zyra_Mesimore, Shef_Departamenti) lejohen.
 */
export async function canViewUnpublishedClub(
  club: { id: string; status: ClubVisibilityStatus; created_by: string },
  user: { id: string; schoolRole: SchoolRole },
): Promise<boolean> {
  if (club.status === 'active' || club.status === 'archived') {
    return true;
  }
  if (OVERSIGHT_SCHOOL_ROLES.has(user.schoolRole) || club.created_by === user.id) {
    return true;
  }
  const accessRes = await db.query(
    `SELECT 1 FROM club.club_members
     WHERE club_id = $1 AND user_id = $2 AND status = 'active'
       AND member_role IN ('primary_teacher', 'mentor', 'coordinator')
     LIMIT 1`,
    [club.id, user.id],
  );
  return accessRes.rows.length > 0;
}
