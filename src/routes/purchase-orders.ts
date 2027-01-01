import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import type pg from 'pg';
import { z } from 'zod';
import { CLUB_TEACHER_ELIGIBLE_ROLES, canViewUnpublishedClub } from '../lib/club-access.js';
import { db } from '../lib/clients.js';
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
import { CurrencySchema, PurchaseOrderStatusSchema } from '../schemas/common.js';

type PurchaseOrderRow = {
  id: string;
  order_code: string;
  club_id: string;
  project_id: string | null;
  academic_year_id: string;
  title: string;
  justification: string;
  currency: 'ALL' | 'EUR' | 'USD';
  estimated_total: string;
  needed_by_date: string | null;
  status:
    | 'draft'
    | 'submitted'
    | 'teacher_verified'
    | 'returned'
    | 'approved'
    | 'rejected'
    | 'ordered'
    | 'delivered'
    | 'cancelled';
  submitted_by: string | null;
  submitted_at: string | null;
  teacher_verified_by: string | null;
  teacher_verified_at: string | null;
  teacher_verify_note: string;
  dept_reviewed_by: string | null;
  dept_reviewed_at: string | null;
  dept_review_note: string;
  ordered_by: string | null;
  ordered_at: string | null;
  delivered_by: string | null;
  delivered_at: string | null;
  procurement_reference: string;
  procurement_note: string;
  created_by: string;
  updated_by: string;
  created_at: string;
  updated_at: string;
  club_name: string;
  club_department_id: string;
  club_status: 'draft' | 'pending_approval' | 'active' | 'rejected' | 'archived';
  club_created_by: string;
  project_title?: string | null;
  project_tier?: string | null;
};

function serializeOrder(row: Record<string, unknown>) {
  const out: Record<string, unknown> = { ...row };
  if (out.estimated_total !== undefined && out.estimated_total !== null) {
    out.estimated_total = Number(out.estimated_total);
  }
  for (const field of [
    'submitted_at',
    'teacher_verified_at',
    'dept_reviewed_at',
    'ordered_at',
    'delivered_at',
    'created_at',
    'updated_at',
  ]) {
    if (out[field] !== undefined && out[field] !== null) {
      out[field] = new Date(out[field] as string).toISOString();
    }
  }
  return out;
}

function serializeItem(row: Record<string, unknown>) {
  return {
    ...row,
    quantity: Number(row.quantity),
    estimated_unit_price: Number(row.estimated_unit_price),
    line_total: Number(row.line_total),
    created_at: row.created_at ? new Date(row.created_at as string).toISOString() : undefined,
  };
}

async function loadOrderWithClub(
  orderId: string,
  client: pg.Pool | pg.PoolClient = db,
  forUpdate = false,
): Promise<PurchaseOrderRow> {
  const lock = forUpdate ? 'FOR UPDATE OF po' : '';
  const { rows } = await client.query<PurchaseOrderRow>(
    `SELECT po.*,
            c.name AS club_name,
            c.department_id AS club_department_id,
            c.status AS club_status,
            c.created_by AS club_created_by,
            p.title AS project_title,
            p.project_tier AS project_tier
     FROM club.purchase_orders po
     JOIN club.clubs c ON c.id = po.club_id
     LEFT JOIN club.projects p ON p.id = po.project_id
     WHERE po.id = $1
     ${lock}`,
    [orderId],
  );
  if (rows.length === 0) {
    throw new AppError(404, 'PURCHASE_ORDER_NOT_FOUND', 'Fletë-Porosia nuk u gjet.');
  }
  return rows[0];
}

// Ri-llogarit estimated_total nga shuma e line_total te rreshtave
async function recalculateOrderTotal(
  client: pg.PoolClient,
  orderId: string,
): Promise<number> {
  const { rows } = await client.query<{ total: string }>(
    `UPDATE club.purchase_orders po
     SET estimated_total = COALESCE((
       SELECT ROUND(SUM(i.line_total), 2)
       FROM club.purchase_order_items i
       WHERE i.purchase_order_id = po.id
     ), 0)
     WHERE po.id = $1
     RETURNING estimated_total::text AS total`,
    [orderId],
  );
  return Number(rows[0]?.total ?? 0);
}

// Kontrollon nese perdoruesi ka te drejte te ndryshoje draft/returned Flete-Porosi
async function assertCanEditOrder(
  order: PurchaseOrderRow,
  user: { id: string; schoolRole: 'Admin' | 'Drejtoria' | 'Zyra_Mesimore' | 'Shef_Departamenti' | 'Mesues' | 'Nxenes' },
  log: Parameters<typeof checkRbac>[1],
): Promise<void> {
  await assertRbac(
    {
      user_id: user.id,
      school_role: user.schoolRole,
      action: 'purchase_order.create',
      resource_type: 'purchase_order',
      resource_id: order.id,
      club_id: order.club_id,
      club_status: order.club_status,
    },
    log,
  );
  if (order.created_by === user.id || user.schoolRole === 'Admin') {
    return;
  }
  // Lejo vetem Mesues_Primar aktiv te klubit ose anetar aktiv te ekipit te projektit te lidhur
  const memberRes = await db.query<{ member_role: string }>(
    `SELECT member_role FROM club.club_members
     WHERE club_id = $1 AND user_id = $2 AND status = 'active' LIMIT 1`,
    [order.club_id, user.id],
  );
  if (memberRes.rows.length === 0) {
    throw new AppError(403, 'FORBIDDEN', 'Nuk keni leje të modifikoni këtë Fletë-Porosi.');
  }
  if (memberRes.rows[0].member_role === 'primary_teacher') {
    return;
  }
  if (order.project_id) {
    const teamRes = await db.query(
      `SELECT 1 FROM club.project_members WHERE project_id = $1 AND user_id = $2 LIMIT 1`,
      [order.project_id, user.id],
    );
    if (teamRes.rows.length > 0) {
      return;
    }
  }
  throw new AppError(403, 'FORBIDDEN', 'Nuk keni leje të modifikoni këtë Fletë-Porosi.');
}

const OrderItemInputSchema = z.object({
  item_name: z.string().min(2).max(200),
  technical_spec: z.string().max(2000).default(''),
  quantity: z.number().positive(),
  unit: z.string().min(1).max(32).default('copë'),
  estimated_unit_price: z.number().min(0).default(0),
  source_url: z
    .string()
    .url()
    .refine((u) => /^https?:\/\//i.test(u), 'URL duhet të fillojë me http ose https.')
    .nullable()
    .optional(),
  supplier_name: z.string().max(160).default(''),
  sort_order: z.number().int().min(0).default(0),
});

export async function purchaseOrderRoutes(app: FastifyInstance): Promise<void> {
  const r = app.withTypeProvider<ZodTypeProvider>();
  r.addHook('preHandler', authenticateRequest);

  // Lista qendrore e Flete-Porosive ne pritje te Shef_Departamenti / Admin
  r.get(
    '/api/v1/purchase-orders/pending-review',
    {
      schema: {
        tags: ['Purchase Orders'],
        summary: 'List teacher-verified purchase orders pending department approval or ordering',
      },
    },
    async (req) => {
      await assertRbac(
        {
          user_id: req.user!.id,
          school_role: req.user!.schoolRole,
          action: 'purchase_order.dept_approve',
          resource_type: 'purchase_order',
        },
        req.log,
      );
      const params: unknown[] = [];
      let deptFilterSql = '';
      if (req.user!.schoolRole === 'Shef_Departamenti') {
        params.push(req.user!.id);
        deptFilterSql = `AND d.head_user_id = $1::uuid AND d.is_active = TRUE`;
      }

      const { rows } = await db.query(
        `SELECT po.*,
                c.name AS club_name,
                c.status AS club_status,
                c.department_id,
                d.name AS department_name,
                p.title AS project_title,
                p.project_tier AS project_tier,
                (SELECT COUNT(*)::int FROM club.purchase_order_items i WHERE i.purchase_order_id = po.id) AS items_count,
                (SELECT COUNT(*)::int FROM club.stored_files f
                 WHERE f.owner_type = 'purchase_order' AND f.owner_id = po.id AND f.upload_status = 'available') AS attachments_count
         FROM club.purchase_orders po
         JOIN club.clubs c ON c.id = po.club_id
         JOIN club.departments d ON d.id = c.department_id
         LEFT JOIN club.projects p ON p.id = po.project_id
         WHERE po.status IN ('teacher_verified', 'approved', 'ordered')
           ${deptFilterSql}
         ORDER BY
           CASE po.status
             WHEN 'teacher_verified' THEN 1
             WHEN 'approved' THEN 2
             ELSE 3
           END,
           po.updated_at ASC`,
        params,
      );
      return { items: rows.map((row) => serializeOrder(row)) };
    },
  );

  // Lista e Flete-Porosive brenda nje klubi
  r.get(
    '/api/v1/clubs/:clubId/purchase-orders',
    {
      schema: {
        tags: ['Purchase Orders'],
        summary: 'List purchase orders for a club (optionally filtered by status or project)',
        params: z.object({ clubId: z.string().uuid() }),
        querystring: z.object({
          status: PurchaseOrderStatusSchema.optional(),
          project_id: z.string().uuid().optional(),
        }),
      },
    },
    async (req) => {
      const clubRes = await db.query<{
        id: string;
        status: 'draft' | 'pending_approval' | 'active' | 'rejected' | 'archived';
        created_by: string;
      }>(`SELECT id, status, created_by FROM club.clubs WHERE id = $1`, [req.params.clubId]);
      if (clubRes.rows.length === 0) {
        throw new AppError(404, 'CLUB_NOT_FOUND', 'Club not found.');
      }
      const club = clubRes.rows[0];
      if (!(await canViewUnpublishedClub(club, req.user!))) {
        throw new AppError(403, 'FORBIDDEN', 'Purchase orders for this club are not accessible.');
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

      const params: unknown[] = [club.id];
      const filters: string[] = [`po.club_id = $1`];
      if (req.query.status) {
        params.push(req.query.status);
        filters.push(`po.status = $${params.length}`);
      }
      if (req.query.project_id) {
        params.push(req.query.project_id);
        filters.push(`po.project_id = $${params.length}`);
      }

      const { rows } = await db.query(
        `SELECT po.*,
                c.name AS club_name,
                c.status AS club_status,
                p.title AS project_title,
                p.project_tier AS project_tier,
                (SELECT COUNT(*)::int FROM club.purchase_order_items i WHERE i.purchase_order_id = po.id) AS items_count,
                (SELECT COUNT(*)::int FROM club.stored_files f
                 WHERE f.owner_type = 'purchase_order' AND f.owner_id = po.id AND f.upload_status = 'available') AS attachments_count
         FROM club.purchase_orders po
         JOIN club.clubs c ON c.id = po.club_id
         LEFT JOIN club.projects p ON p.id = po.project_id
         WHERE ${filters.join(' AND ')}
         ORDER BY po.created_at DESC`,
        params,
      );

      return { items: rows.map((row) => serializeOrder(row)) };
    },
  );

  // Krijim i nje draft Flete-Porosie (project_id opsional per klubin; i detyrueshme hard/legendary kur lidhet me projekt)
  r.post(
    '/api/v1/clubs/:clubId/purchase-orders',
    {
      schema: {
        tags: ['Purchase Orders'],
        summary: 'Create a draft purchase order for a club or Hard/Legendary project',
        params: z.object({ clubId: z.string().uuid() }),
        body: z.object({
          project_id: z.string().uuid().nullable().optional(),
          title: z.string().min(2).max(255),
          justification: z.string().max(4000).default(''),
          currency: CurrencySchema.default('ALL'),
          needed_by_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
          items: z.array(OrderItemInputSchema).max(100).optional(),
        }),
      },
    },
    async (req, reply) => {
      const clubRes = await db.query<{
        id: string;
        name: string;
        academic_year_id: string;
        status: 'draft' | 'pending_approval' | 'active' | 'rejected' | 'archived';
      }>(
        `SELECT id, name, academic_year_id, status FROM club.clubs WHERE id = $1`,
        [req.params.clubId],
      );
      if (clubRes.rows.length === 0) {
        throw new AppError(404, 'CLUB_NOT_FOUND', 'Club not found.');
      }
      const club = clubRes.rows[0];
      if (club.status !== 'active') {
        throw new AppError(
          409,
          club.status === 'archived' ? 'CLUB_ARCHIVED' : 'CLUB_NOT_ACTIVE',
          'Fletë-Porositë mund të krijohen vetëm në klubet me status active.',
        );
      }

      await assertRbac(
        {
          user_id: req.user!.id,
          school_role: req.user!.schoolRole,
          action: 'purchase_order.create',
          resource_type: 'purchase_order',
          club_id: club.id,
          club_status: club.status,
        },
        req.log,
      );

      // Verifiko lidhjen me projektin: lejohet vetem per projektet hard/legendary.
      // Porosite pa project_id (te pergjithshme te klubit) lejohen vetem per Mesues_Primar ose Admin.
      if (req.body.project_id) {
        const projRes = await db.query<{ id: string; project_tier: string; club_id: string }>(
          `SELECT id, project_tier, club_id FROM club.projects WHERE id = $1 AND club_id = $2`,
          [req.body.project_id, club.id],
        );
        if (projRes.rows.length === 0) {
          throw new AppError(404, 'PROJECT_NOT_FOUND', 'Projekti nuk u gjet në këtë klub.');
        }
        if (
          projRes.rows[0].project_tier !== 'hard' &&
          projRes.rows[0].project_tier !== 'legendary'
        ) {
          throw new AppError(
            422,
            'PURCHASE_ORDER_TIER_RESTRICTED',
            'Fletë-Porositë e projekteve lejohen vetëm për projektet e nivelit Hard dhe Legendary.',
          );
        }
        // Nese krijuesi eshte nxenes, duhet te jete anetar i ekipit te ketij projekti
        if (req.user!.schoolRole === 'Nxenes') {
          const teamRes = await db.query(
            `SELECT 1 FROM club.project_members WHERE project_id = $1 AND user_id = $2 LIMIT 1`,
            [req.body.project_id, req.user!.id],
          );
          if (teamRes.rows.length === 0) {
            throw new AppError(
              403,
              'NOT_TEAM_MEMBER',
              'Vetëm anëtarët e ekipit ose mentorët e projektit mund të hapin Fletë-Porosi për këtë projekt.',
            );
          }
        }
      } else if (!CLUB_TEACHER_ELIGIBLE_ROLES.has(req.user!.schoolRole)) {
        throw new AppError(
          403,
          'PROJECT_ID_REQUIRED',
          'Nxënësit duhet ta lidhin Fletë-Porosinë me një projekt Hard ose Legendary. Porositë e përgjithshme të klubit hapen nga Mësuesi Primar ose Admin.',
        );
      } else if (req.user!.schoolRole !== 'Admin') {
        const verifyCheck = await checkRbac(
          {
            user_id: req.user!.id,
            school_role: req.user!.schoolRole,
            action: 'purchase_order.verify',
            resource_type: 'purchase_order',
            club_id: club.id,
            club_status: club.status,
          },
          req.log,
        );
        if (!verifyCheck.allowed) {
          throw new AppError(
            403,
            'PROJECT_ID_REQUIRED',
            'Porositë e përgjithshme të klubit (pa projekt) mund të krijohen vetëm nga Mësuesi Primar ose Admin.',
          );
        }
      }

      const client = await db.connect();
      try {
        await client.query('BEGIN');
        const seqRes = await client.query<{ seq: string }>(
          `SELECT nextval('club.purchase_order_code_seq')::text AS seq`,
        );
        const yearNum = new Date().getUTCFullYear();
        const orderCode = `PO-${yearNum}-${seqRes.rows[0].seq.padStart(4, '0')}`;

        const { rows } = await client.query<Record<string, unknown>>(
          `INSERT INTO club.purchase_orders
             (order_code, club_id, project_id, academic_year_id, title, justification,
              currency, needed_by_date, status, created_by, updated_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'draft', $9, $9)
           RETURNING *`,
          [
            orderCode,
            club.id,
            req.body.project_id ?? null,
            club.academic_year_id,
            req.body.title.trim(),
            req.body.justification.trim(),
            req.body.currency,
            req.body.needed_by_date ?? null,
            req.user!.id,
          ],
        );
        const order = rows[0];
        const orderId = String(order.id);

        const createdItems: Record<string, unknown>[] = [];
        if (req.body.items && req.body.items.length > 0) {
          for (let idx = 0; idx < req.body.items.length; idx++) {
            const it = req.body.items[idx];
            const itemRes = await client.query(
              `INSERT INTO club.purchase_order_items
                 (purchase_order_id, item_name, technical_spec, quantity, unit,
                  estimated_unit_price, source_url, supplier_name, sort_order)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
               RETURNING *`,
              [
                orderId,
                it.item_name.trim(),
                it.technical_spec.trim(),
                it.quantity,
                it.unit.trim(),
                it.estimated_unit_price,
                it.source_url ?? null,
                it.supplier_name.trim(),
                it.sort_order ?? idx,
              ],
            );
            createdItems.push(serializeItem(itemRes.rows[0]));
          }
          order.estimated_total = await recalculateOrderTotal(client, orderId);
        }

        await client.query('COMMIT');
        await emitAuditLog(
          {
            actorId: req.user!.id,
            action: 'purchase_order.created',
            resourceType: 'purchase_order',
            resourceId: orderId,
            metadata: { club_id: club.id, order_code: orderCode, project_id: req.body.project_id ?? null },
          },
          req.log,
        );
        return reply.code(201).send({ order: serializeOrder(order), items: createdItems });
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    },
  );

  // Detajet e plota te Flete-Porosise + rreshtat + shtojcat MinIO
  r.get(
    '/api/v1/purchase-orders/:orderId',
    {
      schema: {
        tags: ['Purchase Orders'],
        summary: 'Get purchase order details, line items, and MinIO attachments',
        params: z.object({ orderId: z.string().uuid() }),
      },
    },
    async (req) => {
      const order = await loadOrderWithClub(req.params.orderId);
      if (
        !(await canViewUnpublishedClub(
          { id: order.club_id, status: order.club_status, created_by: order.club_created_by },
          req.user!,
        ))
      ) {
        throw new AppError(403, 'FORBIDDEN', 'Purchase order is not accessible.');
      }
      await assertRbac(
        {
          user_id: req.user!.id,
          school_role: req.user!.schoolRole,
          action: 'club.read',
          resource_type: 'club',
          club_id: order.club_id,
          club_status: order.club_status,
          visibility: 'club_only',
        },
        req.log,
      );

      const [itemsRes, filesRes] = await Promise.all([
        db.query(
          `SELECT * FROM club.purchase_order_items
           WHERE purchase_order_id = $1
           ORDER BY sort_order ASC, created_at ASC`,
          [order.id],
        ),
        db.query(
          `SELECT id, logical_file_key, version_seq, original_filename, mime_type,
                  size_bytes::text AS size_bytes, storage_version_id, uploaded_by, created_at
           FROM club.stored_files
           WHERE owner_type = 'purchase_order' AND owner_id = $1 AND upload_status = 'available'
           ORDER BY created_at DESC`,
          [order.id],
        ),
      ]);

      const userIds = [
        order.created_by,
        order.submitted_by,
        order.teacher_verified_by,
        order.dept_reviewed_by,
        order.ordered_by,
        order.delivered_by,
      ].filter((id): id is string => Boolean(id));
      const profiles = await fetchUsersBatch(userIds, req.log);

      return {
        order: {
          ...serializeOrder(order),
          creator: profiles.get(order.created_by) ?? null,
          submitter: order.submitted_by ? (profiles.get(order.submitted_by) ?? null) : null,
          teacher_verifier: order.teacher_verified_by
            ? (profiles.get(order.teacher_verified_by) ?? null)
            : null,
          dept_reviewer: order.dept_reviewed_by
            ? (profiles.get(order.dept_reviewed_by) ?? null)
            : null,
          orderer: order.ordered_by ? (profiles.get(order.ordered_by) ?? null) : null,
          delivery_confirmer: order.delivered_by
            ? (profiles.get(order.delivered_by) ?? null)
            : null,
        },
        items: itemsRes.rows.map((it) => serializeItem(it)),
        attachments: filesRes.rows.map((f) => ({
          ...f,
          size_bytes: Number(f.size_bytes),
          created_at: new Date(f.created_at as string).toISOString(),
        })),
      };
    },
  );

  // Perditesim i metadatave (vetem draft ose returned)
  r.patch(
    '/api/v1/purchase-orders/:orderId',
    {
      schema: {
        tags: ['Purchase Orders'],
        summary: 'Update a draft or returned purchase order',
        params: z.object({ orderId: z.string().uuid() }),
        body: z.object({
          title: z.string().min(2).max(255).optional(),
          justification: z.string().max(4000).optional(),
          currency: CurrencySchema.optional(),
          needed_by_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
        }),
      },
    },
    async (req) => {
      const order = await loadOrderWithClub(req.params.orderId);
      await assertCanEditOrder(order, req.user!, req.log);
      if (order.status !== 'draft' && order.status !== 'returned') {
        throw new AppError(
          409,
          'PURCHASE_ORDER_LOCKED',
          'Fletë-Porosia mund të editohet vetëm kur është draft ose e kthyer për rishikim.',
        );
      }

      const { rows } = await db.query(
        `UPDATE club.purchase_orders
         SET title = COALESCE($2, title),
             justification = COALESCE($3, justification),
             currency = COALESCE($4, currency),
             needed_by_date = CASE WHEN $5::boolean THEN $6::date ELSE needed_by_date END,
             updated_by = $7
         WHERE id = $1
         RETURNING *`,
        [
          order.id,
          req.body.title?.trim() ?? null,
          req.body.justification !== undefined ? req.body.justification.trim() : null,
          req.body.currency ?? null,
          req.body.needed_by_date !== undefined,
          req.body.needed_by_date ?? null,
          req.user!.id,
        ],
      );
      return { order: serializeOrder(rows[0]) };
    },
  );

  // Fshirje e nje draft Flete-Porosie + pastrim i shtojcave MinIO
  r.delete(
    '/api/v1/purchase-orders/:orderId',
    {
      schema: {
        tags: ['Purchase Orders'],
        summary: 'Delete a draft purchase order and clean up its MinIO attachments',
        params: z.object({ orderId: z.string().uuid() }),
      },
    },
    async (req) => {
      const client = await db.connect();
      let filesToCleanup: Array<{ storage_bucket: string; storage_object_key: string }> = [];
      let orderCode = '';
      let clubId = '';
      try {
        await client.query('BEGIN');
        const order = await loadOrderWithClub(req.params.orderId, client, true);
        await assertCanEditOrder(order, req.user!, req.log);
        if (order.status !== 'draft') {
          throw new AppError(409, 'PURCHASE_ORDER_LOCKED', 'Vetëm draft Fletë-Porositë mund të fshihen.');
        }
        orderCode = order.order_code;
        clubId = order.club_id;

        const filesRes = await client.query<{ storage_bucket: string; storage_object_key: string }>(
          `SELECT DISTINCT f.storage_bucket, f.storage_object_key
           FROM club.stored_files f
           WHERE f.owner_type = 'purchase_order' AND f.owner_id = $1`,
          [order.id],
        );
        filesToCleanup = filesRes.rows;

        await client.query(
          `DELETE FROM club.stored_files WHERE owner_type = 'purchase_order' AND owner_id = $1`,
          [order.id],
        );
        await client.query(`DELETE FROM club.purchase_orders WHERE id = $1`, [order.id]);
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
          action: 'purchase_order.deleted',
          resourceType: 'purchase_order',
          resourceId: req.params.orderId,
          metadata: { club_id: clubId, order_code: orderCode },
        },
        req.log,
      );
      return { ok: true };
    },
  );

  // Shtim / editim / fshirje e rreshtave te artikujve (ri-llogarit estimated_total)
  r.post(
    '/api/v1/purchase-orders/:orderId/items',
    {
      schema: {
        tags: ['Purchase Orders'],
        summary: 'Add a line item to a draft or returned purchase order',
        params: z.object({ orderId: z.string().uuid() }),
        body: OrderItemInputSchema,
      },
    },
    async (req, reply) => {
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        const order = await loadOrderWithClub(req.params.orderId, client, true);
        await assertCanEditOrder(order, req.user!, req.log);
        if (order.status !== 'draft' && order.status !== 'returned') {
          throw new AppError(409, 'PURCHASE_ORDER_LOCKED', 'Artikujt mund të shtohen vetëm në draft ose të kthyer.');
        }
        const { rows } = await client.query(
          `INSERT INTO club.purchase_order_items
             (purchase_order_id, item_name, technical_spec, quantity, unit,
              estimated_unit_price, source_url, supplier_name, sort_order)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
           RETURNING *`,
          [
            order.id,
            req.body.item_name.trim(),
            req.body.technical_spec.trim(),
            req.body.quantity,
            req.body.unit.trim(),
            req.body.estimated_unit_price,
            req.body.source_url ?? null,
            req.body.supplier_name.trim(),
            req.body.sort_order,
          ],
        );
        const estimatedTotal = await recalculateOrderTotal(client, order.id);
        await client.query('COMMIT');
        return reply.code(201).send({ item: serializeItem(rows[0]), estimated_total: estimatedTotal });
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    },
  );

  r.patch(
    '/api/v1/purchase-orders/:orderId/items/:itemId',
    {
      schema: {
        tags: ['Purchase Orders'],
        summary: 'Update a line item on a draft or returned purchase order',
        params: z.object({ orderId: z.string().uuid(), itemId: z.string().uuid() }),
        body: OrderItemInputSchema.partial(),
      },
    },
    async (req) => {
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        const order = await loadOrderWithClub(req.params.orderId, client, true);
        await assertCanEditOrder(order, req.user!, req.log);
        if (order.status !== 'draft' && order.status !== 'returned') {
          throw new AppError(409, 'PURCHASE_ORDER_LOCKED', 'Artikujt mund të editohen vetëm në draft ose të kthyer.');
        }
        const hasSourceUrl = req.body.source_url !== undefined;
        const { rows } = await client.query(
          `UPDATE club.purchase_order_items
           SET item_name = COALESCE($3, item_name),
               technical_spec = COALESCE($4, technical_spec),
               quantity = COALESCE($5, quantity),
               unit = COALESCE($6, unit),
               estimated_unit_price = COALESCE($7, estimated_unit_price),
               source_url = CASE WHEN $8::boolean THEN $9::text ELSE source_url END,
               supplier_name = COALESCE($10, supplier_name),
               sort_order = COALESCE($11, sort_order)
           WHERE id = $1 AND purchase_order_id = $2
           RETURNING *`,
          [
            req.params.itemId,
            order.id,
            req.body.item_name?.trim() ?? null,
            req.body.technical_spec !== undefined ? req.body.technical_spec.trim() : null,
            req.body.quantity ?? null,
            req.body.unit?.trim() ?? null,
            req.body.estimated_unit_price ?? null,
            hasSourceUrl,
            req.body.source_url ?? null,
            req.body.supplier_name !== undefined ? req.body.supplier_name.trim() : null,
            req.body.sort_order ?? null,
          ],
        );
        if (rows.length === 0) {
          throw new AppError(404, 'ORDER_ITEM_NOT_FOUND', 'Artikulli nuk u gjet në këtë Fletë-Porosi.');
        }
        const estimatedTotal = await recalculateOrderTotal(client, order.id);
        await client.query('COMMIT');
        return { item: serializeItem(rows[0]), estimated_total: estimatedTotal };
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    },
  );

  r.delete(
    '/api/v1/purchase-orders/:orderId/items/:itemId',
    {
      schema: {
        tags: ['Purchase Orders'],
        summary: 'Delete a line item from a draft or returned purchase order',
        params: z.object({ orderId: z.string().uuid(), itemId: z.string().uuid() }),
      },
    },
    async (req) => {
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        const order = await loadOrderWithClub(req.params.orderId, client, true);
        await assertCanEditOrder(order, req.user!, req.log);
        if (order.status !== 'draft' && order.status !== 'returned') {
          throw new AppError(409, 'PURCHASE_ORDER_LOCKED', 'Artikujt mund të fshihen vetëm në draft ose të kthyer.');
        }
        const { rowCount } = await client.query(
          `DELETE FROM club.purchase_order_items WHERE id = $1 AND purchase_order_id = $2`,
          [req.params.itemId, order.id],
        );
        if ((rowCount ?? 0) === 0) {
          throw new AppError(404, 'ORDER_ITEM_NOT_FOUND', 'Artikulli nuk u gjet në këtë Fletë-Porosi.');
        }
        const estimatedTotal = await recalculateOrderTotal(client, order.id);
        await client.query('COMMIT');
        return { ok: true, estimated_total: estimatedTotal };
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    },
  );

  // Hapi 1 i zinxhirit: Dorezimi (draft/returned -> submitted -> njofton Mesues_Primar)
  r.post(
    '/api/v1/purchase-orders/:orderId/submit',
    {
      schema: {
        tags: ['Purchase Orders'],
        summary: 'Submit purchase order for technical verification by primary teacher',
        params: z.object({ orderId: z.string().uuid() }),
      },
    },
    async (req) => {
      const client = await db.connect();
      let order: PurchaseOrderRow;
      let updated: Record<string, unknown>;
      try {
        await client.query('BEGIN');
        order = await loadOrderWithClub(req.params.orderId, client, true);
        await assertCanEditOrder(order, req.user!, req.log);
        if (order.status !== 'draft' && order.status !== 'returned') {
          throw new AppError(
            409,
            'INVALID_STATUS_TRANSITION',
            `Vetëm Fletë-Porositë draft ose të kthyera mund të dorëzohen (aktual: ${order.status}).`,
          );
        }
        const cntRes = await client.query<{ count: string }>(
          `SELECT COUNT(*)::text AS count FROM club.purchase_order_items WHERE purchase_order_id = $1`,
          [order.id],
        );
        if (Number(cntRes.rows[0].count) === 0) {
          throw new AppError(
            422,
            'EMPTY_PURCHASE_ORDER',
            'Shtoni të paktën 1 artikull përpara se të dorëzoni Fletë-Porosinë.',
          );
        }
        await recalculateOrderTotal(client, order.id);
        const { rows } = await client.query(
          `UPDATE club.purchase_orders
           SET status = 'submitted',
               submitted_by = $2,
               submitted_at = NOW(),
               updated_by = $2
           WHERE id = $1
           RETURNING *`,
          [order.id, req.user!.id],
        );
        updated = rows[0];
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }

      const teachers = await db.query<{ user_id: string }>(
        `SELECT user_id FROM club.club_members
         WHERE club_id = $1 AND status = 'active' AND member_role = 'primary_teacher'`,
        [order.club_id],
      );
      await dispatchNotification(
        {
          recipientUserIds: teachers.rows.map((t) => t.user_id),
          category: 'purchase_order',
          title: `Fletë-Porosi për verifikim: ${order.order_code}`,
          body: `${req.user!.name} dorëzoi Fletë-Porosinë "${order.title}" (${order.club_name}) për verifikim teknik.`,
          payload: { club_id: order.club_id, purchase_order_id: order.id, order_code: order.order_code },
        },
        req.log,
      );
      await emitAuditLog(
        {
          actorId: req.user!.id,
          action: 'purchase_order.submitted',
          resourceType: 'purchase_order',
          resourceId: order.id,
          metadata: { club_id: order.club_id, order_code: order.order_code },
        },
        req.log,
      );
      return { order: serializeOrder(updated) };
    },
  );

  // Hapi 2 i zinxhirit: Verifikimi teknik nga Mesues_Primar (verify -> teacher_verified / return -> returned)
  r.post(
    '/api/v1/purchase-orders/:orderId/verify',
    {
      schema: {
        tags: ['Purchase Orders'],
        summary: 'Technical verification of a submitted purchase order (Mesues_Primar / Admin)',
        params: z.object({ orderId: z.string().uuid() }),
        body: z.object({
          decision: z.enum(['verify', 'return']),
          note: z.string().max(1000).default(''),
        }),
      },
    },
    async (req) => {
      const note = req.body.note.trim();
      if (req.body.decision === 'return' && !note) {
        throw new AppError(400, 'REVIEW_NOTE_REQUIRED', 'Shënimi është i detyrueshëm kur Fletë-Porosia kthehet për rishikim.');
      }

      const client = await db.connect();
      let order: PurchaseOrderRow;
      let updated: Record<string, unknown>;
      try {
        await client.query('BEGIN');
        order = await loadOrderWithClub(req.params.orderId, client, true);
        await assertRbac(
          {
            user_id: req.user!.id,
            school_role: req.user!.schoolRole,
            action: 'purchase_order.verify',
            resource_type: 'purchase_order',
            resource_id: order.id,
            club_id: order.club_id,
            club_status: order.club_status,
          },
          req.log,
        );
        if (order.status !== 'submitted') {
          throw new AppError(
            409,
            'INVALID_STATUS_TRANSITION',
            `Vetëm Fletë-Porositë me status 'submitted' mund të verifikohen (aktual: ${order.status}).`,
          );
        }
        // Separation of Duties: krijuesi/dorezuesi i PO-se nuk mund ta verifikoje vete (pervec Admin)
        if (
          req.user!.schoolRole !== 'Admin' &&
          (order.created_by === req.user!.id || order.submitted_by === req.user!.id)
        ) {
          throw new AppError(
            403,
            'SELF_APPROVAL_FORBIDDEN',
            'Nuk mund të verifikoni teknikisht një Fletë-Porosi që e keni krijuar ose dorëzuar vetë.',
          );
        }
        const nextStatus = req.body.decision === 'verify' ? 'teacher_verified' : 'returned';
        const { rows } = await client.query(
          `UPDATE club.purchase_orders
           SET status = $2,
               teacher_verified_by = $3,
               teacher_verified_at = NOW(),
               teacher_verify_note = $4,
               updated_by = $3
           WHERE id = $1
           RETURNING *`,
          [order.id, nextStatus, req.user!.id, note],
        );
        updated = rows[0];
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }

      if (req.body.decision === 'verify') {
        const deptHeads = await fetchDepartmentHeadOrAdminFallbackIds(order.club_department_id, req.log);
        await dispatchNotification(
          {
            recipientUserIds: deptHeads,
            category: 'purchase_order',
            title: `Fletë-Porosi për miratim buxheti: ${order.order_code}`,
            body: `${req.user!.name} verifikoi teknikisht "${order.title}" (${order.club_name}). Pret miratimin tuaj.`,
            payload: { club_id: order.club_id, purchase_order_id: order.id, order_code: order.order_code },
          },
          req.log,
        );
      } else {
        await dispatchNotification(
          {
            recipientUserIds: [order.created_by],
            category: 'purchase_order',
            title: `Fletë-Porosia u kthye për rishikim: ${order.order_code}`,
            body: `${req.user!.name} ktheu "${order.title}" me shënim: ${note}`,
            payload: { club_id: order.club_id, purchase_order_id: order.id, order_code: order.order_code },
          },
          req.log,
        );
      }
      await emitAuditLog(
        {
          actorId: req.user!.id,
          action: req.body.decision === 'verify' ? 'purchase_order.verified' : 'purchase_order.returned_by_teacher',
          resourceType: 'purchase_order',
          resourceId: order.id,
          metadata: { club_id: order.club_id, note },
        },
        req.log,
      );
      return { order: serializeOrder(updated) };
    },
  );

  // Hapi 3 i zinxhirit: Miratimi departamental (Shef_Departamenti / Admin)
  r.post(
    '/api/v1/purchase-orders/:orderId/dept-review',
    {
      schema: {
        tags: ['Purchase Orders'],
        summary: 'Department head budget review (approve, return, or reject)',
        params: z.object({ orderId: z.string().uuid() }),
        body: z.object({
          decision: z.enum(['approve', 'return', 'reject']),
          note: z.string().max(1000).default(''),
        }),
      },
    },
    async (req) => {
      const note = req.body.note.trim();
      if ((req.body.decision === 'return' || req.body.decision === 'reject') && !note) {
        throw new AppError(400, 'REVIEW_NOTE_REQUIRED', 'Shënimi është i detyrueshëm për kthim ose refuzim.');
      }

      const client = await db.connect();
      let order: PurchaseOrderRow;
      let updated: Record<string, unknown>;
      try {
        await client.query('BEGIN');
        order = await loadOrderWithClub(req.params.orderId, client, true);
        await assertRbac(
          {
            user_id: req.user!.id,
            school_role: req.user!.schoolRole,
            action: 'purchase_order.dept_approve',
            resource_type: 'purchase_order',
            resource_id: order.id,
            club_id: order.club_id,
            club_status: order.club_status,
            is_department_head: await isDepartmentHeadForUser(order.club_department_id, req.user!, client),
          },
          req.log,
        );
        if (order.status !== 'teacher_verified') {
          throw new AppError(
            409,
            'INVALID_STATUS_TRANSITION',
            `Vetëm Fletë-Porositë e verifikuara nga mësuesi mund të shqyrtohen nga Shefi i Departamentit (aktual: ${order.status}).`,
          );
        }
        // Separation of Duties: krijuesi, dorezuesi ose verifikuesi teknik nuk mund ta miratoje departamentalisht (pervec Admin)
        if (
          req.user!.schoolRole !== 'Admin' &&
          (order.created_by === req.user!.id ||
            order.submitted_by === req.user!.id ||
            order.teacher_verified_by === req.user!.id)
        ) {
          throw new AppError(
            403,
            'SELF_APPROVAL_FORBIDDEN',
            'Nuk mund të miratoni buxhetin e një Fletë-Porosie që e keni krijuar, dorëzuar ose verifikuar vetë.',
          );
        }
        const nextStatus =
          req.body.decision === 'approve'
            ? 'approved'
            : req.body.decision === 'return'
              ? 'returned'
              : 'rejected';

        const { rows } = await client.query(
          `UPDATE club.purchase_orders
           SET status = $2,
               dept_reviewed_by = $3,
               dept_reviewed_at = NOW(),
               dept_review_note = $4,
               updated_by = $3
           WHERE id = $1
           RETURNING *`,
          [order.id, nextStatus, req.user!.id, note],
        );
        updated = rows[0];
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
        [order.club_id],
      );
      const recipients = Array.from(new Set([order.created_by, ...teachersRes.rows.map((t) => t.user_id)]));
      const decisionLabel =
        req.body.decision === 'approve'
          ? 'u aprovua'
          : req.body.decision === 'return'
            ? 'u kthye për rishikim'
            : 'u refuzua';

      await dispatchNotification(
        {
          recipientUserIds: recipients,
          category: 'purchase_order',
          title: `Fletë-Porosia ${decisionLabel}: ${order.order_code}`,
          body: `Fletë-Porosia "${order.title}" ${decisionLabel} nga ${req.user!.name}.${note ? ` Shënim: ${note}` : ''}`,
          payload: { club_id: order.club_id, purchase_order_id: order.id, order_code: order.order_code },
        },
        req.log,
      );
      await emitAuditLog(
        {
          actorId: req.user!.id,
          action: `purchase_order.dept_${req.body.decision}`,
          resourceType: 'purchase_order',
          resourceId: order.id,
          metadata: { club_id: order.club_id, note },
        },
        req.log,
      );
      return { order: serializeOrder(updated) };
    },
  );

  // Hapi 4 i zinxhirit: Furnizimi (approved -> ordered [Shef/Admin], ordered -> delivered [Shef/Admin/Mesues_Primar])
  r.post(
    '/api/v1/purchase-orders/:orderId/procurement',
    {
      schema: {
        tags: ['Purchase Orders'],
        summary: 'Advance procurement status (ordered by dept/Admin, delivered by dept/Admin/primary teacher)',
        params: z.object({ orderId: z.string().uuid() }),
        body: z.object({
          status: z.enum(['ordered', 'delivered']),
          procurement_reference: z.string().max(128).optional(),
          procurement_note: z.string().max(1000).optional(),
        }),
      },
    },
    async (req) => {
      const client = await db.connect();
      let order: PurchaseOrderRow;
      let updated: Record<string, unknown>;
      try {
        await client.query('BEGIN');
        order = await loadOrderWithClub(req.params.orderId, client, true);

        const requiredAction =
          req.body.status === 'ordered' ? 'purchase_order.order' : 'purchase_order.confirm_delivery';
        await assertRbac(
          {
            user_id: req.user!.id,
            school_role: req.user!.schoolRole,
            action: requiredAction,
            resource_type: 'purchase_order',
            resource_id: order.id,
            club_id: order.club_id,
            club_status: order.club_status,
            is_department_head: await isDepartmentHeadForUser(order.club_department_id, req.user!, client),
          },
          req.log,
        );

        if (req.body.status === 'ordered' && order.status !== 'approved') {
          throw new AppError(
            409,
            'INVALID_STATUS_TRANSITION',
            'Vetëm Fletë-Porositë e aprovuara mund të shënohen si të porositura (ordered).',
          );
        }
        if (req.body.status === 'delivered' && order.status !== 'ordered') {
          throw new AppError(
            409,
            'INVALID_STATUS_TRANSITION',
            'Vetëm Fletë-Porositë e porositura (ordered) mund të konfirmohen si të dorëzuara (delivered).',
          );
        }

        const { rows } = await client.query(
          req.body.status === 'ordered'
            ? `UPDATE club.purchase_orders
               SET status = 'ordered',
                   ordered_by = $2,
                   ordered_at = NOW(),
                   procurement_reference = COALESCE(NULLIF($3, ''), procurement_reference),
                   procurement_note = COALESCE(NULLIF($4, ''), procurement_note),
                   updated_by = $2
               WHERE id = $1
               RETURNING *`
            : `UPDATE club.purchase_orders
               SET status = 'delivered',
                   delivered_by = $2,
                   delivered_at = NOW(),
                   procurement_reference = COALESCE(NULLIF($3, ''), procurement_reference),
                   procurement_note = COALESCE(NULLIF($4, ''), procurement_note),
                   updated_by = $2
               WHERE id = $1
               RETURNING *`,
          [
            order.id,
            req.user!.id,
            (req.body.procurement_reference ?? '').trim(),
            (req.body.procurement_note ?? '').trim(),
          ],
        );
        updated = rows[0];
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
        [order.club_id],
      );
      const recipients = Array.from(new Set([order.created_by, ...teachersRes.rows.map((t) => t.user_id)]));
      await dispatchNotification(
        {
          recipientUserIds: recipients,
          category: 'purchase_order',
          title:
            req.body.status === 'ordered'
              ? `Porosia u dërgua për blerje: ${order.order_code}`
              : `Porosia mbërriti në laborator: ${order.order_code}`,
          body:
            req.body.status === 'ordered'
              ? `Fletë-Porosia "${order.title}" u shënua si e porositur (ordered).`
              : `Fletë-Porosia "${order.title}" u konfirmua si e dorëzuar (delivered) nga ${req.user!.name}.`,
          payload: { club_id: order.club_id, purchase_order_id: order.id, status: req.body.status },
        },
        req.log,
      );
      await emitAuditLog(
        {
          actorId: req.user!.id,
          action: `purchase_order.${req.body.status}`,
          resourceType: 'purchase_order',
          resourceId: order.id,
          metadata: { club_id: order.club_id, procurement_reference: req.body.procurement_reference ?? null },
        },
        req.log,
      );
      return { order: serializeOrder(updated) };
    },
  );

  // Anulimi nga krijuesi / Mesues_Primar / Admin (kur eshte draft/submitted/returned)
  r.post(
    '/api/v1/purchase-orders/:orderId/cancel',
    {
      schema: {
        tags: ['Purchase Orders'],
        summary: 'Cancel a draft, submitted, or returned purchase order',
        params: z.object({ orderId: z.string().uuid() }),
      },
    },
    async (req) => {
      const order = await loadOrderWithClub(req.params.orderId);
      await assertCanEditOrder(order, req.user!, req.log);
      if (!['draft', 'submitted', 'returned'].includes(order.status)) {
        throw new AppError(
          409,
          'INVALID_STATUS_TRANSITION',
          'Vetëm Fletë-Porositë draft, të dorëzuara ose të kthyera mund të anulohen.',
        );
      }
      const { rows } = await db.query(
        `UPDATE club.purchase_orders SET status = 'cancelled', updated_by = $2 WHERE id = $1 RETURNING *`,
        [order.id, req.user!.id],
      );
      await emitAuditLog(
        {
          actorId: req.user!.id,
          action: 'purchase_order.cancelled',
          resourceType: 'purchase_order',
          resourceId: order.id,
          metadata: { club_id: order.club_id, order_code: order.order_code },
        },
        req.log,
      );
      return { order: serializeOrder(rows[0]) };
    },
  );
}
