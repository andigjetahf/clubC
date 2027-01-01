import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import type pg from 'pg';
import { z } from 'zod';
import { env } from '../config/env.js';
import { canViewUnpublishedClub } from '../lib/club-access.js';
import { db } from '../lib/clients.js';
import { isDepartmentHeadForUser } from '../lib/departments.js';
import {
  recordClubMaterialProgress,
  recordSchoolMaterialProgress,
} from '../lib/club-snapshots.js';
import { AppError } from '../lib/errors.js';
import { assertRbac, checkRbac, emitAuditLog, fetchDynamicSettings } from '../lib/internal-clients.js';
import {
  buildStorageObjectKey,
  deleteStoredObjectQuietly,
  headStoredObject,
  signPresignedGetUrl,
  signPresignedPutUrl,
  validateUploadFile,
} from '../lib/storage.js';
import { authenticateRequest } from '../plugins/jwt-auth.js';

type StoredFileOwnerType = 'material' | 'submission' | 'school_material' | 'club_report' | 'purchase_order';

type StoredFileRow = {
  id: string;
  club_id: string | null;
  owner_type: StoredFileOwnerType;
  owner_id: string;
  logical_file_key: string;
  version_seq: number;
  original_filename: string;
  mime_type: string;
  size_bytes: string;
  checksum_sha256: string | null;
  storage_bucket: string;
  storage_object_key: string;
  storage_version_id: string | null;
  upload_status: 'pending' | 'available' | 'failed' | 'deleted';
  uploaded_by: string;
  created_at: string;
};

type OwnerAccessContext = {
  club_status: 'draft' | 'pending_approval' | 'active' | 'rejected' | 'archived' | null;
  club_created_by: string | null;
  club_department_id?: string | null;
  visibility: 'club_only' | 'school_public' | 'draft' | 'scheduled';
  material_status?: 'active' | 'pending_approval' | 'rejected' | 'archived';
  school_visibility?: 'draft' | 'published';
  school_status?: 'active' | 'archived';
  report_status?: 'draft' | 'submitted' | 'approved' | 'rejected';
  purchase_order_status?: string;
  is_team_member?: boolean;
};

// Shtojcat e raporteve periodike kufizohen rreptesisht te PDF, DOCX dhe XLSX
const CLUB_REPORT_ALLOWED_EXTENSIONS = ['pdf', 'docx', 'xlsx'];
// Shtojcat e Flete-Porosive (fatura/preventiva): PDF, DOCX, XLSX dhe imazhe
const PURCHASE_ORDER_ALLOWED_EXTENSIONS = ['pdf', 'docx', 'xlsx', 'png', 'jpg', 'jpeg', 'webp'];

async function loadOwnerAccessContext(file: {
  owner_type: StoredFileOwnerType;
  owner_id: string;
  club_id: string | null;
}, userId: string): Promise<OwnerAccessContext> {
  if (file.owner_type === 'school_material') {
    const { rows } = await db.query<{
      visibility: 'draft' | 'published';
      status: 'active' | 'archived';
    }>(
      `SELECT visibility, status FROM club.school_didactic_materials WHERE id = $1`,
      [file.owner_id],
    );
    if (rows.length === 0) {
      throw new AppError(404, 'MATERIAL_NOT_FOUND', 'Owning school didactic material not found.');
    }
    return {
      club_status: null,
      club_created_by: null,
      visibility: rows[0].visibility === 'published' ? 'school_public' : 'draft',
      school_visibility: rows[0].visibility,
      school_status: rows[0].status,
    };
  }

  if (file.owner_type === 'purchase_order') {
    const { rows } = await db.query<{
      club_status: 'draft' | 'pending_approval' | 'active' | 'rejected' | 'archived';
      club_created_by: string;
      club_department_id: string;
      po_status: string;
      project_id: string | null;
    }>(
      `SELECT c.status AS club_status, c.created_by AS club_created_by,
              c.department_id AS club_department_id,
              po.status AS po_status, po.project_id
       FROM club.purchase_orders po
       JOIN club.clubs c ON c.id = po.club_id
       WHERE po.id = $1 AND po.club_id = $2`,
      [file.owner_id, file.club_id],
    );
    if (rows.length === 0) {
      throw new AppError(404, 'PURCHASE_ORDER_NOT_FOUND', 'Owning purchase order not found.');
    }
    let isMember = false;
    if (rows[0].project_id) {
      const teamRes = await db.query(
        `SELECT 1 FROM club.project_members WHERE project_id = $1 AND user_id = $2 LIMIT 1`,
        [rows[0].project_id, userId],
      );
      isMember = teamRes.rows.length > 0;
    }
    return {
      club_status: rows[0].club_status,
      club_created_by: rows[0].club_created_by,
      club_department_id: rows[0].club_department_id,
      visibility: 'club_only',
      purchase_order_status: rows[0].po_status,
      is_team_member: isMember,
    };
  }

  if (file.owner_type === 'club_report') {
    const { rows } = await db.query<{
      club_status: 'draft' | 'pending_approval' | 'active' | 'rejected' | 'archived';
      club_created_by: string;
      club_department_id: string;
      report_status: 'draft' | 'submitted' | 'approved' | 'rejected';
    }>(
      `SELECT c.status AS club_status, c.created_by AS club_created_by,
              c.department_id AS club_department_id, r.status AS report_status
       FROM club.club_reports r
       JOIN club.clubs c ON c.id = r.club_id
       WHERE r.id = $1 AND r.club_id = $2`,
      [file.owner_id, file.club_id],
    );
    if (rows.length === 0) {
      throw new AppError(404, 'REPORT_NOT_FOUND', 'Owning club report not found.');
    }
    return {
      club_status: rows[0].club_status,
      club_created_by: rows[0].club_created_by,
      club_department_id: rows[0].club_department_id,
      visibility: 'club_only',
      report_status: rows[0].report_status,
    };
  }

  if (file.owner_type === 'material') {
    const { rows } = await db.query<{
      club_status: 'draft' | 'pending_approval' | 'active' | 'rejected' | 'archived';
      club_created_by: string;
      club_department_id: string;
      visibility: 'club_only' | 'school_public' | 'draft' | 'scheduled';
      material_status: 'active' | 'pending_approval' | 'rejected' | 'archived';
    }>(
      `SELECT c.status AS club_status, c.created_by AS club_created_by,
              c.department_id AS club_department_id,
              m.visibility, m.status AS material_status
       FROM club.materials m
       JOIN club.clubs c ON c.id = m.club_id
       WHERE m.id = $1 AND m.club_id = $2`,
      [file.owner_id, file.club_id],
    );
    if (rows.length === 0) {
      throw new AppError(404, 'MATERIAL_NOT_FOUND', 'Owning material not found.');
    }
    return {
      club_status: rows[0].club_status,
      club_created_by: rows[0].club_created_by,
      visibility: rows[0].visibility,
      material_status: rows[0].material_status,
    };
  }

  const { rows } = await db.query<{
    club_status: 'draft' | 'pending_approval' | 'active' | 'rejected' | 'archived';
    club_created_by: string;
    visibility: 'club_only' | 'school_public';
    project_id: string;
  }>(
    `SELECT c.status AS club_status, c.created_by AS club_created_by, p.visibility, p.id AS project_id
     FROM club.project_submissions s
     JOIN club.projects p ON p.id = s.project_id
     JOIN club.clubs c ON c.id = p.club_id
     WHERE s.id = $1 AND p.club_id = $2`,
    [file.owner_id, file.club_id],
  );
  if (rows.length === 0) {
    throw new AppError(404, 'SUBMISSION_NOT_FOUND', 'Owning submission not found.');
  }
  const teamRes = await db.query(
    `SELECT 1 FROM club.project_members WHERE project_id = $1 AND user_id = $2 LIMIT 1`,
    [rows[0].project_id, userId],
  );
  return {
    club_status: rows[0].club_status,
    club_created_by: rows[0].club_created_by,
    visibility: rows[0].visibility,
    is_team_member: teamRes.rows.length > 0,
  };
}

// Kontrollon pronesine e shtojces se Flete-Porosise (krijuesi, anetar aktiv i projektit te lidhur, Mesues_Primar aktiv ose Admin)
async function assertCanModifyPurchaseOrderFile(
  runner: pg.Pool | pg.PoolClient,
  params: {
    clubId: string;
    projectId: string | null;
    createdBy: string;
    userId: string;
    schoolRole: string;
  },
): Promise<void> {
  if (params.createdBy === params.userId || params.schoolRole === 'Admin') {
    return;
  }
  const memberRes = await runner.query<{ member_role: string }>(
    `SELECT member_role FROM club.club_members
     WHERE club_id = $1 AND user_id = $2 AND status = 'active' LIMIT 1`,
    [params.clubId, params.userId],
  );
  if (memberRes.rows.length === 0) {
    throw new AppError(
      403,
      'FORBIDDEN',
      'Vetëm krijuesi, anëtarët aktivë të projektit të lidhur, Mësuesi Primar ose Admin mund të menaxhojnë shtojcat e kësaj Fletë-Porosie.',
    );
  }
  if (memberRes.rows[0].member_role === 'primary_teacher') {
    return;
  }
  if (params.projectId) {
    const teamRes = await runner.query(
      `SELECT 1 FROM club.project_members WHERE project_id = $1 AND user_id = $2 LIMIT 1`,
      [params.projectId, params.userId],
    );
    if (teamRes.rows.length > 0) {
      return;
    }
  }
  throw new AppError(
    403,
    'FORBIDDEN',
    'Vetëm krijuesi, anëtarët aktivë të projektit të lidhur, Mësuesi Primar ose Admin mund të menaxhojnë shtojcat e kësaj Fletë-Porosie.',
  );
}

export async function uploadRoutes(app: FastifyInstance): Promise<void> {
  const r = app.withTypeProvider<ZodTypeProvider>();
  r.addHook('preHandler', authenticateRequest);

  r.post(
    '/api/v1/uploads/initiate',
    {
      schema: {
        tags: ['Uploads'],
        summary: 'Phase 1: validate RBAC/size/extension, insert pending record, return Presigned PUT URL',
        body: z.object({
          club_id: z.string().uuid().nullable().optional(),
          owner_type: z.enum(['material', 'submission', 'school_material', 'club_report', 'purchase_order']),
          owner_id: z.string().uuid(),
          logical_file_key: z.string().uuid().optional(),
          original_filename: z.string().min(1).max(255),
          mime_type: z.string().min(3).max(128),
          size_bytes: z.number().int().positive(),
        }),
      },
    },
    async (req, reply) => {
      const settings = await fetchDynamicSettings(req.user!.rawToken, req.log);
      // Raportet periodike pranojne vetem PDF/DOCX/XLSX; Flete-Porosite fatura/preventiva; te tjerat listen globale
      const allowedExts =
        req.body.owner_type === 'club_report'
          ? CLUB_REPORT_ALLOWED_EXTENSIONS
          : req.body.owner_type === 'purchase_order'
            ? PURCHASE_ORDER_ALLOWED_EXTENSIONS
            : settings.allowed_upload_extensions;
      const { safeFilename } = validateUploadFile(
        req.body.original_filename,
        req.body.size_bytes,
        settings.max_upload_size_mb,
        allowedExts,
      );

      let targetClubId: string | null = null;
      let academicYearCode: string | null = null;
      let containerId: string;
      let bucket: string;

      if (req.body.owner_type === 'school_material') {
        // Shtresa 1 nuk ka club_id dhe kerkon lejen school_material.manage
        await assertRbac(
          {
            user_id: req.user!.id,
            school_role: req.user!.schoolRole,
            action: 'school_material.manage',
            resource_type: 'school_material',
            resource_id: req.body.owner_id,
          },
          req.log,
        );
        const smRes = await db.query<{ module_id: string }>(
          `SELECT module_id FROM club.school_didactic_materials WHERE id = $1 AND status = 'active'`,
          [req.body.owner_id],
        );
        if (smRes.rows.length === 0) {
          throw new AppError(404, 'MATERIAL_NOT_FOUND', 'School didactic material not found.');
        }
        containerId = smRes.rows[0].module_id;
        bucket = env.S3_BUCKET_MATERIALS;
      } else {
        if (!req.body.club_id) {
          throw new AppError(400, 'CLUB_ID_REQUIRED', 'club_id is required for this owner_type.');
        }
        const clubRes = await db.query<{
          id: string;
          status: 'draft' | 'pending_approval' | 'active' | 'rejected' | 'archived';
          academic_year_code: string;
        }>(
          `SELECT c.id, c.status, ay.code AS academic_year_code
           FROM club.clubs c
           JOIN club.academic_years ay ON ay.id = c.academic_year_id
           WHERE c.id = $1`,
          [req.body.club_id],
        );
        if (clubRes.rows.length === 0) {
          throw new AppError(404, 'CLUB_NOT_FOUND', 'Club not found.');
        }
        const club = clubRes.rows[0];
        targetClubId = club.id;
        academicYearCode = club.academic_year_code;

        if (req.body.owner_type === 'purchase_order') {
          const poRes = await db.query<{
            id: string;
            status: string;
            created_by: string;
            project_id: string | null;
          }>(
            `SELECT id, status, created_by, project_id
             FROM club.purchase_orders
             WHERE id = $1 AND club_id = $2`,
            [req.body.owner_id, club.id],
          );
          if (poRes.rows.length === 0) {
            throw new AppError(404, 'PURCHASE_ORDER_NOT_FOUND', 'Purchase order does not belong to this club.');
          }
          const po = poRes.rows[0];
          if (po.status !== 'draft' && po.status !== 'returned') {
            throw new AppError(
              409,
              'PURCHASE_ORDER_LOCKED',
              'Faturat/preventivat mund të ngarkohen vetëm kur Fletë-Porosia është draft ose e kthyer për rishikim.',
            );
          }
          await assertRbac(
            {
              user_id: req.user!.id,
              school_role: req.user!.schoolRole,
              action: 'purchase_order.create',
              resource_type: 'purchase_order',
              resource_id: po.id,
              club_id: club.id,
              club_status: club.status,
            },
            req.log,
          );
          await assertCanModifyPurchaseOrderFile(db, {
            clubId: club.id,
            projectId: po.project_id,
            createdBy: po.created_by,
            userId: req.user!.id,
            schoolRole: req.user!.schoolRole,
          });
          containerId = po.id;
          bucket = env.S3_BUCKET_MATERIALS;
        } else if (req.body.owner_type === 'club_report') {
          await assertRbac(
            {
              user_id: req.user!.id,
              school_role: req.user!.schoolRole,
              action: 'club_report.draft',
              resource_type: 'report',
              resource_id: req.body.owner_id,
              club_id: club.id,
              club_status: club.status,
            },
            req.log,
          );
          const repRes = await db.query<{ id: string; status: string }>(
            `SELECT id, status FROM club.club_reports WHERE id = $1 AND club_id = $2`,
            [req.body.owner_id, club.id],
          );
          if (repRes.rows.length === 0) {
            throw new AppError(404, 'REPORT_NOT_FOUND', 'Club report does not belong to this club.');
          }
          if (repRes.rows[0].status !== 'draft' && repRes.rows[0].status !== 'rejected') {
            throw new AppError(
              409,
              'REPORT_LOCKED',
              'Shtojcat mund të ngarkohen vetëm kur raporti është draft ose i kthyer për rishikim.',
            );
          }
          containerId = repRes.rows[0].id;
          bucket = env.S3_BUCKET_MATERIALS;
        } else if (req.body.owner_type === 'material') {
          await assertRbac(
            {
              user_id: req.user!.id,
              school_role: req.user!.schoolRole,
              action: 'material.upload',
              resource_type: 'material',
              resource_id: req.body.owner_id,
              club_id: club.id,
              club_status: club.status,
            },
            req.log,
          );
          const matRes = await db.query<{ module_id: string }>(
            `SELECT module_id FROM club.materials
             WHERE id = $1 AND club_id = $2 AND status IN ('active', 'pending_approval', 'rejected')`,
            [req.body.owner_id, club.id],
          );
          if (matRes.rows.length === 0) {
            throw new AppError(404, 'MATERIAL_NOT_FOUND', 'Material does not belong to this club.');
          }
          containerId = matRes.rows[0].module_id;
          bucket = env.S3_BUCKET_MATERIALS;
        } else {
          const subRes = await db.query<{ project_id: string; status: string }>(
            `SELECT s.project_id, s.status
             FROM club.project_submissions s
             JOIN club.projects p ON p.id = s.project_id
             WHERE s.id = $1 AND p.club_id = $2`,
            [req.body.owner_id, club.id],
          );
          if (subRes.rows.length === 0) {
            throw new AppError(404, 'SUBMISSION_NOT_FOUND', 'Submission does not belong to this club.');
          }
          if (subRes.rows[0].status !== 'draft') {
            throw new AppError(409, 'SUBMISSION_LOCKED', 'Cannot upload files to a non-draft submission.');
          }
          const teamRes = await db.query(
            `SELECT 1 FROM club.project_members WHERE project_id = $1 AND user_id = $2 LIMIT 1`,
            [subRes.rows[0].project_id, req.user!.id],
          );
          await assertRbac(
            {
              user_id: req.user!.id,
              school_role: req.user!.schoolRole,
              action: 'project.submit',
              resource_type: 'submission',
              resource_id: req.body.owner_id,
              club_id: club.id,
              club_status: club.status,
              is_team_member: teamRes.rows.length > 0,
            },
            req.log,
          );
          containerId = subRes.rows[0].project_id;
          bucket = env.S3_BUCKET_PROJECTS;
        }
      }

      const logicalFileKey = req.body.logical_file_key ?? crypto.randomUUID();

      const client = await db.connect();
      try {
        await client.query('BEGIN');

        let versionSeq = 1;
        let objectKey = buildStorageObjectKey({
          ownerType: req.body.owner_type,
          academicYearCode,
          clubId: targetClubId,
          containerId,
          logicalFileKey,
          safeFilename,
        });

        // Riperdor storage_object_key kur ngarkohet nje version i ri i te njejtit logical_file_key
        // me advisory lock + FOR UPDATE kunder ngarkimeve konkurruese (MAX(version_seq))
        // dhe duke verifikuar pronesine per te parandaluar mbishkrimin nder-burim!
        if (req.body.logical_file_key) {
          await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [
            logicalFileKey,
          ]);
          const prevRes = await client.query<{
            max_ver: number;
            prev_club_id: string | null;
            prev_owner_type: StoredFileOwnerType;
            prev_owner_id: string;
            storage_object_key: string;
            storage_bucket: string;
          }>(
            `SELECT version_seq AS max_ver,
                    club_id AS prev_club_id,
                    owner_type AS prev_owner_type,
                    owner_id AS prev_owner_id,
                    storage_object_key,
                    storage_bucket
             FROM club.stored_files
             WHERE logical_file_key = $1
             ORDER BY version_seq DESC
             LIMIT 1
             FOR UPDATE`,
            [logicalFileKey],
          );
          if (prevRes.rows.length > 0) {
            const prev = prevRes.rows[0];
            if (prev.prev_club_id !== targetClubId || prev.prev_owner_type !== req.body.owner_type) {
              throw new AppError(
                409,
                'LOGICAL_FILE_KEY_CONFLICT',
                'This logical_file_key belongs to a different club or resource type.',
              );
            }
            if (
              (prev.prev_owner_type === 'material' ||
                prev.prev_owner_type === 'school_material' ||
                prev.prev_owner_type === 'club_report' ||
                prev.prev_owner_type === 'purchase_order') &&
              prev.prev_owner_id !== req.body.owner_id
            ) {
              throw new AppError(
                409,
                'LOGICAL_FILE_KEY_CONFLICT',
                'This logical_file_key belongs to a different resource.',
              );
            }
            if (prev.prev_owner_type === 'submission' && prev.prev_owner_id !== req.body.owner_id) {
              const prevProjRes = await client.query<{ project_id: string }>(
                `SELECT project_id FROM club.project_submissions WHERE id = $1`,
                [prev.prev_owner_id],
              );
              if (prevProjRes.rows.length === 0 || prevProjRes.rows[0].project_id !== containerId) {
                throw new AppError(
                  409,
                  'LOGICAL_FILE_KEY_CONFLICT',
                  'This logical_file_key belongs to a different project.',
                );
              }
            }
            versionSeq = prev.max_ver + 1;
            objectKey = prev.storage_object_key;
            bucket = prev.storage_bucket;
          }
        }

        const { rows } = await client.query<StoredFileRow>(
          `INSERT INTO club.stored_files
             (club_id, owner_type, owner_id, logical_file_key, version_seq,
              original_filename, mime_type, size_bytes, storage_bucket, storage_object_key,
              upload_status, uploaded_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'pending', $11)
           RETURNING *`,
          [
            targetClubId,
            req.body.owner_type,
            req.body.owner_id,
            logicalFileKey,
            versionSeq,
            safeFilename,
            req.body.mime_type,
            req.body.size_bytes,
            bucket,
            objectKey,
            req.user!.id,
          ],
        );
        const fileRecord = rows[0];

        // TTL i Presigned PUT lexohet nga cilesimet dinamike (fallback: .env)
        const uploadUrl = await signPresignedPutUrl({
          bucket,
          objectKey,
          contentType: req.body.mime_type,
          expiresInSeconds: settings.presigned_put_ttl_seconds,
        });

        await client.query('COMMIT');
        return reply.code(201).send({
          file_id: fileRecord.id,
          logical_file_key: fileRecord.logical_file_key,
          version_seq: fileRecord.version_seq,
          bucket: fileRecord.storage_bucket,
          object_key: fileRecord.storage_object_key,
          upload_url: uploadUrl,
          method: 'PUT',
          required_headers: { 'Content-Type': req.body.mime_type },
          expires_in_seconds: settings.presigned_put_ttl_seconds,
        });
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    },
  );

  r.post(
    '/api/v1/uploads/:fileId/complete',
    {
      schema: {
        tags: ['Uploads'],
        summary: 'Phase 2: verify uploaded object via HeadObject, save MinIO VersionId, mark available',
        params: z.object({ fileId: z.string().uuid() }),
        body: z.object({ checksum_sha256: z.string().regex(/^[a-fA-F0-9]{64}$/).optional() }).optional(),
      },
    },
    async (req) => {
      const settings = await fetchDynamicSettings(req.user!.rawToken, req.log);
      const maxBytes = settings.max_upload_size_mb * 1024 * 1024;

      const fileRes = await db.query<StoredFileRow>(
        `SELECT * FROM club.stored_files WHERE id = $1`,
        [req.params.fileId],
      );
      if (fileRes.rows.length === 0) {
        throw new AppError(404, 'FILE_NOT_FOUND', 'Pending upload record not found.');
      }
      const file = fileRes.rows[0];

      const ctx = await loadOwnerAccessContext(file, req.user!.id);
      if (ctx.club_status === 'archived' && file.owner_type !== 'club_report') {
        throw new AppError(409, 'CLUB_ARCHIVED', 'This club is archived and read-only.');
      }

      if (file.owner_type === 'school_material') {
        await assertRbac(
          {
            user_id: req.user!.id,
            school_role: req.user!.schoolRole,
            action: 'school_material.manage',
            resource_type: 'school_material',
            resource_id: file.owner_id,
          },
          req.log,
        );
      } else if (file.uploaded_by !== req.user!.id && req.user!.schoolRole !== 'Admin') {
        const manageDecision = await checkRbac(
          {
            user_id: req.user!.id,
            school_role: req.user!.schoolRole,
            action:
              file.owner_type === 'club_report'
                ? 'club_report.draft'
                : file.owner_type === 'purchase_order'
                  ? 'purchase_order.create'
                  : 'club.manage',
            resource_type:
              file.owner_type === 'club_report'
                ? 'report'
                : file.owner_type === 'purchase_order'
                  ? 'purchase_order'
                  : 'file',
            resource_id: file.id,
            club_id: file.club_id,
            club_status: ctx.club_status,
          },
          req.log,
        );
        if (!manageDecision.allowed) {
          throw new AppError(403, 'FORBIDDEN', 'Only the uploader or club manager can complete this upload.');
        }
        // Per Flete-Porosite, kontrollo shtese pronesine/projektin/Mesues_Primar
        if (file.owner_type === 'purchase_order' && file.club_id) {
          const poMetaRes = await db.query<{ created_by: string; project_id: string | null }>(
            `SELECT created_by, project_id FROM club.purchase_orders WHERE id = $1 AND club_id = $2`,
            [file.owner_id, file.club_id],
          );
          if (poMetaRes.rows.length === 0) {
            throw new AppError(404, 'PURCHASE_ORDER_NOT_FOUND', 'Owning purchase order not found.');
          }
          await assertCanModifyPurchaseOrderFile(db, {
            clubId: file.club_id,
            projectId: poMetaRes.rows[0].project_id,
            createdBy: poMetaRes.rows[0].created_by,
            userId: req.user!.id,
            schoolRole: req.user!.schoolRole,
          });
        }
      }

      if (file.upload_status === 'available') {
        return {
          file: {
            ...file,
            size_bytes: Number(file.size_bytes),
            created_at: new Date(file.created_at).toISOString(),
          },
        };
      }
      if (file.upload_status !== 'pending') {
        throw new AppError(409, 'INVALID_UPLOAD_STATUS', `Upload cannot be completed from status '${file.upload_status}'.`);
      }

      let head;
      try {
        head = await headStoredObject(file.storage_bucket, file.storage_object_key);
      } catch (err) {
        const s3Err = err as { name?: string; $metadata?: { httpStatusCode?: number } };
        if (s3Err.name === 'NotFound' || s3Err.name === 'NoSuchKey' || s3Err.$metadata?.httpStatusCode === 404) {
          throw new AppError(400, 'FILE_NOT_UPLOADED', 'Object was not found in MinIO storage. Upload it via the presigned PUT URL first.');
        }
        req.log.error({ err, fileId: file.id }, 'MinIO HeadObject failed unexpectedly.');
        throw new AppError(503, 'STORAGE_UNAVAILABLE', 'Object storage is temporarily unavailable.');
      }

      if (head.contentLength <= 0 || head.contentLength > maxBytes) {
        // Mos vendos Delete Marker ne MinIO nese nje version tjeter 'available' ndan te njejtin object key
        const otherAvailRes = await db.query(
          `SELECT 1 FROM club.stored_files
           WHERE storage_bucket = $1
             AND storage_object_key = $2
             AND id <> $3
             AND upload_status = 'available'
           LIMIT 1`,
          [file.storage_bucket, file.storage_object_key, file.id],
        );
        if (otherAvailRes.rows.length === 0) {
          await deleteStoredObjectQuietly(file.storage_bucket, file.storage_object_key);
        }
        await db.query(
          `UPDATE club.stored_files SET upload_status = 'failed' WHERE id = $1`,
          [file.id],
        );
        throw new AppError(
          413,
          'FILE_TOO_LARGE',
          `Uploaded object size (${head.contentLength} bytes) exceeds limit of ${settings.max_upload_size_mb} MB.`,
        );
      }

      const { rows } = await db.query<StoredFileRow>(
        `UPDATE club.stored_files
         SET upload_status = 'available',
             size_bytes = $2,
             storage_version_id = $3,
             mime_type = COALESCE($4, mime_type),
             checksum_sha256 = COALESCE($5, checksum_sha256)
         WHERE id = $1
         RETURNING *`,
        [
          file.id,
          head.contentLength,
          head.versionId,
          head.contentType,
          req.body?.checksum_sha256?.toLowerCase() ?? null,
        ],
      );

      await emitAuditLog(
        {
          actorId: req.user!.id,
          action: 'file.upload_completed',
          resourceType: 'file',
          resourceId: file.id,
          metadata: {
            club_id: file.club_id,
            owner_type: file.owner_type,
            size_bytes: head.contentLength,
            version_id: head.versionId,
          },
        },
        req.log,
      );

      return {
        file: {
          ...rows[0],
          size_bytes: Number(rows[0].size_bytes),
          created_at: new Date(rows[0].created_at).toISOString(),
        },
      };
    },
  );

  r.get(
    '/api/v1/files/:fileId/versions',
    {
      schema: {
        tags: ['Files'],
        summary: 'List all available versions for a logical file',
        params: z.object({ fileId: z.string().uuid() }),
      },
    },
    async (req) => {
      const fileRes = await db.query<StoredFileRow>(
        `SELECT * FROM club.stored_files WHERE id = $1`,
        [req.params.fileId],
      );
      if (fileRes.rows.length === 0) {
        throw new AppError(404, 'FILE_NOT_FOUND', 'File not found.');
      }
      const file = fileRes.rows[0];
      const ctx = await loadOwnerAccessContext(file, req.user!.id);

      if (file.owner_type === 'school_material') {
        if (ctx.school_visibility !== 'published' || ctx.school_status !== 'active') {
          await assertRbac(
            {
              user_id: req.user!.id,
              school_role: req.user!.schoolRole,
              action: 'school_material.manage',
              resource_type: 'school_material',
              resource_id: file.owner_id,
            },
            req.log,
          );
        }
      } else {
        // Blloko versionet e skedareve te klubeve te papublikuara per jo-anetaret
        if (
          file.club_id &&
          ctx.club_status &&
          ctx.club_created_by &&
          !(await canViewUnpublishedClub(
            { id: file.club_id, status: ctx.club_status, created_by: ctx.club_created_by },
            req.user!,
          ))
        ) {
          throw new AppError(403, 'FORBIDDEN', 'Files for this unpublished club are not accessible.');
        }

        if (file.owner_type === 'purchase_order') {
          const [poRead, deptApprove, reportRead] = await Promise.all([
            checkRbac(
              {
                user_id: req.user!.id,
                school_role: req.user!.schoolRole,
                action: 'club.read',
                resource_type: 'club',
                club_id: file.club_id,
                club_status: ctx.club_status,
                visibility: 'club_only',
              },
              req.log,
            ),
            checkRbac(
              {
                user_id: req.user!.id,
                school_role: req.user!.schoolRole,
                action: 'purchase_order.dept_approve',
                resource_type: 'purchase_order',
                resource_id: file.owner_id,
                club_id: file.club_id,
                club_status: ctx.club_status,
                is_department_head: ctx.club_department_id
                  ? await isDepartmentHeadForUser(ctx.club_department_id, req.user!)
                  : false,
              },
              req.log,
            ),
            checkRbac(
              {
                user_id: req.user!.id,
                school_role: req.user!.schoolRole,
                action: 'report.read',
                resource_type: 'purchase_order',
                resource_id: file.owner_id,
                club_id: file.club_id,
                club_status: ctx.club_status,
              },
              req.log,
            ),
          ]);
          if (!poRead.allowed && !deptApprove.allowed && !reportRead.allowed) {
            throw new AppError(403, 'FORBIDDEN', 'Purchase order attachments are not accessible.');
          }
        } else if (file.owner_type === 'club_report') {
          const [draftDecision, reviewDecision, reportRead] = await Promise.all([
            checkRbac(
              {
                user_id: req.user!.id,
                school_role: req.user!.schoolRole,
                action: 'club_report.draft',
                resource_type: 'report',
                resource_id: file.owner_id,
                club_id: file.club_id,
                club_status: ctx.club_status,
              },
              req.log,
            ),
            checkRbac(
              {
                user_id: req.user!.id,
                school_role: req.user!.schoolRole,
                action: 'club_report.review',
                resource_type: 'report',
                resource_id: file.owner_id,
                club_id: file.club_id,
                club_status: ctx.club_status,
                is_department_head: ctx.club_department_id
                  ? await isDepartmentHeadForUser(ctx.club_department_id, req.user!)
                  : false,
              },
              req.log,
            ),
            checkRbac(
              {
                user_id: req.user!.id,
                school_role: req.user!.schoolRole,
                action: 'report.read',
                resource_type: 'report',
                resource_id: file.owner_id,
                club_id: file.club_id,
                club_status: ctx.club_status,
              },
              req.log,
            ),
          ]);
          if (!draftDecision.allowed && !reviewDecision.allowed && !reportRead.allowed) {
            throw new AppError(403, 'FORBIDDEN', 'Report attachments are only accessible to staff and oversight roles.');
          }
        } else if (
          file.owner_type === 'material' &&
          (ctx.material_status === 'pending_approval' || ctx.material_status === 'rejected')
        ) {
          // Materialet ne pritje miratimi/refuzuara shihen vetem nga Shef_Departamenti/Admin ose stafi/koordinatori
          const [approveDecision, draftDecision] = await Promise.all([
            checkRbac(
              {
                user_id: req.user!.id,
                school_role: req.user!.schoolRole,
                action: 'material.approve',
                resource_type: 'material',
                resource_id: file.owner_id,
                club_id: file.club_id,
                club_status: ctx.club_status,
                is_department_head: ctx.club_department_id
                  ? await isDepartmentHeadForUser(ctx.club_department_id, req.user!)
                  : false,
              },
              req.log,
            ),
            checkRbac(
              {
                user_id: req.user!.id,
                school_role: req.user!.schoolRole,
                action: 'file.read',
                resource_type: 'material',
                resource_id: file.owner_id,
                club_id: file.club_id,
                club_status: ctx.club_status,
                visibility: 'draft',
              },
              req.log,
            ),
          ]);
          if (!approveDecision.allowed && !draftDecision.allowed) {
            throw new AppError(403, 'FORBIDDEN', 'This file belongs to a material awaiting review.');
          }
        } else {
          await assertRbac(
            {
              user_id: req.user!.id,
              school_role: req.user!.schoolRole,
              action: 'file.read',
              resource_type: file.owner_type,
              resource_id: file.owner_id,
              club_id: file.club_id,
              club_status: ctx.club_status,
              visibility: ctx.visibility,
              is_team_member: ctx.is_team_member,
            },
            req.log,
          );
        }
      }

      const { rows } = await db.query<StoredFileRow>(
        `SELECT id, logical_file_key, version_seq, original_filename, mime_type,
                size_bytes::text AS size_bytes, checksum_sha256, storage_version_id,
                uploaded_by, created_at
         FROM club.stored_files
         WHERE logical_file_key = $1
           AND club_id IS NOT DISTINCT FROM $2
           AND upload_status = 'available'
         ORDER BY version_seq DESC`,
        [file.logical_file_key, file.club_id],
      );

      return {
        logical_file_key: file.logical_file_key,
        versions: rows.map((row) => ({
          ...row,
          size_bytes: Number(row.size_bytes),
          created_at: new Date(row.created_at).toISOString(),
        })),
      };
    },
  );

  r.get(
    '/api/v1/files/:fileId/download',
    {
      schema: {
        tags: ['Files'],
        summary: 'Generate 5-minute Presigned GET URL (optionally pinned to versionId)',
        params: z.object({ fileId: z.string().uuid() }),
        querystring: z.object({ versionId: z.string().min(1).optional() }),
      },
    },
    async (req) => {
      const baseRes = await db.query<StoredFileRow>(
        `SELECT * FROM club.stored_files WHERE id = $1 AND upload_status = 'available'`,
        [req.params.fileId],
      );
      if (baseRes.rows.length === 0) {
        throw new AppError(404, 'FILE_NOT_FOUND', 'Available file not found.');
      }

      let targetFile = baseRes.rows[0];
      if (req.query.versionId) {
        const verRes = await db.query<StoredFileRow>(
          `SELECT * FROM club.stored_files
           WHERE logical_file_key = $1
             AND club_id IS NOT DISTINCT FROM $2
             AND storage_version_id = $3
             AND upload_status = 'available'
           LIMIT 1`,
          [targetFile.logical_file_key, targetFile.club_id, req.query.versionId],
        );
        if (verRes.rows.length === 0) {
          throw new AppError(404, 'FILE_VERSION_NOT_FOUND', 'Requested version does not exist for this file.');
        }
        targetFile = verRes.rows[0];
      }

      const ctx = await loadOwnerAccessContext(targetFile, req.user!.id);

      if (targetFile.owner_type === 'school_material') {
        if (ctx.school_visibility !== 'published' || ctx.school_status !== 'active') {
          await assertRbac(
            {
              user_id: req.user!.id,
              school_role: req.user!.schoolRole,
              action: 'school_material.manage',
              resource_type: 'school_material',
              resource_id: targetFile.owner_id,
            },
            req.log,
          );
        }
      } else {
        // Blloko shkarkimin e skedareve te klubeve te papublikuara per jo-anetaret
        if (
          targetFile.club_id &&
          ctx.club_status &&
          ctx.club_created_by &&
          !(await canViewUnpublishedClub(
            { id: targetFile.club_id, status: ctx.club_status, created_by: ctx.club_created_by },
            req.user!,
          ))
        ) {
          throw new AppError(403, 'FORBIDDEN', 'Files for this unpublished club are not accessible.');
        }

        if (targetFile.owner_type === 'purchase_order') {
          const [poRead, deptApprove, reportRead] = await Promise.all([
            checkRbac(
              {
                user_id: req.user!.id,
                school_role: req.user!.schoolRole,
                action: 'club.read',
                resource_type: 'club',
                club_id: targetFile.club_id,
                club_status: ctx.club_status,
                visibility: 'club_only',
              },
              req.log,
            ),
            checkRbac(
              {
                user_id: req.user!.id,
                school_role: req.user!.schoolRole,
                action: 'purchase_order.dept_approve',
                resource_type: 'purchase_order',
                resource_id: targetFile.owner_id,
                club_id: targetFile.club_id,
                club_status: ctx.club_status,
                is_department_head: ctx.club_department_id
                  ? await isDepartmentHeadForUser(ctx.club_department_id, req.user!)
                  : false,
              },
              req.log,
            ),
            checkRbac(
              {
                user_id: req.user!.id,
                school_role: req.user!.schoolRole,
                action: 'report.read',
                resource_type: 'purchase_order',
                resource_id: targetFile.owner_id,
                club_id: targetFile.club_id,
                club_status: ctx.club_status,
              },
              req.log,
            ),
          ]);
          if (!poRead.allowed && !deptApprove.allowed && !reportRead.allowed) {
            throw new AppError(403, 'FORBIDDEN', 'Purchase order attachments are not accessible.');
          }
        } else if (targetFile.owner_type === 'club_report') {
          const [draftDecision, reviewDecision, reportRead] = await Promise.all([
            checkRbac(
              {
                user_id: req.user!.id,
                school_role: req.user!.schoolRole,
                action: 'club_report.draft',
                resource_type: 'report',
                resource_id: targetFile.owner_id,
                club_id: targetFile.club_id,
                club_status: ctx.club_status,
              },
              req.log,
            ),
            checkRbac(
              {
                user_id: req.user!.id,
                school_role: req.user!.schoolRole,
                action: 'club_report.review',
                resource_type: 'report',
                resource_id: targetFile.owner_id,
                club_id: targetFile.club_id,
                club_status: ctx.club_status,
                is_department_head: ctx.club_department_id
                  ? await isDepartmentHeadForUser(ctx.club_department_id, req.user!)
                  : false,
              },
              req.log,
            ),
            checkRbac(
              {
                user_id: req.user!.id,
                school_role: req.user!.schoolRole,
                action: 'report.read',
                resource_type: 'report',
                resource_id: targetFile.owner_id,
                club_id: targetFile.club_id,
                club_status: ctx.club_status,
              },
              req.log,
            ),
          ]);
          if (!draftDecision.allowed && !reviewDecision.allowed && !reportRead.allowed) {
            throw new AppError(403, 'FORBIDDEN', 'Report attachments are only accessible to staff and oversight roles.');
          }
        } else if (
          targetFile.owner_type === 'material' &&
          (ctx.material_status === 'pending_approval' || ctx.material_status === 'rejected')
        ) {
          const [approveDecision, draftDecision] = await Promise.all([
            checkRbac(
              {
                user_id: req.user!.id,
                school_role: req.user!.schoolRole,
                action: 'material.approve',
                resource_type: 'material',
                resource_id: targetFile.owner_id,
                club_id: targetFile.club_id,
                club_status: ctx.club_status,
                is_department_head: ctx.club_department_id
                  ? await isDepartmentHeadForUser(ctx.club_department_id, req.user!)
                  : false,
              },
              req.log,
            ),
            checkRbac(
              {
                user_id: req.user!.id,
                school_role: req.user!.schoolRole,
                action: 'file.download',
                resource_type: 'material',
                resource_id: targetFile.owner_id,
                club_id: targetFile.club_id,
                club_status: ctx.club_status,
                visibility: 'draft',
              },
              req.log,
            ),
          ]);
          if (!approveDecision.allowed && !draftDecision.allowed) {
            throw new AppError(403, 'FORBIDDEN', 'This file belongs to a material awaiting review.');
          }
        } else {
          await assertRbac(
            {
              user_id: req.user!.id,
              school_role: req.user!.schoolRole,
              action: 'file.download',
              resource_type: targetFile.owner_type,
              resource_id: targetFile.owner_id,
              club_id: targetFile.club_id,
              club_status: ctx.club_status,
              visibility: ctx.visibility,
              is_team_member: ctx.is_team_member,
            },
            req.log,
          );
        }
      }

      // Per nxenesit, shkarkimi i nje materiali didaktik (Shtresa 1 ose 2) regjistron automatikisht in_progress
      if (req.user!.schoolRole === 'Nxenes') {
        if (
          targetFile.owner_type === 'school_material' &&
          ctx.school_visibility === 'published' &&
          ctx.school_status === 'active'
        ) {
          await recordSchoolMaterialProgress(req.user!.id, targetFile.owner_id, 'open');
        } else if (
          targetFile.owner_type === 'material' &&
          ctx.material_status === 'active' &&
          targetFile.club_id
        ) {
          // Regjistro hapjen (in_progress) vetem nese nxenesi eshte anetar aktiv i klubit
          const memCheck = await db.query(
            `SELECT 1 FROM club.club_members
             WHERE club_id = $1 AND user_id = $2 AND status = 'active'
             LIMIT 1`,
            [targetFile.club_id, req.user!.id],
          );
          if (memCheck.rows.length > 0) {
            await recordClubMaterialProgress(
              req.user!.id,
              targetFile.club_id,
              targetFile.owner_id,
              'open',
            );
          }
        }
      }

      // Lexo TTL e Presigned GET nga cilesimet dinamike (fallback: .env)
      const settings = await fetchDynamicSettings(req.user!.rawToken, req.log);
      const downloadUrl = await signPresignedGetUrl({
        bucket: targetFile.storage_bucket,
        objectKey: targetFile.storage_object_key,
        versionId: targetFile.storage_version_id,
        downloadFilename: targetFile.original_filename,
        expiresInSeconds: settings.presigned_get_ttl_seconds,
      });

      return {
        file_id: targetFile.id,
        version_seq: targetFile.version_seq,
        version_id: targetFile.storage_version_id,
        filename: targetFile.original_filename,
        mime_type: targetFile.mime_type,
        size_bytes: Number(targetFile.size_bytes),
        download_url: downloadUrl,
        expires_in_seconds: settings.presigned_get_ttl_seconds,
      };
    },
  );

  // --- Fshirje e nje skedari vetem kur i perket nje dorezimi Draft ---
  r.delete(
    '/api/v1/files/:fileId',
    {
      schema: {
        tags: ['Files'],
        summary: 'Delete a file attached to a draft submission (removes MinIO object quietly)',
        params: z.object({ fileId: z.string().uuid() }),
      },
    },
    async (req) => {
      const client = await db.connect();
      let deletedFile: StoredFileRow | null = null;
      let canDeleteObjectFromStorage = false;
      try {
        await client.query('BEGIN');
        const fileRes = await client.query<StoredFileRow>(
          `SELECT * FROM club.stored_files WHERE id = $1 FOR UPDATE`,
          [req.params.fileId],
        );
        if (fileRes.rows.length === 0) {
          throw new AppError(404, 'FILE_NOT_FOUND', 'File not found.');
        }
        const file = fileRes.rows[0];

        // Skedaret e materialeve te klubit menaxhohen permes soft-delete te materialit per audit/backup.
        // Lejohet fshirja direkte per skedaret e dorezimeve draft, raporteve draft/rejected dhe Shtreses 1.
        if (file.owner_type === 'material') {
          throw new AppError(
            409,
            'INVALID_FILE_OWNER',
            'Material files cannot be deleted directly. Archive the material instead.',
          );
        }

        if (file.owner_type === 'school_material') {
          await assertRbac(
            {
              user_id: req.user!.id,
              school_role: req.user!.schoolRole,
              action: 'school_material.manage',
              resource_type: 'school_material',
              resource_id: file.owner_id,
            },
            req.log,
          );
        } else if (file.owner_type === 'purchase_order') {
          const poRes = await client.query<{
            status: string;
            created_by: string;
            project_id: string | null;
            club_status: 'draft' | 'pending_approval' | 'active' | 'rejected' | 'archived';
          }>(
            `SELECT po.status, po.created_by, po.project_id, c.status AS club_status
             FROM club.purchase_orders po
             JOIN club.clubs c ON c.id = po.club_id
             WHERE po.id = $1 AND po.club_id = $2
             FOR UPDATE OF po`,
            [file.owner_id, file.club_id],
          );
          if (poRes.rows.length === 0) {
            throw new AppError(404, 'PURCHASE_ORDER_NOT_FOUND', 'Owning purchase order not found.');
          }
          if (poRes.rows[0].status !== 'draft' && poRes.rows[0].status !== 'returned') {
            throw new AppError(
              409,
              'PURCHASE_ORDER_LOCKED',
              'Shtojcat mund të fshihen vetëm kur Fletë-Porosia është draft ose e kthyer për rishikim.',
            );
          }
          await assertRbac(
            {
              user_id: req.user!.id,
              school_role: req.user!.schoolRole,
              action: 'purchase_order.create',
              resource_type: 'purchase_order',
              resource_id: file.owner_id,
              club_id: file.club_id,
              club_status: poRes.rows[0].club_status,
            },
            req.log,
          );
          // Blloko fshirjen e shtojcave te PO-ve te huaja nga nxenes ose mentore te tjere te klubit
          await assertCanModifyPurchaseOrderFile(client, {
            clubId: file.club_id!,
            projectId: poRes.rows[0].project_id,
            createdBy: poRes.rows[0].created_by,
            userId: req.user!.id,
            schoolRole: req.user!.schoolRole,
          });
        } else if (file.owner_type === 'club_report') {
          const repRes = await client.query<{
            status: string;
            club_status: 'draft' | 'pending_approval' | 'active' | 'rejected' | 'archived';
          }>(
            `SELECT r.status, c.status AS club_status
             FROM club.club_reports r
             JOIN club.clubs c ON c.id = r.club_id
             WHERE r.id = $1 AND r.club_id = $2
             FOR UPDATE OF r`,
            [file.owner_id, file.club_id],
          );
          if (repRes.rows.length === 0) {
            throw new AppError(404, 'REPORT_NOT_FOUND', 'Owning club report not found.');
          }
          await assertRbac(
            {
              user_id: req.user!.id,
              school_role: req.user!.schoolRole,
              action: 'club_report.draft',
              resource_type: 'report',
              resource_id: file.owner_id,
              club_id: file.club_id,
              club_status: repRes.rows[0].club_status,
            },
            req.log,
          );
          if (repRes.rows[0].status !== 'draft' && repRes.rows[0].status !== 'rejected') {
            throw new AppError(
              409,
              'REPORT_LOCKED',
              'Shtojcat mund të fshihen vetëm kur raporti është draft ose i kthyer për rishikim.',
            );
          }
        } else {
          const subRes = await client.query<{
            status: string;
            project_id: string;
            club_status: 'draft' | 'pending_approval' | 'active' | 'rejected' | 'archived';
          }>(
            `SELECT s.status, p.id AS project_id, c.status AS club_status
             FROM club.project_submissions s
             JOIN club.projects p ON p.id = s.project_id
             JOIN club.clubs c ON c.id = p.club_id
             WHERE s.id = $1 AND p.club_id = $2
             FOR UPDATE OF s`,
            [file.owner_id, file.club_id],
          );
          if (subRes.rows.length === 0) {
            throw new AppError(404, 'SUBMISSION_NOT_FOUND', 'Owning submission not found.');
          }
          const owner = subRes.rows[0];

          const teamRes = await client.query(
            `SELECT 1 FROM club.project_members WHERE project_id = $1 AND user_id = $2 LIMIT 1`,
            [owner.project_id, req.user!.id],
          );
          const isMember = teamRes.rows.length > 0;

          // Lejo anetarin e ekipit (project.submit) ose stafin me club.manage (Archived Guard aktiv)
          const submitDecision = await checkRbac(
            {
              user_id: req.user!.id,
              school_role: req.user!.schoolRole,
              action: 'project.submit',
              resource_type: 'file',
              resource_id: file.id,
              club_id: file.club_id,
              club_status: owner.club_status,
              is_team_member: isMember,
            },
            req.log,
          );
          if (!submitDecision.allowed) {
            if (submitDecision.reason === 'CLUB_ARCHIVED') {
              throw new AppError(409, 'CLUB_ARCHIVED', 'This club is archived and read-only.');
            }
            await assertRbac(
              {
                user_id: req.user!.id,
                school_role: req.user!.schoolRole,
                action: 'club.manage',
                resource_type: 'file',
                resource_id: file.id,
                club_id: file.club_id,
                club_status: owner.club_status,
              },
              req.log,
            );
          }

          if (owner.status !== 'draft') {
            throw new AppError(
              409,
              'SUBMISSION_LOCKED',
              'Files can only be deleted while the submission is in draft status.',
            );
          }
        }

        // Mos thirr DeleteObject ne MinIO nese logical_file_key ose storage_object_key
        // ka versione te tjera 'available' (p.sh. v1), per te mos vendosur Delete Marker mbi to
        const otherAvailRes = await client.query(
          `SELECT 1 FROM club.stored_files
           WHERE (logical_file_key = $1 OR (storage_bucket = $2 AND storage_object_key = $3))
             AND id <> $4
             AND upload_status = 'available'
           LIMIT 1`,
          [file.logical_file_key, file.storage_bucket, file.storage_object_key, file.id],
        );
        canDeleteObjectFromStorage = otherAvailRes.rows.length === 0;

        await client.query(`DELETE FROM club.stored_files WHERE id = $1`, [file.id]);
        await client.query('COMMIT');
        deletedFile = file;
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }

      // Fshi objektin ne MinIO pas COMMIT vetem kur asnje version tjeter 'available' nuk e perdor
      if (canDeleteObjectFromStorage) {
        await deleteStoredObjectQuietly(deletedFile.storage_bucket, deletedFile.storage_object_key);
      } else {
        req.log.info(
          { fileId: deletedFile.id, logicalFileKey: deletedFile.logical_file_key },
          'Skipped MinIO DeleteObject because other available versions exist for this file key.',
        );
      }

      await emitAuditLog(
        {
          actorId: req.user!.id,
          action: 'file.deleted',
          resourceType: 'file',
          resourceId: deletedFile.id,
          metadata: {
            club_id: deletedFile.club_id,
            owner_type: deletedFile.owner_type,
            owner_id: deletedFile.owner_id,
            filename: deletedFile.original_filename,
          },
        },
        req.log,
      );
      return { ok: true };
    },
  );
}
