import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { canViewUnpublishedClub } from '../lib/club-access.js';
import { db } from '../lib/clients.js';
import {
  computePeakConcurrentQuantity,
  fetchOverlappingActiveReservations,
} from '../lib/equipment-availability.js';
import { AppError } from '../lib/errors.js';
import { assertRbac, checkRbac, dispatchNotification, emitAuditLog } from '../lib/internal-clients.js';
import { authenticateRequest } from '../plugins/jwt-auth.js';
import { EquipmentCategorySchema, EquipmentConditionSchema } from '../schemas/common.js';

type ClubLineageRow = {
  id: string;
  club_lineage_id: string;
  status: 'draft' | 'pending_approval' | 'active' | 'rejected' | 'archived';
  created_by: string;
};

async function loadClubForEquipment(clubId: string): Promise<ClubLineageRow> {
  const { rows } = await db.query<ClubLineageRow>(
    `SELECT id, club_lineage_id, status, created_by
     FROM club.clubs
     WHERE id = $1`,
    [clubId],
  );
  if (rows.length === 0) {
    throw new AppError(404, 'CLUB_NOT_FOUND', 'Club not found.');
  }
  return rows[0];
}

function serializeEquipment(row: Record<string, unknown>) {
  return {
    ...row,
    created_at: row.created_at ? new Date(row.created_at as string).toISOString() : undefined,
    updated_at: row.updated_at ? new Date(row.updated_at as string).toISOString() : undefined,
  };
}

export async function equipmentRoutes(app: FastifyInstance): Promise<void> {
  const r = app.withTypeProvider<ZodTypeProvider>();
  r.addHook('preHandler', authenticateRequest);

  // Liston pajisjet teknike te klubit sipas club_lineage_id (inventar i gjalle mes viteve)
  r.get(
    '/api/v1/clubs/:clubId/equipment',
    {
      schema: {
        tags: ['Club Equipment'],
        summary: 'List club technical equipment inventory (linked via club_lineage_id)',
        params: z.object({ clubId: z.string().uuid() }),
        querystring: z.object({
          include_archived: z
            .union([z.boolean(), z.enum(['true', 'false'])])
            .optional()
            .transform((v) => v === true || v === 'true'),
        }),
      },
    },
    async (req) => {
      const club = await loadClubForEquipment(req.params.clubId);
      if (!(await canViewUnpublishedClub(club, req.user!))) {
        throw new AppError(403, 'FORBIDDEN', 'Equipment for this unpublished club is not accessible.');
      }

      // Vetem anetaret e klubit ose rolet mbikqyrese mund te shohin inventarin e pajisjeve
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

      // Verifiko permes routeC (pa role te koduara): pajisjet e arkivuara i shohin
      // menaxheret e pajisjeve (equipment.manage) ose rolet mbikqyrese me report.read
      let showArchived = false;
      if (req.query.include_archived) {
        const [manageCheck, oversightCheck] = await Promise.all([
          checkRbac(
            {
              user_id: req.user!.id,
              school_role: req.user!.schoolRole,
              action: 'equipment.manage',
              resource_type: 'equipment',
              club_id: club.id,
              club_status: 'active', // Lejo leximin e arkivuarve edhe per klubet e arkivuara
            },
            req.log,
          ),
          checkRbac(
            {
              user_id: req.user!.id,
              school_role: req.user!.schoolRole,
              action: 'report.read',
              resource_type: 'equipment',
              club_id: club.id,
              club_status: 'active',
            },
            req.log,
          ),
        ]);
        showArchived = manageCheck.allowed || oversightCheck.allowed;
      }

      const { rows } = await db.query(
        `SELECT id, club_lineage_id, name, asset_tag, category, quantity, unit,
                condition_status, location, notes, status, created_by, updated_by,
                created_at, updated_at
         FROM club.club_equipment
         WHERE club_lineage_id = $1
           ${showArchived ? '' : `AND status = 'active'`}
         ORDER BY status ASC, category ASC, name ASC`,
        [club.club_lineage_id],
      );

      return {
        club_lineage_id: club.club_lineage_id,
        items: rows.map((row) => serializeEquipment(row)),
      };
    },
  );

  // Shtimi i nje pajisjeje te re ne inventarin teknik te klubit (Mesues_Primar / Admin)
  r.post(
    '/api/v1/clubs/:clubId/equipment',
    {
      schema: {
        tags: ['Club Equipment'],
        summary: 'Add a technical equipment item to the club inventory',
        params: z.object({ clubId: z.string().uuid() }),
        body: z.object({
          name: z.string().min(2).max(200),
          asset_tag: z.string().max(64).nullable().optional(),
          category: EquipmentCategorySchema.default('other'),
          quantity: z.number().int().min(1).default(1),
          unit: z.string().min(1).max(32).default('copë'),
          condition_status: EquipmentConditionSchema.default('functional'),
          location: z.string().max(160).default(''),
          notes: z.string().max(2000).default(''),
        }),
      },
    },
    async (req, reply) => {
      const club = await loadClubForEquipment(req.params.clubId);
      await assertRbac(
        {
          user_id: req.user!.id,
          school_role: req.user!.schoolRole,
          action: 'equipment.manage',
          resource_type: 'equipment',
          club_id: club.id,
          club_status: club.status,
        },
        req.log,
      );

      const normalizedTag = req.body.asset_tag?.trim() ? req.body.asset_tag.trim() : null;
      const { rows } = await db.query(
        `INSERT INTO club.club_equipment
           (club_lineage_id, name, asset_tag, category, quantity, unit,
            condition_status, location, notes, status, created_by, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'active', $10, $10)
         RETURNING *`,
        [
          club.club_lineage_id,
          req.body.name.trim(),
          normalizedTag,
          req.body.category,
          req.body.quantity,
          req.body.unit.trim(),
          req.body.condition_status,
          req.body.location.trim(),
          req.body.notes.trim(),
          req.user!.id,
        ],
      );

      await emitAuditLog(
        {
          actorId: req.user!.id,
          action: 'equipment.created',
          resourceType: 'equipment',
          resourceId: String(rows[0].id),
          metadata: { club_id: club.id, club_lineage_id: club.club_lineage_id, name: req.body.name.trim() },
        },
        req.log,
      );

      return reply.code(201).send({ item: serializeEquipment(rows[0]) });
    },
  );

  // Perditesimi i pajisjes: Mesues_Primar/Admin (te gjitha fushat), Mesues_Mentor (vetem condition_status & notes)
  r.patch(
    '/api/v1/clubs/:clubId/equipment/:equipmentId',
    {
      schema: {
        tags: ['Club Equipment'],
        summary: 'Update equipment item (full edit for primary teacher/Admin, status/notes for mentor)',
        params: z.object({ clubId: z.string().uuid(), equipmentId: z.string().uuid() }),
        body: z.object({
          name: z.string().min(2).max(200).optional(),
          asset_tag: z.string().max(64).nullable().optional(),
          category: EquipmentCategorySchema.optional(),
          quantity: z.number().int().min(1).optional(),
          unit: z.string().min(1).max(32).optional(),
          condition_status: EquipmentConditionSchema.optional(),
          location: z.string().max(160).optional(),
          notes: z.string().max(2000).optional(),
        }),
      },
    },
    async (req) => {
      const club = await loadClubForEquipment(req.params.clubId);
      const manageDecision = await checkRbac(
        {
          user_id: req.user!.id,
          school_role: req.user!.schoolRole,
          action: 'equipment.manage',
          resource_type: 'equipment',
          resource_id: req.params.equipmentId,
          club_id: club.id,
          club_status: club.status,
        },
        req.log,
      );

      if (!manageDecision.allowed) {
        if (manageDecision.reason === 'CLUB_ARCHIVED') {
          throw new AppError(409, 'CLUB_ARCHIVED', 'This club is archived and read-only.');
        }
        // Mesues_Mentor lejohet te ndryshoje vetem gjendjen (condition_status) dhe shenimet (notes)
        await assertRbac(
          {
            user_id: req.user!.id,
            school_role: req.user!.schoolRole,
            action: 'equipment.update_status',
            resource_type: 'equipment',
            resource_id: req.params.equipmentId,
            club_id: club.id,
            club_status: club.status,
          },
          req.log,
        );

        const triesRestrictedField =
          req.body.name !== undefined ||
          req.body.asset_tag !== undefined ||
          req.body.category !== undefined ||
          req.body.quantity !== undefined ||
          req.body.unit !== undefined ||
          req.body.location !== undefined;

        if (triesRestrictedField) {
          throw new AppError(
            403,
            'MENTOR_EQUIPMENT_LIMITED',
            'Mësuesi mentor mund të përditësojë vetëm gjendjen (condition_status) dhe shënimet e pajisjes.',
          );
        }
      }

      const hasAssetTag = req.body.asset_tag !== undefined;
      const normalizedTag = req.body.asset_tag?.trim() ? req.body.asset_tag.trim() : null;

      const client = await db.connect();
      let updatedRow: Record<string, unknown>;
      let affectedUserIds: string[] = [];
      let shouldNotifyConditionChange = false;
      try {
        await client.query('BEGIN');
        const eqRes = await client.query<{
          id: string;
          name: string;
          quantity: number;
          condition_status: string;
        }>(
          `SELECT id, name, quantity, condition_status
           FROM club.club_equipment
           WHERE id = $1 AND club_lineage_id = $2 AND status = 'active'
           FOR UPDATE`,
          [req.params.equipmentId, club.club_lineage_id],
        );
        if (eqRes.rows.length === 0) {
          throw new AppError(404, 'EQUIPMENT_NOT_FOUND', 'Active equipment item not found for this club.');
        }
        const currentEq = eqRes.rows[0];

        // Blloko uljen e sasise nen ngarkesen maksimale te rezervimeve aktive te ardhshme
        if (req.body.quantity !== undefined && req.body.quantity < currentEq.quantity) {
          const nowMs = Date.now();
          const nowIso = new Date(nowMs).toISOString();
          const activeIntervals = await fetchOverlappingActiveReservations(client, {
            equipmentId: currentEq.id,
            fromIso: nowIso,
          });
          if (activeIntervals.length > 0) {
            const maxEndMs = Math.max(
              ...activeIntervals.map((it) => new Date(it.ends_at).getTime()),
            );
            const peakReserved = computePeakConcurrentQuantity(activeIntervals, nowMs, maxEndMs);
            if (req.body.quantity < peakReserved) {
              throw new AppError(
                409,
                'EQUIPMENT_HAS_ACTIVE_RESERVATIONS',
                `Nuk mund të ulni sasinë në ${req.body.quantity} sepse ka rezervime aktive të ardhshme që arrijnë deri në ${peakReserved} njësi njëkohësisht.`,
              );
            }
          }
        }

        const { rows } = await client.query(
          `UPDATE club.club_equipment
           SET name = COALESCE($2, name),
               asset_tag = CASE WHEN $3::boolean THEN $4::varchar ELSE asset_tag END,
               category = COALESCE($5, category),
               quantity = COALESCE($6, quantity),
               unit = COALESCE($7, unit),
               condition_status = COALESCE($8, condition_status),
               location = COALESCE($9, location),
               notes = COALESCE($10, notes),
               updated_by = $11
           WHERE id = $1
           RETURNING *`,
          [
            req.params.equipmentId,
            req.body.name?.trim() ?? null,
            hasAssetTag,
            normalizedTag,
            req.body.category ?? null,
            req.body.quantity ?? null,
            req.body.unit?.trim() ?? null,
            req.body.condition_status ?? null,
            req.body.location !== undefined ? req.body.location.trim() : null,
            req.body.notes !== undefined ? req.body.notes.trim() : null,
            req.user!.id,
          ],
        );
        updatedRow = rows[0];

        // Nese gjendja ndryshohet nga 'functional' ne nje status jofunksional, njofto ekipet me rezervime te ardhshme
        if (
          req.body.condition_status &&
          req.body.condition_status !== 'functional' &&
          currentEq.condition_status === 'functional'
        ) {
          shouldNotifyConditionChange = true;
          const futureRes = await client.query<{ requested_by: string }>(
            `SELECT DISTINCT requested_by
             FROM club.equipment_reservations
             WHERE equipment_id = $1
               AND status IN ('pending', 'confirmed')
               AND ends_at > NOW()`,
            [currentEq.id],
          );
          affectedUserIds = futureRes.rows.map((r) => r.requested_by);
        }

        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }

      if (shouldNotifyConditionChange && affectedUserIds.length > 0) {
        await dispatchNotification(
          {
            recipientUserIds: affectedUserIds,
            category: 'equipment_reservation',
            title: `Ndryshim gjendjeje pajisjeje: ${String(updatedRow.name)}`,
            body: `Pajisja "${String(updatedRow.name)}" kaloi në gjendjen "${req.body.condition_status}". Kontrolloni rezervimet tuaja të ardhshme.`,
            payload: { club_id: club.id, equipment_id: req.params.equipmentId, condition_status: req.body.condition_status },
          },
          req.log,
        );
      }

      await emitAuditLog(
        {
          actorId: req.user!.id,
          action: manageDecision.allowed ? 'equipment.updated' : 'equipment.status_updated',
          resourceType: 'equipment',
          resourceId: req.params.equipmentId,
          metadata: { club_id: club.id, fields: Object.keys(req.body) },
        },
        req.log,
      );

      return { item: serializeEquipment(updatedRow) };
    },
  );

  // Soft-delete (arkivim) i pajisjes per te ruajtur historikun e raporteve dhe projekteve te ardhshme
  r.delete(
    '/api/v1/clubs/:clubId/equipment/:equipmentId',
    {
      schema: {
        tags: ['Club Equipment'],
        summary: 'Archive (soft-delete) a club equipment item',
        params: z.object({ clubId: z.string().uuid(), equipmentId: z.string().uuid() }),
      },
    },
    async (req) => {
      const club = await loadClubForEquipment(req.params.clubId);
      await assertRbac(
        {
          user_id: req.user!.id,
          school_role: req.user!.schoolRole,
          action: 'equipment.manage',
          resource_type: 'equipment',
          resource_id: req.params.equipmentId,
          club_id: club.id,
          club_status: club.status,
        },
        req.log,
      );

      const client = await db.connect();
      try {
        await client.query('BEGIN');
        const eqRes = await client.query<{ id: string }>(
          `SELECT id FROM club.club_equipment
           WHERE id = $1 AND club_lineage_id = $2 AND status = 'active'
           FOR UPDATE`,
          [req.params.equipmentId, club.club_lineage_id],
        );
        if (eqRes.rows.length === 0) {
          throw new AppError(404, 'EQUIPMENT_NOT_FOUND', 'Active equipment item not found for this club.');
        }

        // Blloko arkivimin nese pajisja eshte ende checked_out (edhe kur eshte me vonese)
        // ose ka rezervime aktive te ardhshme (pending/confirmed)
        const activeRes = await client.query<{ count: string }>(
          `SELECT COUNT(*)::text AS count
           FROM club.equipment_reservations
           WHERE equipment_id = $1
             AND (
               status = 'checked_out'
               OR (status IN ('pending', 'confirmed') AND ends_at > NOW())
             )`,
          [req.params.equipmentId],
        );
        if (Number(activeRes.rows[0].count) > 0) {
          throw new AppError(
            409,
            'EQUIPMENT_HAS_ACTIVE_RESERVATIONS',
            'Pajisja nuk mund të arkivohet sepse ka rezervime aktive të ardhshme ose është marrë në përdorim.',
          );
        }

        await client.query(
          `UPDATE club.club_equipment
           SET status = 'archived',
               updated_by = $2
           WHERE id = $1`,
          [req.params.equipmentId, req.user!.id],
        );
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }

      await emitAuditLog(
        {
          actorId: req.user!.id,
          action: 'equipment.archived',
          resourceType: 'equipment',
          resourceId: req.params.equipmentId,
          metadata: { club_id: club.id, club_lineage_id: club.club_lineage_id },
        },
        req.log,
      );

      return { ok: true };
    },
  );
}
