import { z } from "zod";
import { rankFindings } from "./ranking.js";
import type { Finding } from "./types.js";

export const DEFAULT_MAX_COMMENTS = 25;
export const MAX_ALLOWED_COMMENTS = 500;

export const CommentCapConfigSchema = z
  .object({
    maxComments: z.number().int().min(0).max(MAX_ALLOWED_COMMENTS)
  })
  .strict();

export type CommentCapConfig = z.infer<typeof CommentCapConfigSchema>;

export interface ResolvedCommentCap {
  maxComments: number;
  source: "configured" | "default" | "fallback";
  valid: boolean;
  warning?: string | undefined;
}

export interface CommentCapOptions {
  maxComments?: number | string | null | undefined;
  filename?: string | undefined;
}

export interface CappedFindingsResult {
  /** Complete ranked internal finding list (never truncated). */
  allFindings: Finding[];
  /** Capped list for presentation / GitHub PR comments. */
  presentedFindings: Finding[];
  /** Findings omitted from presentation due to the cap. */
  omittedFindings: Finding[];
  maxComments: number;
  totalCount: number;
  truncated: boolean;
  configValid: boolean;
  warning?: string | undefined;
}

/**
 * Strictly validate a comment cap configuration using Zod.
 */
export function parseCommentCapConfig(input: unknown): CommentCapConfig {
  return CommentCapConfigSchema.parse(input);
}

/**
 * Safely resolve a comment cap value from runtime or environment input.
 * - Missing / empty values use DEFAULT_MAX_COMMENTS.
 * - Explicit 0 is valid and suppresses presentation comments while keeping internal findings.
 * - Invalid values (negative, non-integer, NaN, out of range) fall back safely with a warning.
 */
export function resolveCommentCap(
  rawValue?: number | string | null | undefined
): ResolvedCommentCap {
  if (rawValue === undefined || rawValue === null) {
    return {
      maxComments: DEFAULT_MAX_COMMENTS,
      source: "default",
      valid: true
    };
  }

  if (typeof rawValue === "string") {
    const trimmed = rawValue.trim();
    if (trimmed.length === 0) {
      return {
        maxComments: DEFAULT_MAX_COMMENTS,
        source: "default",
        valid: true
      };
    }
    const parsedNum = Number(trimmed);
    return validateNumericCap(parsedNum, rawValue);
  }

  return validateNumericCap(rawValue, rawValue);
}

function validateNumericCap(
  numeric: number,
  original: unknown
): ResolvedCommentCap {
  if (
    typeof numeric !== "number" ||
    !Number.isFinite(numeric) ||
    !Number.isInteger(numeric) ||
    numeric < 0 ||
    numeric > MAX_ALLOWED_COMMENTS
  ) {
    return {
      maxComments: DEFAULT_MAX_COMMENTS,
      source: "fallback",
      valid: false,
      warning: `Invalid maxComments "${String(original)}"; using default ${DEFAULT_MAX_COMMENTS}.`
    };
  }

  return {
    maxComments: numeric,
    source: "configured",
    valid: true
  };
}

/**
 * Rank all findings first, then apply the configurable comment cap.
 * Preserves the complete internal finding list separately from the capped presentation list.
 */
export function applyCommentCap(
  findings: readonly Finding[],
  options?: CommentCapOptions
): CappedFindingsResult {
  const resolved = resolveCommentCap(options?.maxComments);
  const allFindings = rankFindings(findings, {
    filename: options?.filename
  });

  const presentedFindings = allFindings.slice(0, resolved.maxComments);
  const omittedFindings = allFindings.slice(resolved.maxComments);

  return {
    allFindings,
    presentedFindings,
    omittedFindings,
    maxComments: resolved.maxComments,
    totalCount: allFindings.length,
    truncated: omittedFindings.length > 0,
    configValid: resolved.valid,
    ...(resolved.warning ? { warning: resolved.warning } : {})
  };
}
