import { assessBlastRadius, isSecurityFinding } from "./risk.js";
import type { BlastRadiusLevel, Finding, Severity } from "./types.js";

export interface RankingContext {
  filename?: string | undefined;
}

export interface RankScoreBreakdown {
  total: number;
  severityScore: number;
  securityBonus: number;
  blastRadiusBonus: number;
  confidenceBonus: number;
  verificationBonus: number;
  blastRadius: BlastRadiusLevel;
}

export interface RankedFindingEntry {
  finding: Finding;
  breakdown: RankScoreBreakdown;
}

const SEVERITY_SCORE: Record<Severity, number> = {
  Critical: 1000,
  High: 650,
  Medium: 350,
  Low: 120,
  Info: 40
};

const BLAST_BONUS: Record<BlastRadiusLevel, number> = {
  critical: 75,
  high: 50,
  medium: 15,
  low: 0
};

function compareStrings(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/**
 * Compute a deterministic ranking score for a single finding.
 *
 * Formula:
 *   total = severityScore
 *         + securityBonus
 *         + blastRadiusBonus
 *         + confidenceBonus
 *         + verificationBonus
 *
 * Severity tiers are spaced (>= 230 pts apart vs max bonus 240 pts) so higher
 * severity findings generally rank first, while high-confidence security findings
 * and business-critical code paths receive strong priority within each tier.
 */
export function scoreFindingForRanking(
  finding: Finding,
  context?: RankingContext
): RankScoreBreakdown {
  const severityScore = SEVERITY_SCORE[finding.severity];

  const rawConf = (finding as { confidence?: unknown }).confidence;
  const knownConfidence =
    typeof rawConf === "number" && Number.isFinite(rawConf)
      ? Math.max(0, Math.min(1, rawConf))
      : null;

  const security = isSecurityFinding(finding);
  let securityBonus = 0;
  if (security) {
    if (knownConfidence !== null && knownConfidence >= 0.8) {
      securityBonus = 90;
    } else if (knownConfidence === null || knownConfidence >= 0.5) {
      securityBonus = 45;
    } else {
      securityBonus = 20;
    }
  }

  const blast = assessBlastRadius({
    filename: context?.filename,
    finding
  });
  const blastRadiusBonus = BLAST_BONUS[blast.level];

  const confidenceBonus =
    knownConfidence !== null ? Math.round(knownConfidence * 60) : 30;

  const verificationBonus =
    finding.source === "deterministic" ||
    finding.verificationStatus === "verified"
      ? 15
      : 0;

  const total =
    severityScore +
    securityBonus +
    blastRadiusBonus +
    confidenceBonus +
    verificationBonus;

  return {
    total,
    severityScore,
    securityBonus,
    blastRadiusBonus,
    confidenceBonus,
    verificationBonus,
    blastRadius: blast.level
  };
}

/**
 * Rank findings deterministically and return full score breakdowns without
 * mutating the input findings.
 */
export function rankFindingsDetailed(
  findings: readonly Finding[],
  context?: RankingContext
): RankedFindingEntry[] {
  const entries = findings.map((finding) => ({
    finding,
    breakdown: scoreFindingForRanking(finding, context)
  }));

  entries.sort((a, b) => {
    const scoreDiff = b.breakdown.total - a.breakdown.total;
    if (scoreDiff !== 0) {
      return scoreDiff;
    }

    const pathA = (a.finding.filePath ?? context?.filename ?? "").replace(
      /\\/g,
      "/"
    );
    const pathB = (b.finding.filePath ?? context?.filename ?? "").replace(
      /\\/g,
      "/"
    );
    const pathDiff = compareStrings(pathA, pathB);
    if (pathDiff !== 0) {
      return pathDiff;
    }

    const lineA = a.finding.startLine ?? a.finding.line;
    const lineB = b.finding.startLine ?? b.finding.line;
    if (lineA !== lineB) {
      return lineA - lineB;
    }

    const colA = a.finding.startColumn ?? a.finding.column;
    const colB = b.finding.startColumn ?? b.finding.column;
    if (colA !== colB) {
      return colA - colB;
    }

    if (a.finding.source !== b.finding.source) {
      return a.finding.source === "deterministic" ? -1 : 1;
    }

    const ruleDiff = compareStrings(a.finding.ruleId, b.finding.ruleId);
    if (ruleDiff !== 0) {
      return ruleDiff;
    }

    return compareStrings(a.finding.id, b.finding.id);
  });

  return entries;
}

/**
 * Return a new deterministically ranked list of findings, preserving all original finding objects.
 */
export function rankFindings(
  findings: readonly Finding[],
  context?: RankingContext
): Finding[] {
  return rankFindingsDetailed(findings, context).map((entry) => entry.finding);
}
