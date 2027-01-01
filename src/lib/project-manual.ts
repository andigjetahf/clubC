import type pg from 'pg';
import { AppError } from './errors.js';
import type { CertificationFormType, GateCode } from '../schemas/common.js';

export type GateDefinition = {
  code: GateCode;
  phaseNumber: number;
  title: string;
  requiredForm: CertificationFormType | null;
};

// Perkufizimi zyrtar i 6 portave sekuenciale G1–G6 sipas Manualit te Shkolles "Harry Fultz"
export const GATE_DEFINITIONS: readonly GateDefinition[] = [
  { code: 'G1', phaseNumber: 1, title: 'G1: Miratimi i Temës / Propozimi SMART', requiredForm: null },
  { code: 'G2', phaseNumber: 2, title: 'G2: Miratimi i Planit / Gantt & 4W', requiredForm: null },
  { code: 'G3', phaseNumber: 3, title: 'G3: Miratimi Teknik / Arkitektura (FAZA ALFA)', requiredForm: 'alfa' },
  { code: 'G4', phaseNumber: 4, title: 'G4: Kontrolli i Progresit / Implementimi', requiredForm: null },
  { code: 'G5', phaseNumber: 5, title: 'G5: Miratimi i Testimit / Prototipi (FAZA BETA)', requiredForm: 'beta' },
  { code: 'G6', phaseNumber: 6, title: 'G6: Dorëzimi Final / Integrimi (RELEASE)', requiredForm: 'release' },
] as const;

export function getGateDefinition(code: GateCode): GateDefinition {
  return GATE_DEFINITIONS.find((g) => g.code === code)!;
}

/**
 * Inicializon ne menyre idempotente te 6 rreshtat e portave G1–G6 per nje projekt Hard ose Legendary.
 */
export async function ensureProjectGates(
  client: pg.Pool | pg.PoolClient,
  projectId: string,
): Promise<void> {
  for (const gate of GATE_DEFINITIONS) {
    await client.query(
      `INSERT INTO club.project_gates (project_id, gate_code, phase_number, title, status)
       VALUES ($1, $2, $3, $4, 'pending')
       ON CONFLICT (project_id, gate_code) DO NOTHING`,
      [projectId, gate.code, gate.phaseNumber, gate.title],
    );
  }
}

/**
 * Konverton rezultatin numerik (0–100 pike) ne noten zyrtare shqiptare (4–10).
 *   < 40 -> 4 | 40-49.99 -> 5 | 50-59.99 -> 6 | 60-69.99 -> 7
 *   70-79.99 -> 8 | 80-89.99 -> 9 | 90-100 -> 10
 */
export function scoreToGrade(score: number): number {
  const s = Math.max(0, Math.min(100, Number(score)));
  if (s >= 90) return 10;
  if (s >= 80) return 9;
  if (s >= 70) return 8;
  if (s >= 60) return 7;
  if (s >= 50) return 6;
  if (s >= 40) return 5;
  return 4;
}

export function roundTwo(val: number): number {
  return Math.round(val * 100) / 100;
}

export type CommissionAverages = {
  projectAverage: {
    evaluator_count: number;
    technical_quality: number | null;
    functionality_score: number | null;
    integration_score: number | null;
    documentation_score: number | null;
    total_score: number | null;
    grade: number | null;
  };
  individualAverages: Record<
    string,
    {
      evaluator_count: number;
      personal_contribution: number;
      technical_depth: number;
      problem_solving: number;
      presentation_score: number;
      total_score: number;
      grade: number;
    }
  >;
};

/**
 * Llogarit mesataret e Komponentit A (projekt) dhe Komponentit B (per cdo nxenes)
 * nga vleresimet e regjistruara ne club.project_commission_scores.
 */
export function computeCommissionAverages(
  scores: Array<{
    score_scope: 'project' | 'individual';
    target_user_id: string | null;
    technical_quality: string | number | null;
    functionality_score: string | number | null;
    integration_score: string | number | null;
    documentation_score: string | number | null;
    personal_contribution: string | number | null;
    technical_depth: string | number | null;
    problem_solving: string | number | null;
    presentation_score: string | number | null;
    total_score: string | number;
  }>,
): CommissionAverages {
  const projScores = scores.filter((s) => s.score_scope === 'project');
  const avg = (vals: number[]) =>
    vals.length > 0 ? roundTwo(vals.reduce((a, b) => a + b, 0) / vals.length) : null;

  const projTotal = avg(projScores.map((s) => Number(s.total_score)));
  const projectAverage = {
    evaluator_count: projScores.length,
    technical_quality: avg(projScores.map((s) => Number(s.technical_quality ?? 0))),
    functionality_score: avg(projScores.map((s) => Number(s.functionality_score ?? 0))),
    integration_score: avg(projScores.map((s) => Number(s.integration_score ?? 0))),
    documentation_score: avg(projScores.map((s) => Number(s.documentation_score ?? 0))),
    total_score: projTotal,
    grade: projTotal !== null ? scoreToGrade(projTotal) : null,
  };

  const byStudent = new Map<string, typeof scores>();
  for (const sc of scores) {
    if (sc.score_scope === 'individual' && sc.target_user_id) {
      const arr = byStudent.get(sc.target_user_id) ?? [];
      arr.push(sc);
      byStudent.set(sc.target_user_id, arr);
    }
  }

  const individualAverages: CommissionAverages['individualAverages'] = {};
  for (const [studentId, list] of byStudent.entries()) {
    const total = avg(list.map((s) => Number(s.total_score))) ?? 0;
    individualAverages[studentId] = {
      evaluator_count: list.length,
      personal_contribution: avg(list.map((s) => Number(s.personal_contribution ?? 0))) ?? 0,
      technical_depth: avg(list.map((s) => Number(s.technical_depth ?? 0))) ?? 0,
      problem_solving: avg(list.map((s) => Number(s.problem_solving ?? 0))) ?? 0,
      presentation_score: avg(list.map((s) => Number(s.presentation_score ?? 0))) ?? 0,
      total_score: total,
      grade: scoreToGrade(total),
    };
  }

  return { projectAverage, individualAverages };
}

/**
 * Kontrolli i detyrueshem para Dorezimit Final (Faza 7 / POST /submissions/:id/submit)
 * per projektet Hard dhe Legendary:
 *   1) Porta G6 duhet te jete 'approved' (qe garanton G1–G5 dhe Alfa/Beta/Release te certifikuar).
 *   2) Cdo anetar nxenes aktiv i ekipit (leader/member) duhet te kete dorezuar Kapitullin
 *      Individual 3+n (status 'submitted' ose 'verified') me Deklaraten e Autoresise te pranuar.
 */
export async function assertProjectFinalSubmitGates(
  client: pg.PoolClient,
  project: { id: string; project_tier: string },
): Promise<void> {
  if (project.project_tier !== 'hard' && project.project_tier !== 'legendary') {
    return;
  }

  await ensureProjectGates(client, project.id);

  // 1. Kontrollo porten G6 dhe certifikimin Release
  const [g6Res, relRes] = await Promise.all([
    client.query<{ status: string }>(
      `SELECT status FROM club.project_gates WHERE project_id = $1 AND gate_code = 'G6'`,
      [project.id],
    ),
    client.query<{ decision: string }>(
      `SELECT decision FROM club.project_certification_forms WHERE project_id = $1 AND form_type = 'release'`,
      [project.id],
    ),
  ]);
  if (g6Res.rows[0]?.status !== 'approved' || relRes.rows[0]?.decision !== 'certified') {
    throw new AppError(
      422,
      'GATE_G6_REQUIRED',
      'Për dorëzimin final të projekteve Hard/Legendary kërkohet miratimi i portës G6 dhe certifikimi RELEASE.',
    );
  }

  // 2. Kontrollo Kapitullin Individual 3+n + Deklaraten e Autoresise per cdo nxenes te ekipit
  const studentsRes = await client.query<{ user_id: string }>(
    `SELECT user_id FROM club.project_members
     WHERE project_id = $1 AND team_role IN ('leader', 'member')`,
    [project.id],
  );
  if (studentsRes.rows.length > 0) {
    const studentIds = studentsRes.rows.map((r) => r.user_id);
    const chaptersRes = await client.query<{
      user_id: string;
      status: string;
      authorship_declaration_accepted: boolean;
    }>(
      `SELECT user_id, status, authorship_declaration_accepted
       FROM club.project_individual_chapters
       WHERE project_id = $1 AND user_id = ANY($2::uuid[])`,
      [project.id, studentIds],
    );
    const chapMap = new Map(chaptersRes.rows.map((c) => [c.user_id, c]));
    const missingIds = studentIds.filter((uid) => {
      const ch = chapMap.get(uid);
      return (
        !ch ||
        (ch.status !== 'submitted' && ch.status !== 'verified') ||
        !ch.authorship_declaration_accepted
      );
    });
    if (missingIds.length > 0) {
      throw new AppError(
        422,
        'INDIVIDUAL_CHAPTERS_REQUIRED',
        `Të gjithë anëtarët nxënës të ekipit duhet të dorëzojnë Kapitullin Individual 3+n dhe të pranojnë Deklaratën e Autorësisë përpara dorëzimit final (mungojnë: ${missingIds.length}).`,
        { missing_user_ids: missingIds },
      );
    }
  }
}
