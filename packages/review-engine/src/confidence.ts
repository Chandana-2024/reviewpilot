import { z } from "zod";
import type { Finding } from "./types.js";

export const DEFAULT_MIN_CONFIDENCE = 0.5;

export const UnknownConfidencePolicySchema = z.enum(["preserve", "filter"]);
export type UnknownConfidencePolicy = z.infer<
  typeof UnknownConfidencePolicySchema
>;

export const ConfidenceThresholdConfigSchema = z
  .object({
    minConfidence: z.number().finite().min(0).max(1),
    applyToDeterministic: z.boolean().default(false),
    unknownConfidencePolicy: UnknownConfidencePolicySchema.default("preserve")
  })
  .strict();

export type ConfidenceThresholdConfig = z.infer<
  typeof ConfidenceThresholdConfigSchema
>;

export interface ConfidenceThresholdInput {
  minConfidence?: number | string | null | undefined;
  applyToDeterministic?: boolean | undefined;
  unknownConfidencePolicy?: UnknownConfidencePolicy | undefined;
}

export interface ResolvedConfidenceConfig {
  minConfidence: number;
  applyToDeterministic: boolean;
  unknownConfidencePolicy: UnknownConfidencePolicy;
  valid: boolean;
  warning?: string | undefined;
}

export interface ConfidenceFilterResult {
  accepted: Finding[];
  filteredOut: Finding[];
  config: ResolvedConfidenceConfig;
}

/**
 * Strictly validate a confidence threshold configuration using Zod.
 */
export function parseConfidenceConfig(
  input: unknown
): ConfidenceThresholdConfig {
  return ConfidenceThresholdConfigSchema.parse(input);
}

/**
 * Resolve confidence configuration from runtime or environment inputs safely.
 * Invalid or missing values fall back to DEFAULT_MIN_CONFIDENCE with a warning.
 */
export function resolveConfidenceConfig(
  input?: ConfidenceThresholdInput
): ResolvedConfidenceConfig {
  const applyToDeterministic = input?.applyToDeterministic ?? false;
  const unknownConfidencePolicy: UnknownConfidencePolicy =
    input?.unknownConfidencePolicy === "filter" ? "filter" : "preserve";

  const raw = input?.minConfidence;
  if (raw === undefined || raw === null || raw === "") {
    return {
      minConfidence: DEFAULT_MIN_CONFIDENCE,
      applyToDeterministic,
      unknownConfidencePolicy,
      valid: true
    };
  }

  const numeric = typeof raw === "string" ? Number(raw.trim()) : raw;
  if (
    typeof numeric !== "number" ||
    !Number.isFinite(numeric) ||
    numeric < 0 ||
    numeric > 1
  ) {
    return {
      minConfidence: DEFAULT_MIN_CONFIDENCE,
      applyToDeterministic,
      unknownConfidencePolicy,
      valid: false,
      warning: `Invalid minConfidence "${String(raw)}"; using default ${DEFAULT_MIN_CONFIDENCE}.`
    };
  }

  return {
    minConfidence: numeric,
    applyToDeterministic,
    unknownConfidencePolicy,
    valid: true
  };
}

/**
 * Filter findings by confidence threshold.
 *
 * Documented policy:
 * - Deterministic findings are preserved by default (`applyToDeterministic: false`)
 *   so they are never discarded for lacking AI confidence.
 * - Findings with legitimately unknown confidence (null, undefined, NaN) are
 *   preserved by default (`unknownConfidencePolicy: "preserve"`) unless the caller
 *   explicitly opts into `"filter"`.
 */
export function filterFindingsByConfidence(
  findings: readonly Finding[],
  input?: ConfidenceThresholdInput | ResolvedConfidenceConfig
): ConfidenceFilterResult {
  const config: ResolvedConfidenceConfig =
    input && "valid" in input
      ? input
      : resolveConfidenceConfig(input);

  const accepted: Finding[] = [];
  const filteredOut: Finding[] = [];

  for (const finding of findings) {
    if (finding.source === "deterministic" && !config.applyToDeterministic) {
      accepted.push(finding);
      continue;
    }

    const rawConfidence = (finding as { confidence?: unknown }).confidence;
    const isKnown =
      typeof rawConfidence === "number" &&
      Number.isFinite(rawConfidence) &&
      rawConfidence >= 0 &&
      rawConfidence <= 1;

    if (!isKnown) {
      if (config.unknownConfidencePolicy === "preserve") {
        accepted.push(finding);
      } else {
        filteredOut.push(finding);
      }
      continue;
    }

    if (rawConfidence >= config.minConfidence) {
      accepted.push(finding);
    } else {
      filteredOut.push(finding);
    }
  }

  return {
    accepted,
    filteredOut,
    config
  };
}
