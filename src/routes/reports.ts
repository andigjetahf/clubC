import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { db } from '../lib/clients.js';
import { captureClubStatsSnapshot, captureEquipmentSnapshot } from '../lib/club-snapshots.js';
import { AppError } from '../lib/errors.js';
import {
  assertRbac,
  checkRbac,
  dispatchNotification,
  emitAuditLog,
  fetchUsersBatch,
} from '../lib/internal-clients.js';
import {
  fetchDepartmentHeadOrAdminFallbackIds,
  isDepartmentHeadForUser,
} from '../lib/departments.js';
import { deleteStoredObjectQuietly } from '../lib/storage.js';
import { authenticateRequest } from '../plugins/jwt-auth.js';
import { ClubReportTypeSchema } from '../schemas/common.js';

type ClubForReport = {
  id: string;
  department_id: string;
  name: string;
  academic_year_id: string;
  academic_year_code: string;
  club_lineage_id: string;
  previous_club_id: string | null;
  status: 'draft' | 'pending_approval' | 'active' | 'rejected' | 'archived';
};

async function loadClubForReport(clubId: string): Promise<ClubForReport> {
  const { rows } = await db.query<ClubForReport>(
    `SELECT c.id, c.department_id, c.name, c.academic_year_id, ay.code AS academic_year_code,
            c.club_lineage_id, c.previous_club_id, c.status
     FROM club.clubs c
     JOIN club.academic_years ay ON ay.id = c.academic_year_id
     WHERE c.id = $1`,
    [clubId],
  );
  if (rows.length === 0) {
    throw new AppError(404, 'CLUB_NOT_FOUND', 'Club not found.');
  }
  return rows[0];
}

function serializeReport(row: Record<string, unknown>) {
  const out: Record<string, unknown> = { ...row };
  for (const field of ['submitted_at', 'reviewed_at', 'created_at', 'updated_at']) {
    if (out[field] !== undefined && out[field] !== null) {
      out[field] = new Date(out[field] as string).toISOString();
    }
  }
  return out;
}

const REPORT_TYPE_LABEL: Record<string, string> = {
  start_of_year: 'Raport Fillimi Viti',
  mid_year: 'Raport i Mesit të Vitit',
  final: 'Raport Përfundimtar',
};

export async function reportRoutes(app: FastifyInstance): Promise<void> {
  const r = app.withTypeProvider<ZodTypeProvider>();
  r.addHook('preHandler', authenticateRequest);

  // Lista qendrore e raporteve ne pritje miratimi (Shef_Departamenti & Admin).
  // Perdoret prefiksi /api/v1/clubs/pending-reports per te perputhur regex-in ekzistues te Nginx.
  r.get(
    '/api/v1/clubs/pending-reports',
    {
      schema: {
        tags: ['Club Reports'],
        summary: 'List all submitted club periodic reports pending department head review',
      },
    },
    async (req) => {
      await assertRbac(
        {
          user_id: req.user!.id,
          school_role: req.user!.schoolRole,
          action: 'club_report.review',
          resource_type: 'report',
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
        submitted_by: string | null;
      } & Record<string, unknown>>(
        `SELECT r.*,
                c.name AS club_name,
                c.status AS club_status,
                c.department_id,
                d.name AS department_name,
                c.is_rollover,
                ay.code AS academic_year_code,
                (SELECT COUNT(*)::int FROM club.stored_files f
                 WHERE f.owner_type = 'club_report' AND f.owner_id = r.id AND f.upload_status = 'available') AS attachments_count
         FROM club.club_reports r
         JOIN club.clubs c ON c.id = r.club_id
         JOIN club.departments d ON d.id = c.department_id
         JOIN club.academic_years ay ON ay.id = r.academic_year_id
         WHERE r.status = 'submitted'
           ${deptFilterSql}
         ORDER BY r.submitted_at ASC`,
        params,
      );

      const submitters = await fetchUsersBatch(
        rows.map((row) => row.submitted_by).filter((id): id is string => Boolean(id)),
        req.log,
      );

      return {
        items: rows.map((row) => ({
          ...serializeReport(row),
          submitter: row.submitted_by ? (submitters.get(row.submitted_by) ?? null) : null,
        })),
      };
    },
  );

  // Liston raportet periodike te nje klubi specifik (stafi i klubit + rolet mbikqyrese)
  r.get(
    '/api/v1/clubs/:clubId/reports',
    {
      schema: {
        tags: ['Club Reports'],
        summary: 'List periodic reports for a club with attachment counts',
        params: z.object({ clubId: z.string().uuid() }),
      },
    },
    async (req) => {
      const club = await loadClubForReport(req.params.clubId);
      const [draftCheck, reviewCheck, globalReportCheck] = await Promise.all([
        checkRbac(
          {
            user_id: req.user!.id,
            school_role: req.user!.schoolRole,
            action: 'club_report.draft',
            resource_type: 'report',
            club_id: club.id,
            club_status: club.status,
          },
          req.log,
        ),
        checkRbac(
          {
            user_id: req.user!.id,
            school_role: req.user!.schoolRole,
            action: 'club_report.review',
            resource_type: 'report',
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
            action: 'report.read',
            resource_type: 'report',
            club_id: club.id,
            club_status: club.status,
          },
          req.log,
        ),
      ]);

      if (!draftCheck.allowed && !reviewCheck.allowed && !globalReportCheck.allowed) {
        throw new AppError(403, 'FORBIDDEN', 'Vetëm stafi i klubit dhe rolet mbikëqyrëse kanë qasje te raportet.');
      }

      const { rows } = await db.query<{ id: string } & Record<string, unknown>>(
        `SELECT r.*,
                (SELECT COUNT(*)::int FROM club.stored_files f
                 WHERE f.owner_type = 'club_report' AND f.owner_id = r.id AND f.upload_status = 'available') AS attachments_count
         FROM club.club_reports r
         WHERE r.club_id = $1
         ORDER BY r.created_at DESC`,
        [club.id],
      );

      return { items: rows.map((row) => serializeReport(row)) };
    },
  );

  // Detajet e nje raporti periodik + skedaret e bashkangjitur (PDF/DOCX/XLSX)
  r.get(
    '/api/v1/clubs/:clubId/reports/:reportId',
    {
      schema: {
        tags: ['Club Reports'],
        summary: 'Get a club periodic report with attached files and snapshots',
        params: z.object({ clubId: z.string().uuid(), reportId: z.string().uuid() }),
      },
    },
    async (req) => {
      const club = await loadClubForReport(req.params.clubId);
      const [draftCheck, reviewCheck, globalReportCheck] = await Promise.all([
        checkRbac(
          {
            user_id: req.user!.id,
            school_role: req.user!.schoolRole,
            action: 'club_report.draft',
            resource_type: 'report',
            club_id: club.id,
            club_status: club.status,
          },
          req.log,
        ),
        checkRbac(
          {
            user_id: req.user!.id,
            school_role: req.user!.schoolRole,
            action: 'club_report.review',
            resource_type: 'report',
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
            action: 'report.read',
            resource_type: 'report',
            club_id: club.id,
            club_status: club.status,
          },
          req.log,
        ),
      ]);

      if (!draftCheck.allowed && !reviewCheck.allowed && !globalReportCheck.allowed) {
        throw new AppError(403, 'FORBIDDEN', 'Nuk keni leje për të parë këtë raport.');
      }

      const { rows } = await db.query(
        `SELECT * FROM club.club_reports WHERE id = $1 AND club_id = $2`,
        [req.params.reportId, club.id],
      );
      if (rows.length === 0) {
        throw new AppError(404, 'REPORT_NOT_FOUND', 'Club report not found.');
      }

      const filesRes = await db.query(
        `SELECT id, logical_file_key, version_seq, original_filename, mime_type,
                size_bytes::text AS size_bytes, storage_version_id, uploaded_by, created_at
         FROM club.stored_files
         WHERE owner_type = 'club_report' AND owner_id = $1 AND upload_status = 'available'
         ORDER BY created_at DESC`,
        [req.params.reportId],
      );

      return {
        report: serializeReport(rows[0]),
        files: filesRes.rows.map((f) => ({
          ...f,
          size_bytes: Number(f.size_bytes),
          created_at: new Date(f.created_at as string).toISOString(),
        })),
      };
    },
  );

  // Krijim i nje draft-raporti periodik (Mesues_Mentor, Mesues_Primar, Admin; lejohet edhe per klub archived via resource_type='report')
  r.post(
    '/api/v1/clubs/:clubId/reports',
    {
      schema: {
        tags: ['Club Reports'],
        summary: 'Create a draft periodic report for a club',
        params: z.object({ clubId: z.string().uuid() }),
        body: z.object({
          report_type: ClubReportTypeSchema,
          period_label: z.string().max(64).default(''),
          title: z.string().min(2).max(255),
          summary: z.string().default(''),
          achievements: z.string().default(''),
          challenges: z.string().default(''),
          next_steps: z.string().default(''),
        }),
      },
    },
    async (req, reply) => {
      const club = await loadClubForReport(req.params.clubId);
      await assertRbac(
        {
          user_id: req.user!.id,
          school_role: req.user!.schoolRole,
          action: 'club_report.draft',
          resource_type: 'report',
          club_id: club.id,
          club_status: club.status,
        },
        req.log,
      );

      // Per start_of_year dhe final lejohet vetem 1 raport jo-rejected per (club_id, academic_year_id)
      if (req.body.report_type === 'start_of_year' || req.body.report_type === 'final') {
        const dupRes = await db.query(
          `SELECT id FROM club.club_reports
           WHERE club_id = $1 AND academic_year_id = $2
             AND report_type = $3 AND status <> 'rejected'
           LIMIT 1`,
          [club.id, club.academic_year_id, req.body.report_type],
        );
        if (dupRes.rows.length > 0) {
          throw new AppError(
            409,
            'REPORT_ALREADY_EXISTS',
            `Ekziston tashmë një ${REPORT_TYPE_LABEL[req.body.report_type]} aktiv për këtë klub dhe vit shkollor.`,
          );
        }
      }

      // Per start_of_year ne nje klub rollover, snapshot merret nga viti i kaluar (previous_club_id)
      const snapshotClubId =
        req.body.report_type === 'start_of_year' && club.previous_club_id
          ? club.previous_club_id
          : club.id;
      const [statsSnapshot, equipmentSnapshot] = await Promise.all([
        captureClubStatsSnapshot(db, snapshotClubId),
        captureEquipmentSnapshot(db, club.club_lineage_id),
      ]);

      const { rows } = await db.query(
        `INSERT INTO club.club_reports
           (club_id, academic_year_id, report_type, period_label, title, summary,
            achievements, challenges, next_steps, stats_snapshot, equipment_snapshot,
            status, created_by, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11::jsonb, 'draft', $12, $12)
         RETURNING *`,
        [
          club.id,
          club.academic_year_id,
          req.body.report_type,
          req.body.period_label.trim(),
          req.body.title.trim(),
          req.body.summary,
          req.body.achievements,
          req.body.challenges,
          req.body.next_steps,
          JSON.stringify(statsSnapshot),
          JSON.stringify(equipmentSnapshot),
          req.user!.id,
        ],
      );

      return reply.code(201).send({ report: serializeReport(rows[0]) });
    },
  );

  // Editim i draft-raportit (ose raportit te kthyer per rishikim 'rejected')
  r.patch(
    '/api/v1/clubs/:clubId/reports/:reportId',
    {
      schema: {
        tags: ['Club Reports'],
        summary: 'Update a draft or rejected club periodic report',
        params: z.object({ clubId: z.string().uuid(), reportId: z.string().uuid() }),
        body: z.object({
          period_label: z.string().max(64).optional(),
          title: z.string().min(2).max(255).optional(),
          summary: z.string().optional(),
          achievements: z.string().optional(),
          challenges: z.string().optional(),
          next_steps: z.string().optional(),
        }),
      },
    },
    async (req) => {
      const club = await loadClubForReport(req.params.clubId);
      await assertRbac(
        {
          user_id: req.user!.id,
          school_role: req.user!.schoolRole,
          action: 'club_report.draft',
          resource_type: 'report',
          resource_id: req.params.reportId,
          club_id: club.id,
          club_status: club.status,
        },
        req.log,
      );

      const existingRes = await db.query<{ status: string }>(
        `SELECT status FROM club.club_reports WHERE id = $1 AND club_id = $2`,
        [req.params.reportId, club.id],
      );
      if (existingRes.rows.length === 0) {
        throw new AppError(404, 'REPORT_NOT_FOUND', 'Club report not found.');
      }
      if (existingRes.rows[0].status !== 'draft' && existingRes.rows[0].status !== 'rejected') {
        throw new AppError(
          409,
          'REPORT_LOCKED',
          `Vetëm raportet në status draft ose rejected mund të editohen (aktual: ${existingRes.rows[0].status}).`,
        );
      }

      const { rows } = await db.query(
        `UPDATE club.club_reports
         SET period_label = COALESCE($2, period_label),
             title = COALESCE($3, title),
             summary = COALESCE($4, summary),
             achievements = COALESCE($5, achievements),
             challenges = COALESCE($6, challenges),
             next_steps = COALESCE($7, next_steps),
             updated_by = $8
         WHERE id = $1 AND club_id = $9
         RETURNING *`,
        [
          req.params.reportId,
          req.body.period_label !== undefined ? req.body.period_label.trim() : null,
          req.body.title?.trim() ?? null,
          req.body.summary ?? null,
          req.body.achievements ?? null,
          req.body.challenges ?? null,
          req.body.next_steps ?? null,
          req.user!.id,
          club.id,
        ],
      );

      return { report: serializeReport(rows[0]) };
    },
  );

  // Dorezimi zyrtar i raportit te Shef_Departamenti (vetem Mesues_Primar & Admin)
  r.post(
    '/api/v1/clubs/:clubId/reports/:reportId/submit',
    {
      schema: {
        tags: ['Club Reports'],
        summary: 'Submit a club periodic report to Shef_Departamenti (captures frozen snapshots)',
        params: z.object({ clubId: z.string().uuid(), reportId: z.string().uuid() }),
      },
    },
    async (req) => {
      const club = await loadClubForReport(req.params.clubId);
      await assertRbac(
        {
          user_id: req.user!.id,
          school_role: req.user!.schoolRole,
          action: 'club_report.submit',
          resource_type: 'report',
          resource_id: req.params.reportId,
          club_id: club.id,
          club_status: club.status,
        },
        req.log,
      );

      const client = await db.connect();
      let submittedReport: Record<string, unknown>;
      let reportType = '';
      let reportTitle = '';
      let isResubmit = false;
      try {
        await client.query('BEGIN');
        const repRes = await client.query<{
          id: string;
          report_type: string;
          title: string;
          status: string;
        }>(
          `SELECT id, report_type, title, status
           FROM club.club_reports
           WHERE id = $1 AND club_id = $2
           FOR UPDATE`,
          [req.params.reportId, club.id],
        );
        if (repRes.rows.length === 0) {
          throw new AppError(404, 'REPORT_NOT_FOUND', 'Club report not found.');
        }
        const rep = repRes.rows[0];
        if (rep.status !== 'draft' && rep.status !== 'rejected') {
          throw new AppError(
            409,
            'INVALID_STATUS_TRANSITION',
            `Vetëm raportet draft ose rejected mund të dorëzohen (aktual: ${rep.status}).`,
          );
        }

        reportType = rep.report_type;
        reportTitle = rep.title;
        isResubmit = rep.status === 'rejected';

        // Rifresko dhe ngrir snapshot-in ne momentin e dorezimit zyrtar
        const snapshotClubId =
          rep.report_type === 'start_of_year' && club.previous_club_id
            ? club.previous_club_id
            : club.id;
        const [statsSnapshot, equipmentSnapshot] = await Promise.all([
          captureClubStatsSnapshot(client, snapshotClubId),
          captureEquipmentSnapshot(client, club.club_lineage_id),
        ]);

        const { rows } = await client.query(
          `UPDATE club.club_reports
           SET status = 'submitted',
               stats_snapshot = $2::jsonb,
               equipment_snapshot = $3::jsonb,
               submitted_by = $4,
               submitted_at = NOW(),
               reviewed_by = NULL,
               reviewed_at = NULL,
               review_note = '',
               updated_by = $4
           WHERE id = $1
           RETURNING *`,
          [rep.id, JSON.stringify(statsSnapshot), JSON.stringify(equipmentSnapshot), req.user!.id],
        );
        submittedReport = rows[0];
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }

      // Njofto Shefin e Departamentit te klubit (me fallback te Admin kur mungon ose eshte jo-aktiv)
      const deptHeads = await fetchDepartmentHeadOrAdminFallbackIds(club.department_id, req.log);
      if (deptHeads.length > 0) {
        await dispatchNotification(
          {
            recipientUserIds: deptHeads,
            category: 'club_report',
            title: isResubmit
              ? `${REPORT_TYPE_LABEL[reportType] ?? 'Raport'} i ridërguar: ${club.name}`
              : `${REPORT_TYPE_LABEL[reportType] ?? 'Raport'} i ri: ${club.name}`,
            body: `${req.user!.name} ${isResubmit ? 'ridërgoi' : 'dorëzoi'} raportin "${reportTitle}" për klubin "${club.name}" (${club.academic_year_code}).`,
            payload: {
              club_id: club.id,
              report_id: req.params.reportId,
              report_type: reportType,
              status: 'submitted',
            },
          },
          req.log,
        );
      }

      await emitAuditLog(
        {
          actorId: req.user!.id,
          action: isResubmit ? 'club_report.resubmitted' : 'club_report.submitted',
          resourceType: 'report',
          resourceId: req.params.reportId,
          metadata: { club_id: club.id, report_type: reportType },
        },
        req.log,
      );

      return { report: serializeReport(submittedReport) };
    },
  );

  // Shqyrtimi i raportit periodik nga Shef_Departamenti ose Admin
  r.post(
    '/api/v1/clubs/:clubId/reports/:reportId/review',
    {
      schema: {
        tags: ['Club Reports'],
        summary: 'Approve or reject a submitted club periodic report (Shef_Departamenti / Admin)',
        params: z.object({ clubId: z.string().uuid(), reportId: z.string().uuid() }),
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
          'Komenti i shqyrtimit është i detyrueshëm kur kthehet një raport për rishikim.',
        );
      }

      const club = await loadClubForReport(req.params.clubId);
      await assertRbac(
        {
          user_id: req.user!.id,
          school_role: req.user!.schoolRole,
          action: 'club_report.review',
          resource_type: 'report',
          resource_id: req.params.reportId,
          club_id: club.id,
          club_status: club.status,
          is_department_head: await isDepartmentHeadForUser(club.department_id, req.user!),
        },
        req.log,
      );

      const client = await db.connect();
      let updatedReport: Record<string, unknown>;
      let reportMeta: { report_type: string; title: string; submitted_by: string | null };
      try {
        await client.query('BEGIN');
        const repRes = await client.query<{
          id: string;
          report_type: string;
          title: string;
          status: string;
          created_by: string;
          submitted_by: string | null;
        }>(
          `SELECT id, report_type, title, status, created_by, submitted_by
           FROM club.club_reports
           WHERE id = $1 AND club_id = $2
           FOR UPDATE`,
          [req.params.reportId, club.id],
        );
        if (repRes.rows.length === 0) {
          throw new AppError(404, 'REPORT_NOT_FOUND', 'Club report not found.');
        }
        if (repRes.rows[0].status !== 'submitted') {
          throw new AppError(
            409,
            'INVALID_STATUS_TRANSITION',
            `Vetëm raportet në status submitted mund të shqyrtohen (aktual: ${repRes.rows[0].status}).`,
          );
        }
        // Separation of Duties: krijuesi ose dorezuesi i raportit nuk mund ta miratoje vete (pervec Admin)
        if (
          req.user!.schoolRole !== 'Admin' &&
          (repRes.rows[0].submitted_by === req.user!.id || repRes.rows[0].created_by === req.user!.id)
        ) {
          throw new AppError(
            403,
            'SELF_APPROVAL_FORBIDDEN',
            'Nuk mund të miratoni ose refuzoni raportin që e keni krijuar ose dorëzuar vetë.',
          );
        }
        reportMeta = repRes.rows[0];

        const { rows } = await client.query(
          `UPDATE club.club_reports
           SET status = $2,
               reviewed_by = $3,
               reviewed_at = NOW(),
               review_note = $4,
               updated_by = $3
           WHERE id = $1
           RETURNING *`,
          [req.params.reportId, req.body.decision, req.user!.id, note],
        );
        updatedReport = rows[0];
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }

      const teachersRes = await db.query<{ user_id: string }>(
        `SELECT user_id FROM club.club_members
         WHERE club_id = $1 AND status = 'active' AND member_role = 'primary_teacher'`,
        [club.id],
      );
      const recipients = Array.from(
        new Set([
          ...teachersRes.rows.map((t) => t.user_id),
          ...(reportMeta.submitted_by ? [reportMeta.submitted_by] : []),
        ]),
      );

      await dispatchNotification(
        {
          recipientUserIds: recipients,
          category: 'club_report',
          title:
            req.body.decision === 'approved'
              ? `Raporti u aprovua: ${reportMeta.title}`
              : `Raporti u kthye për rishikim: ${reportMeta.title}`,
          body:
            req.body.decision === 'approved'
              ? `${REPORT_TYPE_LABEL[reportMeta.report_type] ?? 'Raporti'} për klubin "${club.name}" u aprovua.${note ? ` Shënim: ${note}` : ''}`
              : `${REPORT_TYPE_LABEL[reportMeta.report_type] ?? 'Raporti'} për klubin "${club.name}" u kthye për rishikim. Komenti: ${note}`,
          payload: {
            club_id: club.id,
            report_id: req.params.reportId,
            report_type: reportMeta.report_type,
            decision: req.body.decision,
          },
        },
        req.log,
      );

      await emitAuditLog(
        {
          actorId: req.user!.id,
          action: req.body.decision === 'approved' ? 'club_report.approved' : 'club_report.rejected',
          resourceType: 'report',
          resourceId: req.params.reportId,
          metadata: { club_id: club.id, decision: req.body.decision, review_note: note },
        },
        req.log,
      );

      return { report: serializeReport(updatedReport) };
    },
  );

  // Fshirja e nje draft-raporti periodik (vetem kur status='draft'; pastron edhe shtojcat ne MinIO)
  r.delete(
    '/api/v1/clubs/:clubId/reports/:reportId',
    {
      schema: {
        tags: ['Club Reports'],
        summary: 'Delete a draft club periodic report and its unshared MinIO attachments',
        params: z.object({ clubId: z.string().uuid(), reportId: z.string().uuid() }),
      },
    },
    async (req) => {
      const club = await loadClubForReport(req.params.clubId);
      await assertRbac(
        {
          user_id: req.user!.id,
          school_role: req.user!.schoolRole,
          action: 'club_report.draft',
          resource_type: 'report',
          resource_id: req.params.reportId,
          club_id: club.id,
          club_status: club.status,
        },
        req.log,
      );

      const client = await db.connect();
      let filesToCleanup: Array<{ storage_bucket: string; storage_object_key: string }> = [];
      let reportTitle = '';
      let reportType = '';
      try {
        await client.query('BEGIN');
        const repRes = await client.query<{
          id: string;
          title: string;
          report_type: string;
          status: string;
        }>(
          `SELECT id, title, report_type, status
           FROM club.club_reports
           WHERE id = $1 AND club_id = $2
           FOR UPDATE`,
          [req.params.reportId, club.id],
        );
        if (repRes.rows.length === 0) {
          throw new AppError(404, 'REPORT_NOT_FOUND', 'Club report not found.');
        }
        if (repRes.rows[0].status !== 'draft') {
          throw new AppError(
            409,
            'REPORT_LOCKED',
            `Vetëm raportet në status draft mund të fshihen (aktual: ${repRes.rows[0].status}).`,
          );
        }
        reportTitle = repRes.rows[0].title;
        reportType = repRes.rows[0].report_type;

        // Mblidh vetem shtojcat qe nuk ndahen me asnje rekord tjeter 'available'
        const filesRes = await client.query<{
          storage_bucket: string;
          storage_object_key: string;
        }>(
          `SELECT DISTINCT f.storage_bucket, f.storage_object_key
           FROM club.stored_files f
           WHERE f.owner_type = 'club_report'
             AND f.owner_id = $1
             AND NOT EXISTS (
               SELECT 1 FROM club.stored_files other
               WHERE other.storage_bucket = f.storage_bucket
                 AND other.storage_object_key = f.storage_object_key
                 AND other.upload_status = 'available'
                 AND NOT (other.owner_type = 'club_report' AND other.owner_id = $1)
             )`,
          [req.params.reportId],
        );
        filesToCleanup = filesRes.rows;

        await client.query(
          `DELETE FROM club.stored_files WHERE owner_type = 'club_report' AND owner_id = $1`,
          [req.params.reportId],
        );
        await client.query(
          `DELETE FROM club.club_reports WHERE id = $1 AND club_id = $2`,
          [req.params.reportId, club.id],
        );
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }

      for (const f of filesToCleanup) {
        await deleteStoredObjectQuietly(f.storage_bucket, f.storage_object_key);
      }

      await emitAuditLog(
        {
          actorId: req.user!.id,
          action: 'club_report.deleted',
          resourceType: 'report',
          resourceId: req.params.reportId,
          metadata: {
            club_id: club.id,
            title: reportTitle,
            report_type: reportType,
            cleaned_files: filesToCleanup.length,
          },
        },
        req.log,
      );
      return { ok: true };
    },
  );
}
