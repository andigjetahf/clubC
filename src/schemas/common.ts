import { z } from 'zod';

// Rolet zyrtare globale te shkolles (sinkronizuar me dbC migracionin 007)
export const SchoolRoleSchema = z.enum([
  'Admin',
  'Drejtoria',
  'Zyra_Mesimore',
  'Shef_Departamenti',
  'Mesues',
  'Nxenes',
]);
export type SchoolRole = z.infer<typeof SchoolRoleSchema>;

export const ErrorEnvelopeSchema = z.object({
  code: z.string(),
  message: z.string(),
  details: z.unknown().optional(),
  trace_id: z.string(),
});

export const PaginationQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

export const VisibilitySchema = z.enum(['club_only', 'school_public', 'draft', 'scheduled']);
// Statuset e klubit perfshine rrjedhen e miratimit: pending_approval dhe rejected
export const ClubStatusSchema = z.enum([
  'draft',
  'pending_approval',
  'active',
  'rejected',
  'archived',
]);
export const EnrollmentModeSchema = z.enum(['open', 'approval', 'closed']);
export const SubmissionStatusSchema = z.enum([
  'draft',
  'submitted',
  'needs_revision',
  'approved',
  'evaluated',
]);

// Nivelet gamification (per Shtresen 1 dhe Shtresen 2 te materialeve didaktike)
export const TargetLevelSchema = z.enum(['easy', 'medium', 'hard', 'legendary', 'all']);
export type TargetLevel = z.infer<typeof TargetLevelSchema>;

// Kategorite dhe gjendjet e inventarit teknik te pajisjeve te klubit
export const EquipmentCategorySchema = z.enum([
  'printer_3d',
  'cnc',
  'pc',
  'electronics',
  'tools',
  'other',
]);
export const EquipmentConditionSchema = z.enum([
  'functional',
  'needs_maintenance',
  'out_of_service',
  'retired',
]);

// Llojet e raporteve periodike te klubit drejt Shef_Departamenti
export const ClubReportTypeSchema = z.enum(['start_of_year', 'mid_year', 'final']);
export const ClubReportStatusSchema = z.enum(['draft', 'submitted', 'approved', 'rejected']);

// Nivelet e motorit Gamification (4-vjecar) dhe projektet
export const GamificationLevelSchema = z.enum(['easy', 'medium', 'hard', 'legendary']);
export type GamificationLevel = z.infer<typeof GamificationLevelSchema>;

export const ProjectTierSchema = z.enum(['medium', 'hard', 'legendary']);
export type ProjectTier = z.infer<typeof ProjectTierSchema>;

export const ProjectOriginTypeSchema = z.enum(['standard', 'continuation', 'public_catalog']);
export const QuizScopeSchema = z.enum(['school', 'club']);
export const QuizQuestionTypeSchema = z.enum(['single_choice', 'multiple_choice', 'true_false']);

// Blloku 2: Flete-Porosite, Rezervimi i Pajisjeve & Katalogu Publik Match
export const CurrencySchema = z.enum(['ALL', 'EUR', 'USD']);
export const PurchaseOrderStatusSchema = z.enum([
  'draft',
  'submitted',
  'teacher_verified',
  'returned',
  'approved',
  'rejected',
  'ordered',
  'delivered',
  'cancelled',
]);
export const ReservationStatusSchema = z.enum([
  'pending',
  'confirmed',
  'rejected',
  'cancelled',
  'checked_out',
  'returned',
]);
export const ReservationReturnConditionSchema = z.enum([
  'functional',
  'needs_maintenance',
  'out_of_service',
]);
export const CatalogTargetTierSchema = z.enum(['hard', 'legendary']);
export const CatalogTopicStatusSchema = z.enum([
  'draft',
  'pending_approval',
  'published',
  'rejected',
  'archived',
]);
export const CatalogMatchStatusSchema = z.enum([
  'pending_mentor',
  'pending_dept',
  'approved',
  'rejected',
  'cancelled',
]);

// Blloku 3: Manuali Zyrtar i Projekteve (7 Fazat, G1–G6, Alfa–Beta–Release, 3+n, Komisioni)
export const ProfessionalFieldSchema = z.enum([
  'elektronike',
  'informatike',
  'mekatronike',
  'ai',
  'sisteme_smart',
  'tjeter',
]);
export type ProfessionalField = z.infer<typeof ProfessionalFieldSchema>;

export const GateCodeSchema = z.enum(['G1', 'G2', 'G3', 'G4', 'G5', 'G6']);
export type GateCode = z.infer<typeof GateCodeSchema>;

export const GateStatusSchema = z.enum(['pending', 'submitted', 'approved', 'needs_revision']);
export const CertificationFormTypeSchema = z.enum(['alfa', 'beta', 'release']);
export type CertificationFormType = z.infer<typeof CertificationFormTypeSchema>;
export const CertificationDecisionSchema = z.enum([
  'certified',
  'revision_required',
  'not_authorized',
]);
export const ChapterStatusSchema = z.enum(['draft', 'submitted', 'verified']);
export const CommissionRoleSchema = z.enum(['chair', 'member']);
