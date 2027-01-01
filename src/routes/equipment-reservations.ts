import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import type pg from 'pg';
import { z } from 'zod';
import { CLUB_TEACHER_ELIGIBLE_ROLES, canViewUnpublishedClub } from '../lib/club-access.js';
import { db } from '../lib/clients.js';
import {
  computePeakConcurrentQuantity,
  fetchOverlappingActiveReservations,
} from '../lib/equipment-availability.js';
import { AppError } from '../lib/errors.js';
import {
  assertRbac,
  checkRbac,
  dispatchNotification,
  emitAuditLog,
  fetchUsersBatch,
} from '../lib/internal-clients.js';
import { authenticateRequest } from '../plugins/jwt-auth.js';
import { ReservationReturnConditionSchema, ReservationStatusSchema } from '../schemas/common.js';

// Afati maksimal per nje rezervim te vetem: 14 dite
const MAX_RESERVATION_MS = 14 * 24 * 60 * 60 * 1000;
// Tolera 2 minuta per ndryshime te vogla ore mes klientit dhe serverit
const PAST_START_TOLERANCE_MS = 2 * 60 * 1000;

type ReservationRow = {
  id: string;
  equipment_id: string;
  club_id: string;
  project_id: string | null;
  requested_by: string;
  quantity_reserved: number;
  starts_at: string;
  ends_at: string;
  purpose: string;
  status: 'pending' | 'confirmed' | 'rejected' | 'cancelled' | 'checked_out' | 'returned';
  reviewed_by: string | null;
  reviewed_at: string | null;
  review_note: string;
  checked_out_by: string | null;
  checked_out_at: string | null;
  returned_by: string | null;
  returned_at: string | null;
  return_condition: 'functional' | 'needs_maintenance' | 'out_of_service' | null;
  return_note: string;
  created_at: string;
  updated_at: string;
  club_status: 'draft' | 'pending_approval' | 'active' | 'rejected' | 'archived';
  club_name: string;
  club_lineage_id: string;
  equipment_name: string;
  equipment_quantity: number;
  equipment_unit: string;
};

function serializeReservation(row: Record<string, unknown>) {
  const out: Record<string, unknown> = { ...row };
  for (const field of [
    'starts_at',
    'ends_at',
    'reviewed_at',
    'checked_out_at',
    'returned_at',
    'created_at',
    'updated_at',
  ]) {
    if (out[field] !== undefined && out[field] !== null) {
      out[field] = new Date(out[field] as string).toISOString();
    }
  }
  return out;
}

function validateReservationWindow(startsAtIso: string, endsAtIso: string, allowPastStart = false) {
  const startMs = new Date(startsAtIso).getTime();
  const endMs = new Date(endsAtIso).getTime();
  if (Number.isNaN(startMs) || Number.isNaN(endMs) || endMs <= startMs) {
    throw new AppError(422, 'INVALID_TIME_WINDOW', 'Data/ora e mbarimit duhet të jetë pas fillimit.');
  }
  if (!allowPastStart && startMs < Date.now() - PAST_START_TOLERANCE_MS) {
    throw new AppError(422, 'START_IN_PAST', 'Rezervimi nuk mund të fillojë në të shkuarën.');
  }
  if (endMs - startMs > MAX_RESERVATION_MS) {
    throw new AppError(
      422,
      'RESERVATION_TOO_LONG',
      'Afati maksimal i një rezervimi pajisjeje është 14 ditë.',
    );
  }
  return { startMs, endMs };
}

async function loadReservationWithMeta(
  reservationId: string,
  client: pg.Pool | pg.PoolClient = db,
  forUpdate = false,
): Promise<ReservationRow> {
  const lock = forUpdate ? 'FOR UPDATE OF er' : '';
  const { rows } = await client.query<ReservationRow>(
    `SELECT er.*,
            c.status AS club_status,
            c.name AS club_name,
            c.club_lineage_id,
            eq.name AS equipment_name,
            eq.quantity AS equipment_quantity,
            eq.unit AS equipment_unit
     FROM club.equipment_reservations er
     JOIN club.clubs c ON c.id = er.club_id
     JOIN club.club_equipment eq ON eq.id = er.equipment_id
     WHERE er.id = $1
     ${lock}`,
    [reservationId],
  );
  if (rows.length === 0) {
    throw new AppError(404, 'RESERVATION_NOT_FOUND', 'Rezervimi i pajisjes nuk u gjet.');
  }
  return rows[0];
}

export async function equipmentReservationRoutes(app: FastifyInstance): Promise<void> {
  const r = app.withTypeProvider<ZodTypeProvider>();
  r.addHook('preHandler', authenticateRequest);

  // Kontrollon disponueshmerine e nje pajisjeje ne nje dritare kohore (sweep-line)
  r.get(
    '/api/v1/clubs/:clubId/equipment/:equipmentId/availability',
    {
      schema: {
        tags: ['Equipment Reservations'],
        summary: 'Check equipment availability and overlapping reservations in a time window',
        params: z.object({ clubId: z.string().uuid(), equipmentId: z.string().uuid() }),
        querystring: z.object({
          from: z.string().datetime(),
          to: z.string().datetime(),
        }),
      },
    },
    async (req) => {
      const { startMs, endMs } = validateReservationWindow(req.query.from, req.query.to, true);
      const clubRes = await db.query<{
        id: string;
        club_lineage_id: string;
        status: 'draft' | 'pending_approval' | 'active' | 'rejected' | 'archived';
        created_by: string;
      }>(`SELECT id, club_lineage_id, status, created_by FROM club.clubs WHERE id = $1`, [req.params.clubId]);
      if (clubRes.rows.length === 0) {
        throw new AppError(404, 'CLUB_NOT_FOUND', 'Club not found.');
      }
      const club = clubRes.rows[0];
      if (!(await canViewUnpublishedClub(club, req.user!))) {
        throw new AppError(403, 'FORBIDDEN', 'Equipment availability is not accessible.');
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

      const eqRes = await db.query<{
        id: string;
        name: string;
        quantity: number;
        unit: string;
        condition_status: string;
        status: string;
      }>(
        `SELECT id, name, quantity, unit, condition_status, status
         FROM club.club_equipment
         WHERE id = $1 AND club_lineage_id = $2`,
        [req.params.equipmentId, club.club_lineage_id],
      );
      if (eqRes.rows.length === 0) {
        throw new AppError(404, 'EQUIPMENT_NOT_FOUND', 'Pajisja nuk u gjet për këtë klub.');
      }
      const eq = eqRes.rows[0];
      const overlapping = await fetchOverlappingActiveReservations(db, {
        equipmentId: eq.id,
        fromIso: req.query.from,
        toIso: req.query.to,
      });
      const peakReserved = computePeakConcurrentQuantity(overlapping, startMs, endMs);

      return {
        equipment: eq,
        from: req.query.from,
        to: req.query.to,
        total_quantity: eq.quantity,
        peak_reserved_quantity: peakReserved,
        available_quantity:
          eq.status === 'active' && eq.condition_status === 'functional'
            ? Math.max(0, eq.quantity - peakReserved)
            : 0,
        slots: overlapping.map((s) => ({
          id: s.id,
          starts_at: new Date(s.starts_at).toISOString(),
          ends_at: new Date(s.ends_at).toISOString(),
          quantity_reserved: s.quantity_reserved,
        })),
      };
    },
  );

  // Liston rezervimet e pajisjeve te nje klubi
  r.get(
    '/api/v1/clubs/:clubId/equipment-reservations',
    {
      schema: {
        tags: ['Equipment Reservations'],
        summary: 'List equipment reservations for a club',
        params: z.object({ clubId: z.string().uuid() }),
        querystring: z.object({
          equipment_id: z.string().uuid().optional(),
          project_id: z.string().uuid().optional(),
          status: ReservationStatusSchema.optional(),
          from: z.string().datetime().optional(),
          to: z.string().datetime().optional(),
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
        throw new AppError(403, 'FORBIDDEN', 'Equipment reservations are not accessible.');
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
      const filters: string[] = [`er.club_id = $1`];
      if (req.query.equipment_id) {
        params.push(req.query.equipment_id);
        filters.push(`er.equipment_id = $${params.length}`);
      }
      if (req.query.project_id) {
        params.push(req.query.project_id);
        filters.push(`er.project_id = $${params.length}`);
      }
      if (req.query.status) {
        params.push(req.query.status);
        filters.push(`er.status = $${params.length}`);
      }
      if (req.query.from) {
        params.push(req.query.from);
        filters.push(`er.ends_at > $${params.length}::timestamptz`);
      }
      if (req.query.to) {
        params.push(req.query.to);
        filters.push(`er.starts_at < $${params.length}::timestamptz`);
      }

      const { rows } = await db.query<Record<string, unknown> & { requested_by: string }>(
        `SELECT er.*,
                eq.name AS equipment_name,
                eq.unit AS equipment_unit,
                eq.category AS equipment_category,
                eq.condition_status AS equipment_condition_status,
                p.title AS project_title,
                p.project_tier AS project_tier
         FROM club.equipment_reservations er
         JOIN club.club_equipment eq ON eq.id = er.equipment_id
         LEFT JOIN club.projects p ON p.id = er.project_id
         WHERE ${filters.join(' AND ')}
         ORDER BY er.starts_at DESC`,
        params,
      );

      const userProfiles = await fetchUsersBatch(
        rows.map((row) => row.requested_by),
        req.log,
      );

      return {
        items: rows.map((row) => ({
          ...serializeReservation(row),
          requester: userProfiles.get(row.requested_by) ?? null,
        })),
      };
    },
  );

  // Krijim rezervimi me kontroll anti-double-booking sweep-line nen FOR UPDATE mbi club_equipment
  r.post(
    '/api/v1/clubs/:clubId/equipment-reservations',
    {
      schema: {
        tags: ['Equipment Reservations'],
        summary: 'Reserve club equipment (pending for students, auto-confirmed for staff)',
        params: z.object({ clubId: z.string().uuid() }),
        body: z.object({
          equipment_id: z.string().uuid(),
          project_id: z.string().uuid().nullable().optional(),
          quantity_reserved: z.number().int().min(1).default(1),
          starts_at: z.string().datetime(),
          ends_at: z.string().datetime(),
          purpose: z.string().min(2).max(1000),
        }),
      },
    },
    async (req, reply) => {
      const { startMs, endMs } = validateReservationWindow(req.body.starts_at, req.body.ends_at);
      const clubRes = await db.query<{
        id: string;
        name: string;
        club_lineage_id: string;
        status: 'draft' | 'pending_approval' | 'active' | 'rejected' | 'archived';
      }>(
        `SELECT id, name, club_lineage_id, status FROM club.clubs WHERE id = $1`,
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
          'Rezervimet e pajisjeve lejohen vetëm në klubet aktive.',
        );
      }

      await assertRbac(
        {
          user_id: req.user!.id,
          school_role: req.user!.schoolRole,
          action: 'equipment.reserve',
          resource_type: 'equipment_reservation',
          club_id: club.id,
          club_status: club.status,
        },
        req.log,
      );

      // Verifiko nese perdoruesi eshte staf i klubit (auto-confirm) apo nxenes (pending + kerkon projekt Hard/Legendary)
      const memberRes = await db.query<{ member_role: string }>(
        `SELECT member_role FROM club.club_members
         WHERE club_id = $1 AND user_id = $2 AND status = 'active' LIMIT 1`,
        [club.id, req.user!.id],
      );
      const isStaff =
        CLUB_TEACHER_ELIGIBLE_ROLES.has(req.user!.schoolRole) ||
        memberRes.rows[0]?.member_role === 'primary_teacher' ||
        memberRes.rows[0]?.member_role === 'mentor';

      if (!isStaff && !req.body.project_id) {
        throw new AppError(
          422,
          'PROJECT_ID_REQUIRED',
          'Nxënësit duhet ta lidhin rezervimin e pajisjes me një projekt Hard ose Legendary.',
        );
      }
      if (req.body.project_id) {
        const projRes = await db.query<{ id: string; project_tier: string }>(
          `SELECT id, project_tier FROM club.projects WHERE id = $1 AND club_id = $2`,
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
            'RESERVATION_TIER_RESTRICTED',
            'Rezervimi i pajisjeve për projekte lejohet vetëm për projektet Hard dhe Legendary.',
          );
        }
        if (!isStaff) {
          const teamRes = await db.query(
            `SELECT 1 FROM club.project_members WHERE project_id = $1 AND user_id = $2 LIMIT 1`,
            [req.body.project_id, req.user!.id],
          );
          if (teamRes.rows.length === 0) {
            throw new AppError(403, 'NOT_TEAM_MEMBER', 'Duhet të jeni pjesë e ekipit të këtij projekti.');
          }
        }
      }

      const client = await db.connect();
      let created: Record<string, unknown>;
      let eqName = '';
      try {
        await client.query('BEGIN');
        // Bllokim pesimist FOR UPDATE mbi pajisjen per mbrojtje 100% nga double-booking konkurrues
        const eqRes = await client.query<{
          id: string;
          name: string;
          quantity: number;
          condition_status: string;
          status: string;
        }>(
          `SELECT id, name, quantity, condition_status, status
           FROM club.club_equipment
           WHERE id = $1 AND club_lineage_id = $2
           FOR UPDATE`,
          [req.body.equipment_id, club.club_lineage_id],
        );
        if (eqRes.rows.length === 0) {
          throw new AppError(404, 'EQUIPMENT_NOT_FOUND', 'Pajisja nuk u gjet në inventarin e klubit.');
        }
        const eq = eqRes.rows[0];
        eqName = eq.name;
        if (eq.status !== 'active' || eq.condition_status !== 'functional') {
          throw new AppError(
            409,
            'EQUIPMENT_NOT_AVAILABLE',
            `Pajisja "${eq.name}" nuk është e disponueshme për rezervim (status: ${eq.status}, gjendje: ${eq.condition_status}).`,
          );
        }
        if (req.body.quantity_reserved > eq.quantity) {
          throw new AppError(
            422,
            'QUANTITY_EXCEEDS_STOCK',
            `Sasia e kërkuar (${req.body.quantity_reserved}) tejkalon stokun total të pajisjes (${eq.quantity}).`,
          );
        }

        // Sweep-line mbi te gjitha rezervimet aktive te kesaj pajisjeje (pavaresisht club_id)
        const overlapping = await fetchOverlappingActiveReservations(client, {
          equipmentId: eq.id,
          fromIso: req.body.starts_at,
          toIso: req.body.ends_at,
        });
        const peakReserved = computePeakConcurrentQuantity(overlapping, startMs, endMs);
        if (peakReserved + req.body.quantity_reserved > eq.quantity) {
          throw new AppError(
            409,
            'RESERVATION_CONFLICT',
            `Konflikt orari: në intervalin e zgjedhur janë të lira vetëm ${Math.max(0, eq.quantity - peakReserved)} njësi nga ${eq.quantity}.`,
          );
        }

        const initialStatus = isStaff ? 'confirmed' : 'pending';
        const { rows } = await client.query(
          `INSERT INTO club.equipment_reservations
             (equipment_id, club_id, project_id, requested_by, quantity_reserved,
              starts_at, ends_at, purpose, status, reviewed_by, reviewed_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
           RETURNING *`,
          [
            eq.id,
            club.id,
            req.body.project_id ?? null,
            req.user!.id,
            req.body.quantity_reserved,
            req.body.starts_at,
            req.body.ends_at,
            req.body.purpose.trim(),
            initialStatus,
            isStaff ? req.user!.id : null,
            isStaff ? new Date().toISOString() : null,
          ],
        );
        created = rows[0];
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }

      if (!isStaff) {
        const teachers = await db.query<{ user_id: string }>(
          `SELECT user_id FROM club.club_members
           WHERE club_id = $1 AND status = 'active' AND member_role IN ('primary_teacher', 'mentor')`,
          [club.id],
        );
        await dispatchNotification(
          {
            recipientUserIds: teachers.rows.map((t) => t.user_id),
            category: 'equipment_reservation',
            title: `Kërkesë rezervimi pajisjeje: ${eqName}`,
            body: `${req.user!.name} kërkoi ${req.body.quantity_reserved}x "${eqName}" (${club.name}) për shqyrtim.`,
            payload: { club_id: club.id, reservation_id: String(created.id), equipment_id: req.body.equipment_id },
          },
          req.log,
        );
      }

      await emitAuditLog(
        {
          actorId: req.user!.id,
          action: 'equipment_reservation.created',
          resourceType: 'equipment_reservation',
          resourceId: String(created.id),
          metadata: { club_id: club.id, equipment_id: req.body.equipment_id, status: created.status },
        },
        req.log,
      );
      return reply.code(201).send({ reservation: serializeReservation(created) });
    },
  );

  // Editim orari/sasie/qellimi (vetem pending ose confirmed)
  r.patch(
    '/api/v1/equipment-reservations/:reservationId',
    {
      schema: {
        tags: ['Equipment Reservations'],
        summary: 'Modify time window, quantity, or purpose of a pending/confirmed reservation',
        params: z.object({ reservationId: z.string().uuid() }),
        body: z.object({
          quantity_reserved: z.number().int().min(1).optional(),
          starts_at: z.string().datetime().optional(),
          ends_at: z.string().datetime().optional(),
          purpose: z.string().min(2).max(1000).optional(),
        }),
      },
    },
    async (req) => {
      const client = await db.connect();
      let updated: Record<string, unknown>;
      try {
        await client.query('BEGIN');
        const current = await loadReservationWithMeta(req.params.reservationId, client, true);
        // Kontrollo fillimisht nese aktori ka leje shqyrtimi (zbaton Archived Guard ne routeC)
        const canReview = await checkRbac(
          {
            user_id: req.user!.id,
            school_role: req.user!.schoolRole,
            action: 'equipment.reservation_review',
            resource_type: 'equipment_reservation',
            resource_id: current.id,
            club_id: current.club_id,
            club_status: current.club_status,
          },
          req.log,
        );
        if (canReview.reason === 'CLUB_ARCHIVED') {
          throw new AppError(409, 'CLUB_ARCHIVED', 'This club is archived and read-only.');
        }
        // Nese nuk eshte reviewer, verifiko lejen equipment.reserve ne routeC dhe pronesine
        if (!canReview.allowed) {
          await assertRbac(
            {
              user_id: req.user!.id,
              school_role: req.user!.schoolRole,
              action: 'equipment.reserve',
              resource_type: 'equipment_reservation',
              resource_id: current.id,
              club_id: current.club_id,
              club_status: current.club_status,
            },
            req.log,
          );
          if (current.requested_by !== req.user!.id) {
            throw new AppError(403, 'FORBIDDEN', 'Nuk mund të modifikoni rezervimin e një përdoruesi tjetër.');
          }
        }
        if (current.status !== 'pending' && current.status !== 'confirmed') {
          throw new AppError(
            409,
            'RESERVATION_LOCKED',
            'Mund të modifikohen vetëm rezervimet pending ose confirmed.',
          );
        }

        const nextStart = req.body.starts_at ?? new Date(current.starts_at).toISOString();
        const nextEnd = req.body.ends_at ?? new Date(current.ends_at).toISOString();
        const nextQty = req.body.quantity_reserved ?? current.quantity_reserved;
        const { startMs, endMs } = validateReservationWindow(nextStart, nextEnd);

        const eqRes = await client.query<{ quantity: number; condition_status: string; status: string }>(
          `SELECT quantity, condition_status, status FROM club.club_equipment WHERE id = $1 FOR UPDATE`,
          [current.equipment_id],
        );
        const eq = eqRes.rows[0];
        if (eq.status !== 'active' || eq.condition_status !== 'functional') {
          throw new AppError(409, 'EQUIPMENT_NOT_AVAILABLE', 'Pajisja nuk është funksionale/aktive.');
        }
        const overlapping = await fetchOverlappingActiveReservations(client, {
          equipmentId: current.equipment_id,
          fromIso: nextStart,
          toIso: nextEnd,
          excludeReservationId: current.id,
        });
        const peakReserved = computePeakConcurrentQuantity(overlapping, startMs, endMs);
        if (peakReserved + nextQty > eq.quantity) {
          throw new AppError(
            409,
            'RESERVATION_CONFLICT',
            `Konflikt orari: në intervalin e ri janë të lira vetëm ${Math.max(0, eq.quantity - peakReserved)} njësi.`,
          );
        }

        const { rows } = await client.query(
          `UPDATE club.equipment_reservations
           SET quantity_reserved = $2,
               starts_at = $3,
               ends_at = $4,
               purpose = COALESCE($5, purpose)
           WHERE id = $1
           RETURNING *`,
          [current.id, nextQty, nextStart, nextEnd, req.body.purpose?.trim() ?? null],
        );
        updated = rows[0];
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
      return { reservation: serializeReservation(updated) };
    },
  );

  // Anulimi i rezervimit (pending ose confirmed)
  r.post(
    '/api/v1/equipment-reservations/:reservationId/cancel',
    {
      schema: {
        tags: ['Equipment Reservations'],
        summary: 'Cancel a pending or confirmed equipment reservation',
        params: z.object({ reservationId: z.string().uuid() }),
      },
    },
    async (req) => {
      const current = await loadReservationWithMeta(req.params.reservationId);
      // Kontrollo lejet ne routeC (zbaton automatikisht Archived Guard)
      if (current.requested_by === req.user!.id) {
        await assertRbac(
          {
            user_id: req.user!.id,
            school_role: req.user!.schoolRole,
            action: 'equipment.reserve',
            resource_type: 'equipment_reservation',
            resource_id: current.id,
            club_id: current.club_id,
            club_status: current.club_status,
          },
          req.log,
        );
      } else {
        await assertRbac(
          {
            user_id: req.user!.id,
            school_role: req.user!.schoolRole,
            action: 'equipment.reservation_review',
            resource_type: 'equipment_reservation',
            resource_id: current.id,
            club_id: current.club_id,
            club_status: current.club_status,
          },
          req.log,
        );
      }
      if (current.status !== 'pending' && current.status !== 'confirmed') {
        throw new AppError(409, 'INVALID_STATUS_TRANSITION', 'Vetëm rezervimet pending ose confirmed mund të anulohen.');
      }
      const { rows } = await db.query(
        `UPDATE club.equipment_reservations SET status = 'cancelled' WHERE id = $1 RETURNING *`,
        [current.id],
      );
      return { reservation: serializeReservation(rows[0]) };
    },
  );

  // Miratimi ose refuzimi nga Mesues_Primar / Mesues_Mentor / Admin
  r.post(
    '/api/v1/equipment-reservations/:reservationId/review',
    {
      schema: {
        tags: ['Equipment Reservations'],
        summary: 'Approve or reject a pending equipment reservation (re-verifies anti-double-booking)',
        params: z.object({ reservationId: z.string().uuid() }),
        body: z.object({
          decision: z.enum(['approve', 'reject']),
          review_note: z.string().max(1000).default(''),
        }),
      },
    },
    async (req) => {
      const note = req.body.review_note.trim();
      if (req.body.decision === 'reject' && !note) {
        throw new AppError(400, 'REVIEW_NOTE_REQUIRED', 'Shënimi është i detyrueshëm kur refuzohet rezervimi.');
      }

      const client = await db.connect();
      let current: ReservationRow;
      let updated: Record<string, unknown>;
      try {
        await client.query('BEGIN');
        current = await loadReservationWithMeta(req.params.reservationId, client, true);
        await assertRbac(
          {
            user_id: req.user!.id,
            school_role: req.user!.schoolRole,
            action: 'equipment.reservation_review',
            resource_type: 'equipment_reservation',
            resource_id: current.id,
            club_id: current.club_id,
            club_status: current.club_status,
          },
          req.log,
        );
        if (current.status !== 'pending') {
          throw new AppError(409, 'INVALID_STATUS_TRANSITION', `Vetëm rezervimet 'pending' mund të shqyrtohen (aktual: ${current.status}).`);
        }

        if (req.body.decision === 'approve') {
          const eqRes = await client.query<{ quantity: number; condition_status: string; status: string }>(
            `SELECT quantity, condition_status, status FROM club.club_equipment WHERE id = $1 FOR UPDATE`,
            [current.equipment_id],
          );
          const eq = eqRes.rows[0];
          if (eq.status !== 'active' || eq.condition_status !== 'functional') {
            throw new AppError(409, 'EQUIPMENT_NOT_AVAILABLE', 'Pajisja nuk është më funksionale ose aktive.');
          }
          const startIso = new Date(current.starts_at).toISOString();
          const endIso = new Date(current.ends_at).toISOString();
          const overlapping = await fetchOverlappingActiveReservations(client, {
            equipmentId: current.equipment_id,
            fromIso: startIso,
            toIso: endIso,
            excludeReservationId: current.id,
          });
          const peakReserved = computePeakConcurrentQuantity(
            overlapping,
            new Date(startIso).getTime(),
            new Date(endIso).getTime(),
          );
          if (peakReserved + current.quantity_reserved > eq.quantity) {
            throw new AppError(
              409,
              'RESERVATION_CONFLICT',
              `Konflikt kapaciteti: në atë orar mbeten vetëm ${Math.max(0, eq.quantity - peakReserved)} njësi të lira.`,
            );
          }
        }

        const nextStatus = req.body.decision === 'approve' ? 'confirmed' : 'rejected';
        const { rows } = await client.query(
          `UPDATE club.equipment_reservations
           SET status = $2,
               reviewed_by = $3,
               reviewed_at = NOW(),
               review_note = $4
           WHERE id = $1
           RETURNING *`,
          [current.id, nextStatus, req.user!.id, note],
        );
        updated = rows[0];
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }

      await dispatchNotification(
        {
          recipientUserIds: [current.requested_by],
          category: 'equipment_reservation',
          title:
            req.body.decision === 'approve'
              ? `Rezervimi u konfirmua: ${current.equipment_name}`
              : `Rezervimi u refuzua: ${current.equipment_name}`,
          body:
            req.body.decision === 'approve'
              ? `Rezervimi juaj për ${current.quantity_reserved}x "${current.equipment_name}" u konfirmua nga ${req.user!.name}.`
              : `Rezervimi juaj për "${current.equipment_name}" u refuzua. Arsyeja: ${note}`,
          payload: { club_id: current.club_id, reservation_id: current.id, decision: req.body.decision },
        },
        req.log,
      );
      await emitAuditLog(
        {
          actorId: req.user!.id,
          action: req.body.decision === 'approve' ? 'equipment_reservation.confirmed' : 'equipment_reservation.rejected',
          resourceType: 'equipment_reservation',
          resourceId: current.id,
          metadata: { club_id: current.club_id, equipment_id: current.equipment_id },
        },
        req.log,
      );
      return { reservation: serializeReservation(updated) };
    },
  );

  // Marrja ne perdorim (confirmed -> checked_out)
  r.post(
    '/api/v1/equipment-reservations/:reservationId/checkout',
    {
      schema: {
        tags: ['Equipment Reservations'],
        summary: 'Mark a confirmed reservation as checked out',
        params: z.object({ reservationId: z.string().uuid() }),
      },
    },
    async (req) => {
      const current = await loadReservationWithMeta(req.params.reservationId);
      await assertRbac(
        {
          user_id: req.user!.id,
          school_role: req.user!.schoolRole,
          action: 'equipment.reservation_review',
          resource_type: 'equipment_reservation',
          resource_id: current.id,
          club_id: current.club_id,
          club_status: current.club_status,
        },
        req.log,
      );
      if (current.status !== 'confirmed') {
        throw new AppError(409, 'INVALID_STATUS_TRANSITION', 'Vetëm rezervimet e konfirmuara mund të dorëzohen (checked_out).');
      }
      const { rows } = await db.query(
        `UPDATE club.equipment_reservations
         SET status = 'checked_out',
             checked_out_by = $2,
             checked_out_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [current.id, req.user!.id],
      );
      await emitAuditLog(
        {
          actorId: req.user!.id,
          action: 'equipment_reservation.checked_out',
          resourceType: 'equipment_reservation',
          resourceId: current.id,
          metadata: { club_id: current.club_id, equipment_id: current.equipment_id },
        },
        req.log,
      );
      return { reservation: serializeReservation(rows[0]) };
    },
  );

  // Kthimi i pajisjes (checked_out -> returned); lejohet edhe ne klub te arkivuar (Archived Guard exception)
  // Nese raportohet 'needs_maintenance' ose 'out_of_service', perditesohet club_equipment dhe njoftohen ekipet e tjera
  r.post(
    '/api/v1/equipment-reservations/:reservationId/return',
    {
      schema: {
        tags: ['Equipment Reservations'],
        summary: 'Mark a checked-out reservation as returned and record equipment condition',
        params: z.object({ reservationId: z.string().uuid() }),
        body: z.object({
          return_condition: ReservationReturnConditionSchema,
          return_note: z.string().max(1000).default(''),
        }),
      },
    },
    async (req) => {
      const client = await db.connect();
      let current: ReservationRow;
      let updated: Record<string, unknown>;
      let primaryTeacherIds: string[] = [];
      let affectedUserIds: string[] = [];
      try {
        await client.query('BEGIN');
        current = await loadReservationWithMeta(req.params.reservationId, client, true);
        // Kontrollo drejtperdrejt lejen zyrtare equipment.reservation_return (pa falsifikuar club_status).
        // RouteC e perjashton kete veprim nga Archived Guard per Admin, Mesues_Primar dhe Mesues_Mentor.
        await assertRbac(
          {
            user_id: req.user!.id,
            school_role: req.user!.schoolRole,
            action: 'equipment.reservation_return',
            resource_type: 'equipment_reservation',
            resource_id: current.id,
            club_id: current.club_id,
            club_status: current.club_status,
          },
          req.log,
        );

        if (current.status !== 'checked_out') {
          throw new AppError(409, 'INVALID_STATUS_TRANSITION', 'Vetëm pajisjet e marra në përdorim (checked_out) mund të kthehen.');
        }

        const { rows } = await client.query(
          `UPDATE club.equipment_reservations
           SET status = 'returned',
               returned_by = $2,
               returned_at = NOW(),
               return_condition = $3,
               return_note = $4
           WHERE id = $1
           RETURNING *`,
          [current.id, req.user!.id, req.body.return_condition, req.body.return_note.trim()],
        );
        updated = rows[0];

        // Perditeso automatikisht gjendjen e pajisjes kur kthehet me problem
        if (req.body.return_condition !== 'functional') {
          await client.query(
            `UPDATE club.club_equipment
             SET condition_status = $2,
                 notes = CASE WHEN $3 <> '' THEN CONCAT(notes, CASE WHEN notes <> '' THEN E'\n' ELSE '' END, '[Kthim]: ', $3) ELSE notes END,
                 updated_by = $4
             WHERE id = $1`,
            [current.equipment_id, req.body.return_condition, req.body.return_note.trim(), req.user!.id],
          );

          const [teachersRes, futureRes] = await Promise.all([
            client.query<{ user_id: string }>(
              `SELECT user_id FROM club.club_members
               WHERE club_id = $1 AND status = 'active' AND member_role = 'primary_teacher'`,
              [current.club_id],
            ),
            client.query<{ requested_by: string }>(
              `SELECT DISTINCT requested_by
               FROM club.equipment_reservations
               WHERE equipment_id = $1
                 AND id <> $2
                 AND status IN ('pending', 'confirmed')
                 AND ends_at > NOW()`,
              [current.equipment_id, current.id],
            ),
          ]);
          primaryTeacherIds = teachersRes.rows.map((t) => t.user_id);
          affectedUserIds = futureRes.rows.map((r) => r.requested_by);
        }

        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }

      if (req.body.return_condition !== 'functional') {
        const recipients = Array.from(new Set([...primaryTeacherIds, ...affectedUserIds]));
        if (recipients.length > 0) {
          await dispatchNotification(
            {
              recipientUserIds: recipients,
              category: 'equipment_reservation',
              title: `Kujdes! Pajisja u kthye "${req.body.return_condition}": ${current.equipment_name}`,
              body: `Pajisja "${current.equipment_name}" (${current.club_name}) u raportua "${req.body.return_condition}" gjatë kthimit.${req.body.return_note.trim() ? ` Shënim: ${req.body.return_note.trim()}` : ''}`,
              payload: {
                club_id: current.club_id,
                equipment_id: current.equipment_id,
                reservation_id: current.id,
                return_condition: req.body.return_condition,
              },
            },
            req.log,
          );
        }
      }

      await emitAuditLog(
        {
          actorId: req.user!.id,
          action: 'equipment_reservation.returned',
          resourceType: 'equipment_reservation',
          resourceId: current.id,
          metadata: {
            club_id: current.club_id,
            equipment_id: current.equipment_id,
            return_condition: req.body.return_condition,
          },
        },
        req.log,
      );
      return { reservation: serializeReservation(updated) };
    },
  );
}
