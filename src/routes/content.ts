import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { canViewUnpublishedClub } from '../lib/club-access.js';
import { db } from '../lib/clients.js';
import { recordClubMaterialProgress } from '../lib/club-snapshots.js';
import { AppError } from '../lib/errors.js';
import {
  assertRbac,
  checkRbac,
  dispatchNotification,
  emitAuditLog,
  fetchDynamicSettings,
  fetchUsersBatch,
} from '../lib/internal-clients.js';
import {
  fetchDepartmentHeadOrAdminFallbackIds,
  isDepartmentHeadForUser,
} from '../lib/departments.js';
import { tryAutoPromoteEasyToMedium } from '../lib/level-engine.js';
import { signPresignedGetUrl } from '../lib/storage.js';
import { authenticateRequest } from '../plugins/jwt-auth.js';
import { TargetLevelSchema, VisibilitySchema } from '../schemas/common.js';

type ClubStatusRow = {
  id: string;
  department_id: string;
  status: 'draft' | 'pending_approval' | 'active' | 'rejected' | 'archived';
  created_by: string;
};

async function getClubStatus(clubId: string): Promise<ClubStatusRow> {
  const { rows } = await db.query<ClubStatusRow>(
    `SELECT id, department_id, status, created_by FROM club.clubs WHERE id = $1`,
    [clubId],
  );
  if (rows.length === 0) {
    throw new AppError(404, 'CLUB_NOT_FOUND', 'Club not found.');
  }
  return rows[0];
}

const TargetVisibilitySchema = z.enum(['club_only', 'school_public']);

/**
 * Kthen true nese materiali synon publikim ne shkalle shkolle (school_public direkt
 * ose scheduled me target_visibility='school_public'), ndaj kerkon miratim nga Shef_Departamenti.
 */
function requiresMaterialDeptApproval(
  visibility: string,
  targetVisibility: string,
): boolean {
  return (
    visibility === 'school_public' ||
    (visibility === 'scheduled' && targetVisibility === 'school_public')
  );
}

/**
 * Kontrollon nese perdoruesi eshte anetar aktiv i klubit (p.sh. student/coordinator/staf)
 * per te shmangur regjistrimin e progresit ose promocionin automatik per jo-anetaret.
 */
async function isActiveClubMember(clubId: string, userId: string): Promise<boolean> {
  const { rows } = await db.query(
    `SELECT 1 FROM club.club_members
     WHERE club_id = $1 AND user_id = $2 AND status = 'active'
     LIMIT 1`,
    [clubId, userId],
  );
  return rows.length > 0;
}

/**
 * Njofton Shefin e Departamentit te klubit (me fallback te Admin) kur nje material school_public pret miratim.
 */
async function notifyDepartmentHeadsOfPendingMaterial(
  material: { id: string; club_id: string; department_id: string; title: string },
  authorName: string,
  isResubmit: boolean,
  log: Parameters<typeof fetchDepartmentHeadOrAdminFallbackIds>[1],
): Promise<void> {
  const reviewers = await fetchDepartmentHeadOrAdminFallbackIds(material.department_id, log);
  if (reviewers.length === 0) {
    log.warn({ materialId: material.id, departmentId: material.department_id }, 'No active department head or Admin found for pending material approval.');
    return;
  }
  await dispatchNotification(
    {
      recipientUserIds: reviewers,
      category: 'material',
      title: isResubmit
        ? `Material i ridërguar për miratim: ${material.title}`
        : `Material school_public në pritje miratimi: ${material.title}`,
      body: isResubmit
        ? `${authorName} e përditësoi dhe ridërgoi materialin "${material.title}" për miratim.`
        : `${authorName} ngarkoi materialin "${material.title}" për publikim në shkallë shkolle dhe pret miratimin tuaj.`,
      payload: {
        club_id: material.club_id,
        material_id: material.id,
        status: 'pending_approval',
        is_resubmit: isResubmit,
      },
    },
    log,
  );
}

function serializeMaterialDates<T extends Record<string, unknown>>(row: T): T {
  const out: Record<string, unknown> = { ...row };
  for (const field of ['publish_at', 'published_at', 'reviewed_at', 'created_at', 'updated_at']) {
    if (out[field] !== undefined && out[field] !== null) {
      out[field] = new Date(out[field] as string).toISOString();
    }
  }
  return out as T;
}

export async function contentRoutes(app: FastifyInstance): Promise<void> {
  const r = app.withTypeProvider<ZodTypeProvider>();
  r.addHook('preHandler', authenticateRequest);

  // --- Modules ---
  r.get(
    '/api/v1/clubs/:clubId/modules',
    {
      schema: {
        tags: ['Modules'],
        summary: 'List modules/topics for a club (RBAC-filtered for non-members)',
        params: z.object({ clubId: z.string().uuid() }),
      },
    },
    async (req) => {
      const club = await getClubStatus(req.params.clubId);

      // Blloko modulet e klubeve te papublikuara per jo-anetaret (lejohet stafi/krijuesi/mbikqyresit)
      if (!(await canViewUnpublishedClub(club, req.user!))) {
        throw new AppError(403, 'FORBIDDEN', 'Modules for this unpublished club are not accessible.');
      }

      // Verifiko nese perdoruesi ka leje leximi te klubit (Admin, Drejtoria ose anetar aktiv)
      const clubRead = await checkRbac(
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

      let rows;
      if (clubRead.allowed) {
        ({ rows } = await db.query(
          `SELECT id, club_id, title, description, sort_order, created_by, created_at, updated_at
           FROM club.modules
           WHERE club_id = $1
           ORDER BY sort_order ASC, created_at ASC`,
          [club.id],
        ));
      } else {
        // Klubet draft / pending_approval / rejected nuk jane te lexueshme nga jo-anetaret
        if (club.status === 'draft' || club.status === 'pending_approval' || club.status === 'rejected') {
          throw new AppError(403, 'FORBIDDEN', 'Modules for this unpublished club are not accessible.');
        }

        // Jo-anetaret lejohen te shohin vetem modulet qe permbajne materiale school_public aktive
        ({ rows } = await db.query(
          `SELECT m.id, m.club_id, m.title, m.description, m.sort_order, m.created_by, m.created_at, m.updated_at
           FROM club.modules m
           WHERE m.club_id = $1
             AND EXISTS (
               SELECT 1 FROM club.materials mat
               WHERE mat.module_id = m.id
                 AND mat.status = 'active'
                 AND mat.visibility = 'school_public'
             )
           ORDER BY m.sort_order ASC, m.created_at ASC`,
          [club.id],
        ));

        if (rows.length === 0) {
          throw new AppError(
            403,
            'FORBIDDEN',
            'Modules for this club are only accessible to club members.',
          );
        }
      }

      return {
        modules: rows.map((m) => ({
          ...m,
          created_at: new Date(m.created_at as string).toISOString(),
          updated_at: new Date(m.updated_at as string).toISOString(),
        })),
      };
    },
  );

  r.post(
    '/api/v1/clubs/:clubId/modules',
    {
      schema: {
        tags: ['Modules'],
        summary: 'Create a module/topic inside a club',
        params: z.object({ clubId: z.string().uuid() }),
        body: z.object({
          title: z.string().min(2).max(200),
          description: z.string().default(''),
          sort_order: z.number().int().min(0).default(0),
        }),
      },
    },
    async (req, reply) => {
      const club = await getClubStatus(req.params.clubId);
      await assertRbac(
        {
          user_id: req.user!.id,
          school_role: req.user!.schoolRole,
          action: 'module.manage',
          resource_type: 'module',
          club_id: club.id,
          club_status: club.status,
        },
        req.log,
      );

      const { rows } = await db.query(
        `INSERT INTO club.modules (club_id, title, description, sort_order, created_by)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING *`,
        [club.id, req.body.title.trim(), req.body.description, req.body.sort_order, req.user!.id],
      );
      return reply.code(201).send({ module: rows[0] });
    },
  );

  r.patch(
    '/api/v1/modules/:moduleId',
    {
      schema: {
        tags: ['Modules'],
        summary: 'Update a module/topic',
        params: z.object({ moduleId: z.string().uuid() }),
        body: z.object({
          title: z.string().min(2).max(200).optional(),
          description: z.string().optional(),
          sort_order: z.number().int().min(0).optional(),
        }),
      },
    },
    async (req) => {
      const modRes = await db.query<{ club_id: string }>(
        `SELECT club_id FROM club.modules WHERE id = $1`,
        [req.params.moduleId],
      );
      if (modRes.rows.length === 0) {
        throw new AppError(404, 'MODULE_NOT_FOUND', 'Module not found.');
      }
      const club = await getClubStatus(modRes.rows[0].club_id);
      await assertRbac(
        {
          user_id: req.user!.id,
          school_role: req.user!.schoolRole,
          action: 'module.manage',
          resource_type: 'module',
          resource_id: req.params.moduleId,
          club_id: club.id,
          club_status: club.status,
        },
        req.log,
      );

      const { rows } = await db.query(
        `UPDATE club.modules
         SET title = COALESCE($2, title),
             description = COALESCE($3, description),
             sort_order = COALESCE($4, sort_order)
         WHERE id = $1
         RETURNING *`,
        [req.params.moduleId, req.body.title?.trim() ?? null, req.body.description ?? null, req.body.sort_order ?? null],
      );
      return { module: rows[0] };
    },
  );

  r.delete(
    '/api/v1/modules/:moduleId',
    {
      schema: {
        tags: ['Modules'],
        summary: 'Delete a module/topic',
        params: z.object({ moduleId: z.string().uuid() }),
      },
    },
    async (req) => {
      const modRes = await db.query<{ club_id: string }>(
        `SELECT club_id FROM club.modules WHERE id = $1`,
        [req.params.moduleId],
      );
      if (modRes.rows.length === 0) {
        throw new AppError(404, 'MODULE_NOT_FOUND', 'Module not found.');
      }
      const club = await getClubStatus(modRes.rows[0].club_id);
      await assertRbac(
        {
          user_id: req.user!.id,
          school_role: req.user!.schoolRole,
          action: 'module.manage',
          resource_type: 'module',
          resource_id: req.params.moduleId,
          club_id: club.id,
          club_status: club.status,
        },
        req.log,
      );

      // Blloko fshirjen fizike te modulit nese ka materiale aktive ose te arkivuara
      // (FK module_id eshte ON DELETE CASCADE, ndaj do te humbisnin materialet soft-deleted te auditit)
      const matCountsRes = await db.query<{ active_count: string; archived_count: string }>(
        `SELECT
           COUNT(*) FILTER (WHERE status != 'archived')::text AS active_count,
           COUNT(*) FILTER (WHERE status = 'archived')::text AS archived_count
         FROM club.materials
         WHERE module_id = $1`,
        [req.params.moduleId],
      );
      if (Number(matCountsRes.rows[0].active_count) > 0) {
        throw new AppError(
          409,
          'MODULE_NOT_EMPTY',
          'Cannot delete a module that contains active materials. Archive or move those materials first.',
        );
      }
      if (Number(matCountsRes.rows[0].archived_count) > 0) {
        throw new AppError(
          409,
          'MODULE_HAS_ARCHIVED_MATERIALS',
          'Cannot delete a module that contains archived materials preserved for audit history.',
        );
      }

      await db.query(`DELETE FROM club.modules WHERE id = $1`, [req.params.moduleId]);
      await emitAuditLog(
        {
          actorId: req.user!.id,
          action: 'module.deleted',
          resourceType: 'module',
          resourceId: req.params.moduleId,
          metadata: { club_id: club.id },
        },
        req.log,
      );
      return { ok: true };
    },
  );

  // --- Materials ---
  // Lista qendrore e materialeve school_public ne pritje miratimi (per Shef_Departamenti & Admin)
  r.get(
    '/api/v1/materials/pending-approval',
    {
      schema: {
        tags: ['Materials'],
        summary: 'List all school_public materials pending department head approval',
      },
    },
    async (req) => {
      await assertRbac(
        {
          user_id: req.user!.id,
          school_role: req.user!.schoolRole,
          action: 'material.approve',
          resource_type: 'material',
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
        module_id: string;
        module_title: string;
        uploaded_by: string;
      } & Record<string, unknown>>(
        `SELECT m.*,
                c.name AS club_name,
                c.status AS club_status,
                c.department_id,
                d.name AS department_name,
                mod.title AS module_title,
                (SELECT f.id FROM club.stored_files f
                 WHERE f.owner_type = 'material' AND f.owner_id = m.id AND f.upload_status = 'available'
                 ORDER BY f.version_seq DESC, f.created_at DESC LIMIT 1) AS latest_file_id
         FROM club.materials m
         JOIN club.clubs c ON c.id = m.club_id
         JOIN club.departments d ON d.id = c.department_id
         JOIN club.modules mod ON mod.id = m.module_id
         WHERE m.status = 'pending_approval'
           ${deptFilterSql}
         ORDER BY m.created_at DESC`,
        params,
      );

      const authors = await fetchUsersBatch(
        rows.map((row) => row.uploaded_by),
        req.log,
      );

      return {
        materials: rows.map((row) => ({
          ...serializeMaterialDates(row),
          author: authors.get(row.uploaded_by) ?? null,
        })),
      };
    },
  );

  r.get(
    '/api/v1/clubs/:clubId/materials',
    {
      schema: {
        tags: ['Materials'],
        summary: 'List materials filtered strictly by visibility and approval rules',
        params: z.object({ clubId: z.string().uuid() }),
        querystring: z.object({
          module_id: z.string().uuid().optional(),
          visibility: VisibilitySchema.optional(),
          status: z.enum(['active', 'pending_approval', 'rejected']).optional(),
        }),
      },
    },
    async (req) => {
      const club = await getClubStatus(req.params.clubId);
      // Blloko cdo lexim materialesh (edhe school_public) kur klubi nuk eshte active/archived
      if (!(await canViewUnpublishedClub(club, req.user!))) {
        throw new AppError(403, 'FORBIDDEN', 'Materials for this unpublished club are not accessible.');
      }

      const [clubRead, draftRead, approveCheck] = await Promise.all([
        checkRbac(
          {
            user_id: req.user!.id,
            school_role: req.user!.schoolRole,
            action: 'material.read',
            resource_type: 'material',
            club_id: club.id,
            club_status: club.status,
            visibility: 'club_only',
          },
          req.log,
        ),
        checkRbac(
          {
            user_id: req.user!.id,
            school_role: req.user!.schoolRole,
            action: 'material.read',
            resource_type: 'material',
            club_id: club.id,
            club_status: club.status,
            visibility: 'draft',
          },
          req.log,
        ),
        checkRbac(
          {
            user_id: req.user!.id,
            school_role: req.user!.schoolRole,
            action: 'material.approve',
            resource_type: 'material',
            club_id: club.id,
            club_status: club.status,
            is_department_head: await isDepartmentHeadForUser(club.department_id, req.user!),
          },
          req.log,
        ),
      ]);

      const canSeeReviewQueue = draftRead.allowed || approveCheck.allowed;
      const allowedVisibilities: string[] = ['school_public'];
      if (clubRead.allowed) allowedVisibilities.push('club_only');
      if (draftRead.allowed) allowedVisibilities.push('draft', 'scheduled');

      const params: unknown[] = [club.id, allowedVisibilities, req.user!.id];
      const filters: string[] = [`m.club_id = $1`];

      if (canSeeReviewQueue) {
        if (req.query.status) {
          params.push(req.query.status);
          filters.push(`m.status = $${params.length}`);
        } else {
          filters.push(`m.status IN ('active', 'pending_approval', 'rejected')`);
        }
        // Shef_Departamenti sheh edhe materialet scheduled school_public qe presin miratim
        if (approveCheck.allowed && !draftRead.allowed) {
          filters.push(
            `(m.visibility = ANY($2::text[]) OR (m.status = 'pending_approval' AND m.target_visibility = 'school_public'))`,
          );
        } else {
          filters.push(`m.visibility = ANY($2::text[])`);
        }
      } else {
        if (req.query.status && req.query.status !== 'active') {
          return { materials: [] };
        }
        filters.push(`m.status = 'active'`);
        filters.push(`m.visibility = ANY($2::text[])`);
      }

      if (req.query.module_id) {
        params.push(req.query.module_id);
        filters.push(`m.module_id = $${params.length}::uuid`);
      }
      if (req.query.visibility) {
        if (!allowedVisibilities.includes(req.query.visibility) && !(approveCheck.allowed && req.query.visibility === 'scheduled')) {
          return { materials: [] };
        }
        params.push(req.query.visibility);
        filters.push(`m.visibility = $${params.length}`);
      }

      const { rows } = await db.query<{
        progress_status: 'in_progress' | 'completed' | null;
        first_opened_at: string | null;
        last_opened_at: string | null;
        completed_at: string | null;
      } & Record<string, unknown>>(
        `SELECT m.*,
                lp.status AS progress_status,
                lp.first_opened_at,
                lp.last_opened_at,
                lp.completed_at,
                (SELECT f.id FROM club.stored_files f
                 WHERE f.owner_type = 'material' AND f.owner_id = m.id AND f.upload_status = 'available'
                 ORDER BY f.version_seq DESC, f.created_at DESC LIMIT 1) AS latest_file_id
         FROM club.materials m
         LEFT JOIN LATERAL (
           -- Lexon progresin sipas material_lineage_id qe progresi te ruhet edhe pas rollover-it vjetor
           SELECT p.status, p.first_opened_at, p.last_opened_at, p.completed_at
           FROM club.student_club_material_progress p
           JOIN club.materials m_hist ON m_hist.id = p.material_id
           WHERE p.user_id = $3
             AND m_hist.material_lineage_id = m.material_lineage_id
           ORDER BY (p.status = 'completed') DESC, p.last_opened_at DESC
           LIMIT 1
         ) lp ON TRUE
         WHERE ${filters.join(' AND ')}
         ORDER BY m.created_at DESC`,
        params,
      );

      return {
        materials: rows.map((row) => {
          const { progress_status, first_opened_at, last_opened_at, completed_at, ...rest } = row;
          return {
            ...serializeMaterialDates(rest),
            my_progress: progress_status
              ? {
                  status: progress_status,
                  first_opened_at: first_opened_at ? new Date(first_opened_at).toISOString() : null,
                  last_opened_at: last_opened_at ? new Date(last_opened_at).toISOString() : null,
                  completed_at: completed_at ? new Date(completed_at).toISOString() : null,
                }
              : null,
          };
        }),
      };
    },
  );

  r.post(
    '/api/v1/clubs/:clubId/materials',
    {
      schema: {
        tags: ['Materials'],
        summary: 'Create a learning material (teacher or delegated coordinator)',
        params: z.object({ clubId: z.string().uuid() }),
        body: z.object({
          module_id: z.string().uuid(),
          title: z.string().min(2).max(255),
          description: z.string().default(''),
          visibility: VisibilitySchema.default('club_only'),
          // Dukshmeria perfundimtare kur materiali scheduled publikohet ne publish_at
          target_visibility: TargetVisibilitySchema.default('club_only'),
          publish_at: z.string().datetime().nullable().optional(),
          external_url: z
            .string()
            .url()
            .refine((u) => /^https?:\/\//i.test(u), 'URL must use http or https')
            .nullable()
            .optional(),
          // Fushat e Shtreses 2 per gamification (default: easy, jo i detyrueshem)
          target_level: TargetLevelSchema.default('easy'),
          is_required_for_level_up: z.boolean().default(false),
        }),
      },
    },
    async (req, reply) => {
      const club = await getClubStatus(req.params.clubId);
      await assertRbac(
        {
          user_id: req.user!.id,
          school_role: req.user!.schoolRole,
          action: 'material.upload',
          resource_type: 'material',
          club_id: club.id,
          club_status: club.status,
        },
        req.log,
      );

      // Publikimi direkt (club_only, school_public ose scheduled) kerkon edhe lejen material.publish;
      // pa te, koordinatori lejohet te krijoje vetem material 'draft'
      if (req.body.visibility !== 'draft') {
        await assertRbac(
          {
            user_id: req.user!.id,
            school_role: req.user!.schoolRole,
            action: 'material.publish',
            resource_type: 'material',
            club_id: club.id,
            club_status: club.status,
          },
          req.log,
        );
      }

      if (req.body.visibility === 'scheduled' && !req.body.publish_at) {
        throw new AppError(400, 'PUBLISH_AT_REQUIRED', 'publish_at is required when visibility is scheduled.');
      }

      // Verifiko qe moduli i perket te njejtit klub
      const modCheck = await db.query(
        `SELECT 1 FROM club.modules WHERE id = $1 AND club_id = $2`,
        [req.body.module_id, club.id],
      );
      if (modCheck.rows.length === 0) {
        throw new AppError(404, 'MODULE_NOT_FOUND', 'Module does not belong to this club.');
      }

      // Per materialet jo-scheduled, sinkronizo target_visibility me dukshmerine reale
      const targetVisibility =
        req.body.visibility === 'scheduled'
          ? req.body.target_visibility
          : req.body.visibility === 'school_public'
            ? 'school_public'
            : 'club_only';

      // Materialet school_public (ose scheduled -> school_public) shkojne automatikisht ne
      // 'pending_approval' per Shef_Departamenti, pervec kur krijohen nga Admin / Shef_Departamenti
      const needsDeptApproval = requiresMaterialDeptApproval(req.body.visibility, targetVisibility);
      let initialStatus: 'active' | 'pending_approval' = 'active';
      let reviewedBy: string | null = null;
      let reviewedAt: string | null = null;

      if (needsDeptApproval) {
        const approveDecision = await checkRbac(
          {
            user_id: req.user!.id,
            school_role: req.user!.schoolRole,
            action: 'material.approve',
            resource_type: 'material',
            club_id: club.id,
            club_status: club.status,
            is_department_head: await isDepartmentHeadForUser(club.department_id, req.user!),
          },
          req.log,
        );
        if (approveDecision.allowed) {
          reviewedBy = req.user!.id;
          reviewedAt = new Date().toISOString();
        } else {
          initialStatus = 'pending_approval';
        }
      }

      const publishedAt =
        initialStatus === 'active' &&
        (req.body.visibility === 'club_only' || req.body.visibility === 'school_public')
          ? new Date().toISOString()
          : null;

      const newMaterialId = crypto.randomUUID();
      const { rows } = await db.query<{ id: string; title: string } & Record<string, unknown>>(
        `INSERT INTO club.materials
           (id, material_lineage_id, club_id, module_id, title, description, visibility, target_visibility, publish_at,
            published_at, external_url, target_level, is_required_for_level_up,
            uploaded_by, status, reviewed_by, reviewed_at, review_note)
         VALUES ($1, $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, '')
         RETURNING *`,
        [
          newMaterialId,
          club.id,
          req.body.module_id,
          req.body.title.trim(),
          req.body.description,
          req.body.visibility,
          targetVisibility,
          req.body.publish_at ?? null,
          publishedAt,
          req.body.external_url ?? null,
          req.body.target_level,
          req.body.is_required_for_level_up,
          req.user!.id,
          initialStatus,
          reviewedBy,
          reviewedAt,
        ],
      );

      if (initialStatus === 'pending_approval') {
        await notifyDepartmentHeadsOfPendingMaterial(
          { id: rows[0].id, club_id: club.id, department_id: club.department_id, title: rows[0].title },
          req.user!.name,
          false,
          req.log,
        );
      }

      await emitAuditLog(
        {
          actorId: req.user!.id,
          action: 'material.created',
          resourceType: 'material',
          resourceId: String(rows[0].id),
          metadata: { club_id: club.id, visibility: req.body.visibility, status: initialStatus },
        },
        req.log,
      );
      return reply.code(201).send({ material: serializeMaterialDates(rows[0]) });
    },
  );

  r.get(
    '/api/v1/materials/:materialId',
    {
      schema: {
        tags: ['Materials'],
        summary: 'Get material metadata and attached files',
        params: z.object({ materialId: z.string().uuid() }),
      },
    },
    async (req) => {
      const matRes = await db.query<{
        id: string;
        club_id: string;
        visibility: 'club_only' | 'school_public' | 'draft' | 'scheduled';
        status: 'active' | 'pending_approval' | 'rejected' | 'archived';
      } & Record<string, unknown>>(
        `SELECT * FROM club.materials
         WHERE id = $1 AND status IN ('active', 'pending_approval', 'rejected')`,
        [req.params.materialId],
      );
      if (matRes.rows.length === 0) {
        throw new AppError(404, 'MATERIAL_NOT_FOUND', 'Material not found.');
      }
      const material = matRes.rows[0];
      const club = await getClubStatus(material.club_id);

      // Blloko leximin e materialeve te klubeve te papublikuara per jo-anetaret
      if (!(await canViewUnpublishedClub(club, req.user!))) {
        throw new AppError(403, 'FORBIDDEN', 'Materials for this unpublished club are not accessible.');
      }

      if (material.status === 'pending_approval' || material.status === 'rejected') {
        // Materialet ne pritje/refuzuara shihen vetem nga Shef_Departamenti/Admin ose stafi/koordinatori i klubit
        const [approveDecision, draftDecision] = await Promise.all([
          checkRbac(
            {
              user_id: req.user!.id,
              school_role: req.user!.schoolRole,
              action: 'material.approve',
              resource_type: 'material',
              resource_id: material.id,
              club_id: club.id,
              club_status: club.status,
              is_department_head: await isDepartmentHeadForUser(club.department_id, req.user!),
            },
            req.log,
          ),
          checkRbac(
            {
              user_id: req.user!.id,
              school_role: req.user!.schoolRole,
              action: 'material.read',
              resource_type: 'material',
              resource_id: material.id,
              club_id: club.id,
              club_status: club.status,
              visibility: 'draft',
            },
            req.log,
          ),
        ]);
        if (!approveDecision.allowed && !draftDecision.allowed) {
          throw new AppError(403, 'FORBIDDEN', 'This material is awaiting review and is not accessible.');
        }
      } else {
        await assertRbac(
          {
            user_id: req.user!.id,
            school_role: req.user!.schoolRole,
            action: 'material.read',
            resource_type: 'material',
            resource_id: material.id,
            club_id: club.id,
            club_status: club.status,
            visibility: material.visibility,
          },
          req.log,
        );
      }

      // Regjistro hapjen (in_progress) automatikisht vetem nese nxenesi eshte anetar aktiv i ketij klubi
      let myProgress = null;
      if (
        material.status === 'active' &&
        req.user!.schoolRole === 'Nxenes' &&
        (await isActiveClubMember(club.id, req.user!.id))
      ) {
        myProgress = await recordClubMaterialProgress(req.user!.id, club.id, material.id, 'open');
      } else {
        const progRes = await db.query(
          `SELECT status, first_opened_at, last_opened_at, completed_at
           FROM club.student_club_material_progress
           WHERE user_id = $1 AND material_id = $2`,
          [req.user!.id, material.id],
        );
        myProgress = progRes.rows[0] ? serializeMaterialDates(progRes.rows[0]) : null;
      }

      const filesRes = await db.query(
        `SELECT id, logical_file_key, version_seq, original_filename, mime_type, size_bytes, storage_version_id, created_at
         FROM club.stored_files
         WHERE owner_type = 'material' AND owner_id = $1 AND upload_status = 'available'
         ORDER BY version_seq DESC, created_at DESC`,
        [material.id],
      );

      return { material: serializeMaterialDates(material), my_progress: myProgress, files: filesRes.rows };
    },
  );

  r.patch(
    '/api/v1/materials/:materialId',
    {
      schema: {
        tags: ['Materials'],
        summary: 'Update material metadata, visibility, or schedule',
        params: z.object({ materialId: z.string().uuid() }),
        body: z.object({
          module_id: z.string().uuid().optional(),
          title: z.string().min(2).max(255).optional(),
          description: z.string().optional(),
          visibility: VisibilitySchema.optional(),
          target_visibility: TargetVisibilitySchema.optional(),
          publish_at: z.string().datetime().nullable().optional(),
          external_url: z
            .string()
            .url()
            .refine((u) => /^https?:\/\//i.test(u), 'URL must use http or https')
            .nullable()
            .optional(),
          target_level: TargetLevelSchema.optional(),
          is_required_for_level_up: z.boolean().optional(),
        }),
      },
    },
    async (req) => {
      const matRes = await db.query<{
        id: string;
        club_id: string;
        title: string;
        visibility: string;
        target_visibility: 'club_only' | 'school_public';
        publish_at: string | null;
        status: 'active' | 'pending_approval' | 'rejected' | 'archived';
      }>(
        `SELECT id, club_id, title, visibility, target_visibility, publish_at, status
         FROM club.materials
         WHERE id = $1 AND status IN ('active', 'pending_approval', 'rejected')`,
        [req.params.materialId],
      );
      if (matRes.rows.length === 0) {
        throw new AppError(404, 'MATERIAL_NOT_FOUND', 'Material not found.');
      }
      const existing = matRes.rows[0];
      const club = await getClubStatus(existing.club_id);

      // Kerko material.publish vetem kur ndryshon realisht dukshmeria ose planifikimi
      const existingPublishMs = existing.publish_at ? new Date(existing.publish_at).getTime() : null;
      const nextPublishInputMs =
        req.body.publish_at !== undefined
          ? req.body.publish_at
            ? new Date(req.body.publish_at).getTime()
            : null
          : existingPublishMs;
      const changesPublication =
        (req.body.visibility !== undefined && req.body.visibility !== existing.visibility) ||
        (req.body.target_visibility !== undefined &&
          req.body.target_visibility !== existing.target_visibility) ||
        (req.body.publish_at !== undefined && nextPublishInputMs !== existingPublishMs);

      await assertRbac(
        {
          user_id: req.user!.id,
          school_role: req.user!.schoolRole,
          action: changesPublication ? 'material.publish' : 'material.upload',
          resource_type: 'material',
          resource_id: existing.id,
          club_id: club.id,
          club_status: club.status,
        },
        req.log,
      );

      // Verifiko qe moduli i ri (nese dergohet) i perket te njejtit klub (parandalon levizjen nder-klub)
      if (req.body.module_id !== undefined) {
        const modCheck = await db.query(
          `SELECT 1 FROM club.modules WHERE id = $1 AND club_id = $2`,
          [req.body.module_id, existing.club_id],
        );
        if (modCheck.rows.length === 0) {
          throw new AppError(404, 'MODULE_NOT_FOUND', 'Module does not belong to this club.');
        }
      }

      const nextVisibility = req.body.visibility ?? existing.visibility;
      const nextPublishAt =
        nextVisibility === 'scheduled'
          ? req.body.publish_at !== undefined
            ? req.body.publish_at
            : existing.publish_at
          : null;
      if (nextVisibility === 'scheduled' && !nextPublishAt) {
        throw new AppError(400, 'PUBLISH_AT_REQUIRED', 'publish_at is required when visibility is scheduled.');
      }

      const nextTargetVisibility =
        nextVisibility === 'scheduled'
          ? req.body.target_visibility ?? existing.target_visibility
          : nextVisibility === 'school_public'
            ? 'school_public'
            : 'club_only';

      // Rillogarit statusin e miratimit kur materiali synon school_public
      const needsDeptApproval = requiresMaterialDeptApproval(nextVisibility, nextTargetVisibility);
      let nextStatus: 'active' | 'pending_approval' = 'active';
      let notifyReviewers = false;
      let clearReviewFields = false;
      let autoApproveByActor = false;

      if (needsDeptApproval) {
        const approveDecision = await checkRbac(
          {
            user_id: req.user!.id,
            school_role: req.user!.schoolRole,
            action: 'material.approve',
            resource_type: 'material',
            resource_id: existing.id,
            club_id: club.id,
            club_status: club.status,
            is_department_head: await isDepartmentHeadForUser(club.department_id, req.user!),
          },
          req.log,
        );
        if (approveDecision.allowed) {
          nextStatus = 'active';
          autoApproveByActor = true;
        } else {
          nextStatus = 'pending_approval';
          if (existing.status !== 'pending_approval' || changesPublication) {
            clearReviewFields = true;
            notifyReviewers = true;
          }
        }
      } else {
        // Kthimi ne club_only / draft / scheduled(club_only) nuk kerkon miratim departamental
        nextStatus = 'active';
        clearReviewFields = existing.status !== 'active';
      }

      // Kur kthehet ne 'scheduled', 'draft' ose 'pending_approval', pastro published_at = NULL
      const { rows } = await db.query<{ id: string; title: string } & Record<string, unknown>>(
        `UPDATE club.materials
         SET module_id = COALESCE($2, module_id),
             title = COALESCE($3, title),
             description = COALESCE($4, description),
             visibility = $5,
             target_visibility = $6::varchar,
             publish_at = $7::timestamptz,
             published_at = CASE
               WHEN $5 IN ('scheduled', 'draft') OR $10 = 'pending_approval' THEN NULL
               WHEN $5 IN ('club_only', 'school_public') THEN COALESCE(published_at, NOW())
               ELSE published_at
             END,
             external_url = CASE WHEN $8::boolean THEN $9::text ELSE external_url END,
             status = $10,
             reviewed_by = CASE
               WHEN $11::boolean THEN NULL
               WHEN $12::boolean THEN COALESCE(reviewed_by, $13::uuid)
               ELSE reviewed_by
             END,
             reviewed_at = CASE
               WHEN $11::boolean THEN NULL
               WHEN $12::boolean THEN COALESCE(reviewed_at, NOW())
               ELSE reviewed_at
             END,
             review_note = CASE
               WHEN $11::boolean THEN ''
               ELSE review_note
             END,
             target_level = COALESCE($14, target_level),
             is_required_for_level_up = COALESCE($15, is_required_for_level_up)
         WHERE id = $1
         RETURNING *`,
        [
          existing.id,
          req.body.module_id ?? null,
          req.body.title?.trim() ?? null,
          req.body.description ?? null,
          nextVisibility,
          nextTargetVisibility,
          nextPublishAt,
          req.body.external_url !== undefined,
          req.body.external_url ?? null,
          nextStatus,
          clearReviewFields,
          autoApproveByActor,
          req.user!.id,
          req.body.target_level ?? null,
          req.body.is_required_for_level_up ?? null,
        ],
      );

      if (notifyReviewers) {
        await notifyDepartmentHeadsOfPendingMaterial(
          { id: existing.id, club_id: existing.club_id, department_id: club.department_id, title: rows[0].title },
          req.user!.name,
          existing.status === 'rejected',
          req.log,
        );
      }

      return { material: serializeMaterialDates(rows[0]) };
    },
  );

  // --- Miratimi ose refuzimi i materialit school_public nga Shef_Departamenti / Admin ---
  r.post(
    '/api/v1/materials/:materialId/review',
    {
      schema: {
        tags: ['Materials'],
        summary: 'Approve or reject a pending school_public material (Shef_Departamenti / Admin)',
        params: z.object({ materialId: z.string().uuid() }),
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
          'Komenti i shqyrtimit është i detyrueshëm kur refuzohet një material.',
        );
      }

      const client = await db.connect();
      let materialRow: {
        id: string;
        club_id: string;
        title: string;
        visibility: string;
        uploaded_by: string;
        status: string;
      };
      let updatedRow: Record<string, unknown>;
      try {
        await client.query('BEGIN');
        const matRes = await client.query<{
          id: string;
          club_id: string;
          title: string;
          visibility: string;
          uploaded_by: string;
          status: string;
        }>(
          `SELECT id, club_id, title, visibility, uploaded_by, status
           FROM club.materials
           WHERE id = $1
           FOR UPDATE`,
          [req.params.materialId],
        );
        if (matRes.rows.length === 0) {
          throw new AppError(404, 'MATERIAL_NOT_FOUND', 'Material not found.');
        }
        materialRow = matRes.rows[0];
        const clubRes = await client.query<ClubStatusRow>(
          `SELECT id, department_id, status, created_by FROM club.clubs WHERE id = $1`,
          [materialRow.club_id],
        );
        if (clubRes.rows.length === 0) {
          throw new AppError(404, 'CLUB_NOT_FOUND', 'Club not found.');
        }
        const club = clubRes.rows[0];

        await assertRbac(
          {
            user_id: req.user!.id,
            school_role: req.user!.schoolRole,
            action: 'material.approve',
            resource_type: 'material',
            resource_id: materialRow.id,
            club_id: club.id,
            club_status: club.status,
            is_department_head: await isDepartmentHeadForUser(club.department_id, req.user!, client),
          },
          req.log,
        );

        if (materialRow.status !== 'pending_approval') {
          throw new AppError(
            409,
            'INVALID_STATUS_TRANSITION',
            `Vetëm materialet në statusin pending_approval mund të shqyrtohen (aktual: ${materialRow.status}).`,
          );
        }

        // Separation of Duties: ngarkuesi i materialit nuk mund ta miratoje/refuzoje vete (pervec Admin)
        if (req.user!.schoolRole !== 'Admin' && materialRow.uploaded_by === req.user!.id) {
          throw new AppError(
            403,
            'SELF_APPROVAL_FORBIDDEN',
            'Nuk mund të miratoni ose refuzoni materialin që e keni ngarkuar vetë.',
          );
        }

        const nextStatus = req.body.decision === 'approve' ? 'active' : 'rejected';
        const { rows } = await client.query(
          `UPDATE club.materials
           SET status = $2,
               published_at = CASE
                 WHEN $2 = 'active' AND visibility = 'school_public' THEN NOW()
                 ELSE NULL
               END,
               reviewed_by = $3,
               reviewed_at = NOW(),
               review_note = $4
           WHERE id = $1
           RETURNING *`,
          [materialRow.id, nextStatus, req.user!.id, note],
        );
        updatedRow = rows[0];
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }

      // Njofto autorin e materialit in-app
      await dispatchNotification(
        {
          recipientUserIds: [materialRow.uploaded_by],
          category: 'material',
          title:
            req.body.decision === 'approve'
              ? `Materiali u aprovua: ${materialRow.title}`
              : `Materiali u refuzua: ${materialRow.title}`,
          body:
            req.body.decision === 'approve'
              ? materialRow.visibility === 'scheduled'
                ? `Materiali i planifikuar "${materialRow.title}" u aprovua dhe do të publikohet automatikisht në orarin e caktuar.${note ? ` Shënim: ${note}` : ''}`
                : `Materiali "${materialRow.title}" u aprovua dhe tani është publik për shkollën.${note ? ` Shënim: ${note}` : ''}`
              : `Materiali "${materialRow.title}" u kthye për rishikim. Komenti: ${note}`,
          payload: {
            club_id: materialRow.club_id,
            material_id: materialRow.id,
            decision: req.body.decision,
            status: req.body.decision === 'approve' ? 'active' : 'rejected',
          },
        },
        req.log,
      );

      await emitAuditLog(
        {
          actorId: req.user!.id,
          action: req.body.decision === 'approve' ? 'material.approved' : 'material.rejected',
          resourceType: 'material',
          resourceId: materialRow.id,
          metadata: { club_id: materialRow.club_id, decision: req.body.decision, review_note: note },
        },
        req.log,
      );

      return { material: serializeMaterialDates(updatedRow) };
    },
  );

  r.delete(
    '/api/v1/materials/:materialId',
    {
      schema: {
        tags: ['Materials'],
        summary: 'Archive/soft-delete a material',
        params: z.object({ materialId: z.string().uuid() }),
      },
    },
    async (req) => {
      const matRes = await db.query<{ id: string; club_id: string }>(
        `SELECT id, club_id FROM club.materials
         WHERE id = $1 AND status IN ('active', 'pending_approval', 'rejected')`,
        [req.params.materialId],
      );
      if (matRes.rows.length === 0) {
        throw new AppError(404, 'MATERIAL_NOT_FOUND', 'Material not found.');
      }
      const club = await getClubStatus(matRes.rows[0].club_id);
      await assertRbac(
        {
          user_id: req.user!.id,
          school_role: req.user!.schoolRole,
          action: 'material.delete',
          resource_type: 'material',
          resource_id: req.params.materialId,
          club_id: club.id,
          club_status: club.status,
        },
        req.log,
      );

      await db.query(`UPDATE club.materials SET status = 'archived' WHERE id = $1`, [req.params.materialId]);
      return { ok: true };
    },
  );

  r.get(
    '/api/v1/materials/:materialId/download',
    {
      schema: {
        tags: ['Materials'],
        summary: 'Generate 5-minute Presigned GET URL for latest material file',
        params: z.object({ materialId: z.string().uuid() }),
      },
    },
    async (req) => {
      const matRes = await db.query<{
        id: string;
        club_id: string;
        visibility: 'club_only' | 'school_public' | 'draft' | 'scheduled';
        status: 'active' | 'pending_approval' | 'rejected' | 'archived';
      }>(
        `SELECT id, club_id, visibility, status FROM club.materials
         WHERE id = $1 AND status IN ('active', 'pending_approval', 'rejected')`,
        [req.params.materialId],
      );
      if (matRes.rows.length === 0) {
        throw new AppError(404, 'MATERIAL_NOT_FOUND', 'Material not found.');
      }
      const material = matRes.rows[0];
      const club = await getClubStatus(material.club_id);

      // Blloko shkarkimin e materialeve te klubeve te papublikuara per jo-anetaret
      if (!(await canViewUnpublishedClub(club, req.user!))) {
        throw new AppError(403, 'FORBIDDEN', 'Materials for this unpublished club are not accessible.');
      }

      if (material.status === 'pending_approval' || material.status === 'rejected') {
        const [approveDecision, draftDecision] = await Promise.all([
          checkRbac(
            {
              user_id: req.user!.id,
              school_role: req.user!.schoolRole,
              action: 'material.approve',
              resource_type: 'material',
              resource_id: material.id,
              club_id: club.id,
              club_status: club.status,
              is_department_head: await isDepartmentHeadForUser(club.department_id, req.user!),
            },
            req.log,
          ),
          checkRbac(
            {
              user_id: req.user!.id,
              school_role: req.user!.schoolRole,
              action: 'file.download',
              resource_type: 'material',
              resource_id: material.id,
              club_id: club.id,
              club_status: club.status,
              visibility: 'draft',
            },
            req.log,
          ),
        ]);
        if (!approveDecision.allowed && !draftDecision.allowed) {
          throw new AppError(403, 'FORBIDDEN', 'This material is awaiting review and is not accessible.');
        }
      } else {
        await assertRbac(
          {
            user_id: req.user!.id,
            school_role: req.user!.schoolRole,
            action: 'file.download',
            resource_type: 'material',
            resource_id: material.id,
            club_id: club.id,
            club_status: club.status,
            visibility: material.visibility,
          },
          req.log,
        );
      }

      const fileRes = await db.query<{
        id: string;
        storage_bucket: string;
        storage_object_key: string;
        storage_version_id: string | null;
        original_filename: string;
        mime_type: string;
        size_bytes: string;
      }>(
        `SELECT id, storage_bucket, storage_object_key, storage_version_id, original_filename, mime_type, size_bytes::text
         FROM club.stored_files
         WHERE owner_type = 'material' AND owner_id = $1 AND upload_status = 'available'
         ORDER BY version_seq DESC, created_at DESC
         LIMIT 1`,
        [material.id],
      );
      if (fileRes.rows.length === 0) {
        throw new AppError(404, 'FILE_NOT_FOUND', 'No uploaded file attached to this material.');
      }
      const file = fileRes.rows[0];
      // Regjistro hapjen (in_progress) vetem nese nxenesi eshte anetar aktiv i ketij klubi
      if (
        material.status === 'active' &&
        req.user!.schoolRole === 'Nxenes' &&
        (await isActiveClubMember(club.id, req.user!.id))
      ) {
        await recordClubMaterialProgress(req.user!.id, club.id, material.id, 'open');
      }
      // Lexo TTL e Presigned GET nga cilesimet dinamike (fallback: .env)
      const settings = await fetchDynamicSettings(req.user!.rawToken, req.log);
      const downloadUrl = await signPresignedGetUrl({
        bucket: file.storage_bucket,
        objectKey: file.storage_object_key,
        versionId: file.storage_version_id,
        downloadFilename: file.original_filename,
        expiresInSeconds: settings.presigned_get_ttl_seconds,
      });

      return {
        file_id: file.id,
        filename: file.original_filename,
        mime_type: file.mime_type,
        size_bytes: Number(file.size_bytes),
        version_id: file.storage_version_id,
        download_url: downloadUrl,
        expires_in_seconds: settings.presigned_get_ttl_seconds,
      };
    },
  );

  // Hapi 1 i gjurmimit per Shtresen 2: regjistro hapjen (status='in_progress')
  r.post(
    '/api/v1/materials/:materialId/open',
    {
      schema: {
        tags: ['Materials'],
        summary: 'Record first_opened_at / last_opened_at (status=in_progress) for a club material',
        params: z.object({ materialId: z.string().uuid() }),
      },
    },
    async (req) => {
      const matRes = await db.query<{
        id: string;
        club_id: string;
        visibility: 'club_only' | 'school_public' | 'draft' | 'scheduled';
      }>(
        `SELECT id, club_id, visibility FROM club.materials
         WHERE id = $1 AND status = 'active'`,
        [req.params.materialId],
      );
      if (matRes.rows.length === 0) {
        throw new AppError(404, 'MATERIAL_NOT_FOUND', 'Active material not found.');
      }
      const material = matRes.rows[0];
      const club = await getClubStatus(material.club_id);
      if (!(await canViewUnpublishedClub(club, req.user!))) {
        throw new AppError(403, 'FORBIDDEN', 'Materials for this unpublished club are not accessible.');
      }
      await assertRbac(
        {
          user_id: req.user!.id,
          school_role: req.user!.schoolRole,
          action: 'material.read',
          resource_type: 'material',
          resource_id: material.id,
          club_id: club.id,
          club_status: club.status,
          visibility: material.visibility,
        },
        req.log,
      );

      // Per jo-anetaret e klubit (p.sh. lexim school_public), nuk regjistrohet progres
      if (
        req.user!.schoolRole === 'Nxenes' &&
        !(await isActiveClubMember(club.id, req.user!.id))
      ) {
        return { progress: null, tracked: false };
      }

      const progress = await recordClubMaterialProgress(req.user!.id, club.id, material.id, 'open');
      return { progress, tracked: true };
    },
  );

  // Hapi 2 i gjurmimit per Shtresen 2: konfirmimi eksplicit "Sheno si te lexuar / te perfunduar"
  r.post(
    '/api/v1/materials/:materialId/complete',
    {
      schema: {
        tags: ['Materials'],
        summary: 'Explicitly mark a club didactic material as completed',
        params: z.object({ materialId: z.string().uuid() }),
      },
    },
    async (req) => {
      const matRes = await db.query<{
        id: string;
        club_id: string;
        visibility: 'club_only' | 'school_public' | 'draft' | 'scheduled';
      }>(
        `SELECT id, club_id, visibility FROM club.materials
         WHERE id = $1 AND status = 'active'`,
        [req.params.materialId],
      );
      if (matRes.rows.length === 0) {
        throw new AppError(404, 'MATERIAL_NOT_FOUND', 'Active material not found.');
      }
      const material = matRes.rows[0];
      const club = await getClubStatus(material.club_id);
      if (!(await canViewUnpublishedClub(club, req.user!))) {
        throw new AppError(403, 'FORBIDDEN', 'Materials for this unpublished club are not accessible.');
      }
      await assertRbac(
        {
          user_id: req.user!.id,
          school_role: req.user!.schoolRole,
          action: 'material.read',
          resource_type: 'material',
          resource_id: material.id,
          club_id: club.id,
          club_status: club.status,
          visibility: material.visibility,
        },
        req.log,
      );

      // Vendim arkitekturor (#37A): regjistrimi i progresit dhe promocioni automatik
      // Easy -> Medium vlejne VETEM nese nxenesi eshte anetar aktiv i ketij klubi.
      // Per jo-anetaret lejohet vetem leximi i materialeve school_public.
      const isMember = await isActiveClubMember(club.id, req.user!.id);
      if (req.user!.schoolRole === 'Nxenes' && !isMember) {
        return {
          progress: null,
          promoted_to_level: null,
          member_only_tracking: true,
        };
      }

      const progress = await recordClubMaterialProgress(req.user!.id, club.id, material.id, 'complete');
      // Kontrollo promocionin automatik Easy -> Medium vetem per anetaret aktive te klubit
      let promotedToLevel: string | null = null;
      if (req.user!.schoolRole === 'Nxenes' && isMember) {
        const metaRes = await db.query<{ name: string; club_lineage_id: string }>(
          `SELECT name, club_lineage_id FROM club.clubs WHERE id = $1`,
          [club.id],
        );
        if (metaRes.rows[0]) {
          const autoRes = await tryAutoPromoteEasyToMedium(
            {
              userId: req.user!.id,
              clubId: club.id,
              clubLineageId: metaRes.rows[0].club_lineage_id,
              clubName: metaRes.rows[0].name,
            },
            req.log,
          );
          if (autoRes.promoted) promotedToLevel = autoRes.newLevel;
        }
      }
      return { progress, promoted_to_level: promotedToLevel };
    },
  );

  // Permbledhje e progresit te leximit te materialeve te klubit (stafi sheh te gjithe, nxenesi veten)
  r.get(
    '/api/v1/clubs/:clubId/materials/progress',
    {
      schema: {
        tags: ['Materials'],
        summary: 'Reading progress summary for club materials (own for student, all students for staff)',
        params: z.object({ clubId: z.string().uuid() }),
        querystring: z.object({
          target_level: TargetLevelSchema.default('easy'),
        }),
      },
    },
    async (req) => {
      const club = await getClubStatus(req.params.clubId);
      // Mbroj numëruesit e materialeve per klubet e papublikuara / private nga jo-anetaret
      if (!(await canViewUnpublishedClub(club, req.user!))) {
        throw new AppError(403, 'FORBIDDEN', 'Material progress for this unpublished club is not accessible.');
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
      const readAllDecision = await checkRbac(
        {
          user_id: req.user!.id,
          school_role: req.user!.schoolRole,
          action: 'material_progress.read_all',
          resource_type: 'material',
          club_id: club.id,
          club_status: club.status,
        },
        req.log,
      );

      const totalsRes = await db.query<{ total_active: string; required_total: string }>(
        `SELECT
           COUNT(*)::text AS total_active,
           COUNT(*) FILTER (WHERE is_required_for_level_up = TRUE)::text AS required_total
         FROM club.materials
         WHERE club_id = $1
           AND status = 'active'
           AND visibility IN ('club_only', 'school_public')
           AND (target_level = $2 OR target_level = 'all')`,
        [club.id, req.query.target_level],
      );

      if (!readAllDecision.allowed) {
        const ownRes = await db.query<{
          in_progress_count: string;
          completed_total: string;
          required_completed: string;
        }>(
          `SELECT
             COUNT(*) FILTER (WHERE lp.status = 'in_progress')::text AS in_progress_count,
             COUNT(*) FILTER (WHERE lp.status = 'completed')::text AS completed_total,
             COUNT(*) FILTER (WHERE m.is_required_for_level_up = TRUE AND lp.status = 'completed')::text AS required_completed
           FROM club.materials m
           LEFT JOIN LATERAL (
             SELECT p.status
             FROM club.student_club_material_progress p
             JOIN club.materials m_hist ON m_hist.id = p.material_id
             WHERE p.user_id = $2
               AND m_hist.material_lineage_id = m.material_lineage_id
             ORDER BY (p.status = 'completed') DESC, p.last_opened_at DESC
             LIMIT 1
           ) lp ON TRUE
           WHERE m.club_id = $1
             AND m.status = 'active'
             AND m.visibility IN ('club_only', 'school_public')
             AND (m.target_level = $3 OR m.target_level = 'all')`,
          [club.id, req.user!.id, req.query.target_level],
        );
        return {
          club_id: club.id,
          target_level: req.query.target_level,
          total_active: Number(totalsRes.rows[0].total_active),
          required_total: Number(totalsRes.rows[0].required_total),
          my_progress: {
            in_progress_count: Number(ownRes.rows[0].in_progress_count),
            completed_total: Number(ownRes.rows[0].completed_total),
            required_completed: Number(ownRes.rows[0].required_completed),
          },
          students: [],
        };
      }

      const studentsRes = await db.query<{
        user_id: string;
        in_progress_count: string;
        completed_total: string;
        required_completed: string;
      }>(
        `SELECT cm.user_id,
                COUNT(*) FILTER (WHERE lp.status = 'in_progress')::text AS in_progress_count,
                COUNT(*) FILTER (WHERE lp.status = 'completed')::text AS completed_total,
                COUNT(*) FILTER (WHERE m.is_required_for_level_up = TRUE AND lp.status = 'completed')::text AS required_completed
         FROM club.club_members cm
         LEFT JOIN club.materials m
           ON m.club_id = cm.club_id
          AND m.status = 'active'
          AND m.visibility IN ('club_only', 'school_public')
          AND (m.target_level = $2 OR m.target_level = 'all')
         LEFT JOIN LATERAL (
           SELECT p.status
           FROM club.student_club_material_progress p
           JOIN club.materials m_hist ON m_hist.id = p.material_id
           WHERE p.user_id = cm.user_id
             AND m_hist.material_lineage_id = m.material_lineage_id
           ORDER BY (p.status = 'completed') DESC, p.last_opened_at DESC
           LIMIT 1
         ) lp ON TRUE
         WHERE cm.club_id = $1
           AND cm.status = 'active'
           AND cm.member_role IN ('student', 'coordinator')
         GROUP BY cm.user_id`,
        [club.id, req.query.target_level],
      );

      const profiles = await fetchUsersBatch(
        studentsRes.rows.map((s) => s.user_id),
        req.log,
      );

      return {
        club_id: club.id,
        target_level: req.query.target_level,
        total_active: Number(totalsRes.rows[0].total_active),
        required_total: Number(totalsRes.rows[0].required_total),
        students: studentsRes.rows.map((s) => ({
          user_id: s.user_id,
          user: profiles.get(s.user_id) ?? null,
          in_progress_count: Number(s.in_progress_count),
          completed_total: Number(s.completed_total),
          required_completed: Number(s.required_completed),
        })),
      };
    },
  );
}
