import { z } from "zod";
import type { PrRiskAssessment } from "./risk.js";
import type { CodeStrengthScore } from "./scoring.js";

export const ReviewRequestSchema = z
  .object({
    filename: z
      .string()
      .min(1)
      .max(200)
      .regex(/^[a-zA-Z0-9._/-]+$/)
      .refine(
        (name) => !name.split("/").includes(".."),
        "Path traversal is not allowed"
      ),
    code: z.string().min(1).max(256 * 1024)
  })
  .strict();

export type ReviewRequest = z.infer<typeof ReviewRequestSchema>;

export const SeveritySchema = z.enum([
  "Critical",
  "High",
  "Medium",
  "Low",
  "Info"
]);

export type Severity = z.infer<typeof SeveritySchema>;

export const FindingSourceSchema = z.enum(["deterministic", "ai"]);
export type FindingSource = z.infer<typeof FindingSourceSchema>;

export const BlastRadiusLevelSchema = z.enum([
  "critical",
  "high",
  "medium",
  "low"
]);
export type BlastRadiusLevel = z.infer<typeof BlastRadiusLevelSchema>;

export const VerificationStatusSchema = z.enum([
  "verified",
  "rejected",
  "uncertain",
  "unavailable"
]);
export type VerificationStatus = z.infer<typeof VerificationStatusSchema>;

export const LimitedConfidenceReasonCodeSchema = z.enum([
  "missing_evidence",
  "ai_unavailable",
  "ai_skipped",
  "analyzer_unavailable",
  "analyzer_failed",
  "typecheck_incomplete",
  "snapshot_truncated",
  "unmeasured_dimensions",
  "uncertain_findings"
]);
export type LimitedConfidenceReasonCode = z.infer<
  typeof LimitedConfidenceReasonCodeSchema
>;

export interface LimitedConfidenceReason {
  code: LimitedConfidenceReasonCode;
  source: string;
  message: string;
}

export interface LimitedConfidenceNotice {
  active: boolean;
  reasons: LimitedConfidenceReason[];
  summary: string;
}

export const FeedbackStateSchema = z.enum([
  "pending",
  "accepted",
  "dismissed",
  "false_positive",
  "resolved"
]);
export type FeedbackState = z.infer<typeof FeedbackStateSchema>;

export const DiffScopeSchema = z.enum(["added", "context", "unchanged"]);
export type DiffScope = z.infer<typeof DiffScopeSchema>;

export const PrRiskLevelSchema = z.enum(["Low", "Medium", "High", "Critical"]);
export type PrRiskLevel = z.infer<typeof PrRiskLevelSchema>;

export const FindingMetadataSchema = z.object({
  engineVersion: z.string().min(1),
  timestamp: z.string().min(1)
});

export type FindingMetadata = z.infer<typeof FindingMetadataSchema>;

/**
 * Zod schema for a review finding record.
 * Supports both existing single-file findings and future GitHub PR integration fields
 * while preserving backward compatibility.
 */
export const FindingSchema = z
  .object({
    id: z.string().min(1),
    repositoryId: z.string().min(1).optional(),
    pullRequestId: z
      .union([z.string().min(1), z.number().int().positive()])
      .optional(),
    filePath: z.string().min(1).optional(),
    ruleId: z.string().min(1),
    title: z.string().min(1),
    severity: SeveritySchema,
    confidence: z.number().finite().min(0).max(1).nullable().optional(),
    line: z.number().int().positive(),
    column: z.number().int().positive(),
    startLine: z.number().int().positive().optional(),
    endLine: z.number().int().positive().optional(),
    startColumn: z.number().int().positive().optional(),
    endColumn: z.number().int().positive().optional(),
    evidence: z.string(),
    explanation: z.string(),
    description: z.string().optional(),
    suggestion: z.string(),
    suggestedFix: z.string().optional(),
    suggestedReplacement: z.string().optional(),
    source: FindingSourceSchema,
    category: z.string().min(1).optional(),
    blastRadius: BlastRadiusLevelSchema.optional(),
    verificationStatus: VerificationStatusSchema.optional(),
    rejectionReason: z.string().optional(),
    requestedContext: z.array(z.string().min(1)).max(10).optional(),
    model: z.string().min(1).optional(),
    promptVersion: z.string().min(1).optional(),
    feedbackState: FeedbackStateSchema.optional(),
    diffScope: DiffScopeSchema.optional(),
    preExisting: z.boolean().optional(),
    inlineCommentLine: z.number().int().positive().optional(),
    analyzer: z.string().min(1).optional(),
    metadata: FindingMetadataSchema.optional()
  })
  .superRefine((data, ctx) => {
    const effectiveStartLine = data.startLine ?? data.line;
    const effectiveEndLine = data.endLine ?? effectiveStartLine;

    if (data.endLine !== undefined && data.endLine < effectiveStartLine) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["endLine"],
        message: "endLine must be greater than or equal to startLine"
      });
    }

    if (
      data.startLine !== undefined &&
      data.endLine !== undefined &&
      (data.line < data.startLine || data.line > data.endLine)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["line"],
        message: "line must fall within [startLine, endLine]"
      });
    }

    const effectiveStartColumn = data.startColumn ?? data.column;
    if (
      data.endColumn !== undefined &&
      effectiveEndLine === effectiveStartLine &&
      data.endColumn < effectiveStartColumn
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["endColumn"],
        message:
          "endColumn must be greater than or equal to startColumn on the same line"
      });
    }
  });

export interface Finding {
  id: string;
  repositoryId?: string | undefined;
  pullRequestId?: string | number | undefined;
  filePath?: string | undefined;
  ruleId: string;
  title: string;
  severity: Severity;
  confidence?: number | null | undefined;
  line: number;
  column: number;
  startLine?: number | undefined;
  endLine?: number | undefined;
  startColumn?: number | undefined;
  endColumn?: number | undefined;
  evidence: string;
  explanation: string;
  description?: string | undefined;
  suggestion: string;
  suggestedFix?: string | undefined;
  suggestedReplacement?: string | undefined;
  source: FindingSource;
  category?: string | undefined;
  blastRadius?: BlastRadiusLevel | undefined;
  verificationStatus?: VerificationStatus | undefined;
  rejectionReason?: string | undefined;
  requestedContext?: string[] | undefined;
  model?: string | undefined;
  promptVersion?: string | undefined;
  feedbackState?: FeedbackState | undefined;
  diffScope?: DiffScope | undefined;
  preExisting?: boolean | undefined;
  inlineCommentLine?: number | undefined;
  analyzer?: string | undefined;
  metadata?: FindingMetadata | undefined;
}

export function validateFinding(input: unknown): Finding {
  return FindingSchema.parse(input);
}

export function safeValidateFinding(input: unknown) {
  return FindingSchema.safeParse(input);
}

export interface FindingPresentationStats {
  totalCount: number;
  presentedCount: number;
  omittedCount: number;
  maxComments: number;
  truncated: boolean;
  filteredByConfidenceCount: number;
  duplicatesRemovedCount: number;
}

export interface ReviewResult {
  filename: string;
  /** Ranked, capped findings for presentation / GitHub comments. */
  findings: Finding[];
  /** Complete internal finding list before comment cap is applied. */
  allFindings?: Finding[] | undefined;
  summary: string;
  prRisk: PrRiskLevel;
  riskAssessment?: PrRiskAssessment | undefined;
  codeStrength?: CodeStrengthScore | undefined;
  limitedConfidence?: LimitedConfidenceNotice | undefined;
  findingStats?: FindingPresentationStats | undefined;
  linesReviewed: number;
  limitations: string[];
}
