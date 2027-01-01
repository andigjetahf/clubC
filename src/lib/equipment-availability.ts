import type pg from 'pg';

export type ReservationInterval = {
  id: string;
  starts_at: string | Date;
  ends_at: string | Date;
  quantity_reserved: number;
};

/**
 * Algoritmi sweep-line per anti-double-booking:
 * Llogarit ngarkesen maksimale te njekohshme (SUM(quantity_reserved)) brenda
 * intervalit [windowStart, windowEnd) duke perfshire rezervimet aktive te cdo
 * klubi qe ndan te njejten pajisje (club_equipment / club_lineage_id).
 *
 * Parimi i gjysem-intervalit [starts_at, ends_at):
 *  - Kur nje rezervim mbaron ne 10:00 dhe tjetri nis ne 10:00, nuk quhen mbivendosje.
 *  - Prandaj ne te njejten pike kohore eventet e mbylljes (-qty) procedohen para
 *    atyre te hapjes (+qty).
 */
export function computePeakConcurrentQuantity(
  intervals: ReservationInterval[],
  windowStartMs: number,
  windowEndMs: number,
): number {
  const events: Array<{ time: number; delta: number }> = [];

  for (const item of intervals) {
    const rawStart = new Date(item.starts_at).getTime();
    const rawEnd = new Date(item.ends_at).getTime();
    const clampedStart = Math.max(rawStart, windowStartMs);
    const clampedEnd = Math.min(rawEnd, windowEndMs);

    if (clampedEnd <= clampedStart) {
      continue;
    }
    events.push({ time: clampedStart, delta: item.quantity_reserved });
    events.push({ time: clampedEnd, delta: -item.quantity_reserved });
  }

  events.sort((a, b) => {
    if (a.time !== b.time) return a.time - b.time;
    return a.delta - b.delta; // -qty (mbyllje) perpara +qty (hapje)
  });

  let current = 0;
  let peak = 0;
  for (const ev of events) {
    current += ev.delta;
    if (current > peak) peak = current;
  }
  return peak;
}

/**
 * Lexon te gjitha rezervimet aktive ('pending', 'confirmed', 'checked_out')
 * qe prekin pajisjen `equipmentId` ne intervalin [fromIso, toIso) ose pas `fromIso`.
 */
export async function fetchOverlappingActiveReservations(
  client: pg.Pool | pg.PoolClient,
  input: {
    equipmentId: string;
    fromIso: string;
    toIso?: string | null;
    excludeReservationId?: string | null;
  },
): Promise<ReservationInterval[]> {
  const params: unknown[] = [input.equipmentId, input.fromIso];
  const conditions: string[] = [
    `equipment_id = $1`,
    `status IN ('pending', 'confirmed', 'checked_out')`,
    `ends_at > $2::timestamptz`,
  ];

  if (input.toIso) {
    params.push(input.toIso);
    conditions.push(`starts_at < $${params.length}::timestamptz`);
  }
  if (input.excludeReservationId) {
    params.push(input.excludeReservationId);
    conditions.push(`id <> $${params.length}::uuid`);
  }

  const { rows } = await client.query<ReservationInterval>(
    `SELECT id, starts_at, ends_at, quantity_reserved
     FROM club.equipment_reservations
     WHERE ${conditions.join(' AND ')}
     ORDER BY starts_at ASC`,
    params,
  );
  return rows;
}
