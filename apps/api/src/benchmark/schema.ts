import { z } from "zod";
import { SeveritySchema } from "@review-bot/review-engine";

export const BenchmarkLanguageSchema = z.enum([
  "javascript",
  "typescript",
  "nodejs",
  "react"
]);
export type BenchmarkLanguage = z.infer<typeof BenchmarkLanguageSchema>;

export const BenchmarkCategorySchema = z.enum([
  "security",
  "logic",
  "performance",
  "quality",
  "false_positive_trap",
  "safe"
]);
export type BenchmarkCategory = z.infer<typeof BenchmarkCategorySchema>;

export const BenchmarkModeSchema = z.enum(["deterministic", "live", "fixture"]);
export type BenchmarkMode = z.infer<typeof BenchmarkModeSchema>;

export const ExpectedFindingSchema = z
  .object({
    id: z.string().trim().min(1).max(80),
    ruleHints: z.array(z.string().trim().min(1).max(120)).default([]),
    expectedSeverity: SeveritySchema,
    affectedLines: z.array(z.number().int().positive()).min(1),
    lineTolerance: z.number().int().min(0).max(5).default(2),
    expectedExplanation: z.string().trim().min(1).max(1000),
    shouldReport: z.boolean()
  })
  .strict();

export type ExpectedFinding = z.infer<typeof ExpectedFindingSchema>;

export const BenchmarkCaseSchema = z
  .object({
    id: z.string().trim().min(1).max(80),
    language: BenchmarkLanguageSchema,
    category: BenchmarkCategorySchema,
    filename: z.string().trim().min(1).max(200),
    code: z.string().min(1).max(64 * 1024),
    expectedFindings: z.array(ExpectedFindingSchema),
    /** Honest annotation indicating whether current deterministic checks target this case without an LLM. */
    deterministicSupported: z.boolean(),
    notes: z.string().trim().max(500).optional()
  })
  .strict();

export type BenchmarkCase = z.infer<typeof BenchmarkCaseSchema>;

export const BenchmarkDatasetSchema = z
  .object({
    datasetVersion: z.string().trim().min(1).max(40),
    description: z.string().trim().min(1).max(500),
    cases: z.array(BenchmarkCaseSchema).min(1)
  })
  .strict()
  .superRefine((dataset, ctx) => {
    const seenCaseIds = new Set<string>();
    const seenFindingIds = new Set<string>();

    for (let i = 0; i < dataset.cases.length; i += 1) {
      const c = dataset.cases[i]!;
      if (seenCaseIds.has(c.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["cases", i, "id"],
          message: `Duplicate benchmark case ID: ${c.id}`
        });
      }
      seenCaseIds.add(c.id);

      const lineCount = c.code.split(/\r?\n/).length;
      for (let j = 0; j < c.expectedFindings.length; j += 1) {
        const ef = c.expectedFindings[j]!;
        if (seenFindingIds.has(ef.id)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["cases", i, "expectedFindings", j, "id"],
            message: `Duplicate expected finding ID: ${ef.id}`
          });
        }
        seenFindingIds.add(ef.id);

        for (const line of ef.affectedLines) {
          if (line > lineCount) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ["cases", i, "expectedFindings", j, "affectedLines"],
              message: `Expected line ${line} exceeds file length (${lineCount}) in case ${c.id}`
            });
          }
        }
      }
    }
  });

export type BenchmarkDataset = z.infer<typeof BenchmarkDatasetSchema>;

export const BenchmarkThresholdsSchema = z
  .object({
    minPrecision: z.number().min(0).max(1).optional(),
    minRecall: z.number().min(0).max(1).optional(),
    minF1: z.number().min(0).max(1).optional(),
    maxFalsePositiveRate: z.number().min(0).max(1).optional(),
    maxCriticalMissed: z.number().int().min(0).optional(),
    minSeverityAccuracy: z.number().min(0).max(1).optional(),
    maxPrecisionDrop: z.number().min(0).max(1).optional(),
    maxRecallDrop: z.number().min(0).max(1).optional(),
    maxFalsePositiveRateIncrease: z.number().min(0).max(1).optional(),
    maxSeverityAccuracyDrop: z.number().min(0).max(1).optional()
  })
  .strict();

export type BenchmarkThresholds = z.infer<typeof BenchmarkThresholdsSchema>;
