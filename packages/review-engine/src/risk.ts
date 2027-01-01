import type {
  BlastRadiusLevel,
  Finding,
  LimitedConfidenceNotice,
  LimitedConfidenceReason,
  PrRiskLevel,
  Severity
} from "./types.js";

export type CriticalDomain =
  | "authentication"
  | "authorization"
  | "payment"
  | "sensitive-data"
  | "public-api";

export interface BlastRadiusAssessment {
  level: BlastRadiusLevel;
  matchedDomains: CriticalDomain[];
  isTestOrFixture: boolean;
  reason: string;
}

export interface PrRiskAssessment {
  level: PrRiskLevel;
  score: number;
  blastRadius: BlastRadiusLevel;
  criticalDomains: CriticalDomain[];
  factors: string[];
  hasUncertainCriticalGate?: boolean | undefined;
  uncertaintyReasons?: string[] | undefined;
}

export interface RiskContext {
  filename?: string | undefined;
}

const DOMAIN_PATTERNS: Array<{
  domain: CriticalDomain;
  pathPattern: RegExp;
  codePattern: RegExp;
}> = [
  {
    domain: "authentication",
    pathPattern:
      /\b(auth|login|logout|signin|signup|session|jwt|oauth|oidc|sso|mfa|totp|password|credential|passkey|webauthn)\b/i,
    codePattern:
      /\b(authenticate|jwt|oauth|oidc|session|verifyPassword|login|webauthn|mfa)\b/i
  },
  {
    domain: "authorization",
    pathPattern:
      /\b(authz|authorize|authorization|rbac|acl|permission|permissions|role|roles|policy|policies|guard|privilege|admin|tenant)\b/i,
    codePattern:
      /\b(authorize|authorization|rbac|acl|hasPermission|checkRole|isAdmin)\b/i
  },
  {
    domain: "payment",
    pathPattern:
      /\b(payment|payments|billing|checkout|stripe|paypal|braintree|invoice|charge|refund|payout|wallet|ledger|subscription)\b/i,
    codePattern:
      /\b(stripe|paypal|braintree|checkout|paymentIntent|refund|charge|invoice|billing)\b/i
  },
  {
    domain: "sensitive-data",
    pathPattern:
      /\b(secrets?|pii|ssn|hipaa|phi|pci|gdpr|encrypt|decrypt|cipher|kms|vault|private[_-]?key|api[_-]?key|access[_-]?token|db|database|sql|query|customer|user[_-]?data)\b/i,
    codePattern:
      /\b(pii|ssn|hipaa|phi|pci|gdpr|kms|vault|privateKey|encrypt|decrypt|SELECT\s+.+\s+FROM|INSERT\s+INTO|UPDATE\s+.+\s+SET|DELETE\s+FROM)\b/i
  },
  {
    domain: "public-api",
    pathPattern:
      /\b(api|route|routes|router|endpoint|endpoints|controller|controllers|handler|handlers|webhook|webhooks|graphql|rest|public|ingress|gateway)\b/i,
    codePattern:
      /\b(app\.(?:get|post|put|delete|patch)|router\.(?:get|post|put|delete|patch)|webhook|graphql)\b/i
  }
];

const TEST_OR_FIXTURE_PATH_PATTERN =
  /(?:^|\/)(?:__tests__|tests?|specs?|fixtures?|mocks?)(?:\/|$)|\.(?:test|spec)\.[jt]sx?$/i;

const BLAST_RADIUS_ORDER: Record<BlastRadiusLevel, number> = {
  low: 0,
  medium: 1,
  high: 2,
  critical: 3
};

const SEVERITY_BASE_WEIGHT: Record<Severity, number> = {
  Critical: 45,
  High: 28,
  Medium: 12,
  Low: 4,
  Info: 0
};

const BLAST_MULTIPLIER: Record<BlastRadiusLevel, number> = {
  critical: 1.4,
  high: 1.2,
  medium: 1.0,
  low: 0.6
};

export function isSecurityFinding(
  finding: Pick<Finding, "ruleId" | "category" | "title">
): boolean {
  if (finding.ruleId.toUpperCase().startsWith("SEC-")) {
    return true;
  }

  if (finding.category?.trim().toLowerCase() === "security") {
    return true;
  }

  return /\b(xss|sqli|sql injection|injection|eval|csrf|ssrf|rce|auth|secret|credential|token|bypass|traversal|deserializ)\b/i.test(
    `${finding.ruleId} ${finding.title}`
  );
}

function getEffectiveConfidence(finding: Finding): {
  value: number;
  known: boolean;
} {
  const raw = (finding as { confidence?: unknown }).confidence;
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return { value: Math.max(0, Math.min(1, raw)), known: true };
  }
  return {
    value: finding.source === "deterministic" ? 0.65 : 0.45,
    known: false
  };
}

function getConfidenceFactor(confidence: number): number {
  if (confidence >= 0.85) return 1.0;
  if (confidence >= 0.65) return 0.8;
  if (confidence >= 0.45) return 0.55;
  return 0.25;
}

function isVerifiedOrDeterministic(finding: Finding): boolean {
  if (finding.source === "deterministic") {
    return true;
  }
  return finding.verificationStatus === "verified";
}

function isRejected(finding: Finding): boolean {
  return finding.source === "ai" && finding.verificationStatus === "rejected";
}

/**
 * Assess blast radius from explicit finding metadata, file path, and finding context.
 * Prioritizes authentication, authorization, payment processing, sensitive data, and public APIs.
 */
export function assessBlastRadius(input: {
  filename?: string | undefined;
  finding?: Pick<
    Finding,
    | "filePath"
    | "ruleId"
    | "title"
    | "explanation"
    | "description"
    | "evidence"
    | "category"
    | "blastRadius"
  >;
}): BlastRadiusAssessment {
  const finding = input.finding;
  const rawPath = (finding?.filePath ?? input.filename ?? "")
    .replace(/\\/g, "/")
    .trim();
  const isTestOrFixture =
    rawPath.length > 0 && TEST_OR_FIXTURE_PATH_PATTERN.test(rawPath);

  const normalizedPathSegments = rawPath
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/[/_.-]+/g, " ");
  const codeCorpus = [
    finding?.evidence ?? "",
    finding?.description ?? finding?.explanation ?? ""
  ].join(" ");

  const matchedDomains: CriticalDomain[] = [];
  for (const entry of DOMAIN_PATTERNS) {
    if (
      entry.pathPattern.test(normalizedPathSegments) ||
      entry.codePattern.test(codeCorpus)
    ) {
      matchedDomains.push(entry.domain);
    }
  }

  if (finding?.blastRadius) {
    return {
      level: finding.blastRadius,
      matchedDomains,
      isTestOrFixture,
      reason: `Explicit blast radius "${finding.blastRadius}" on finding.`
    };
  }

  if (isTestOrFixture) {
    return {
      level: "low",
      matchedDomains,
      isTestOrFixture: true,
      reason: "Test, spec, mock, or fixture path limits blast radius."
    };
  }

  if (
    matchedDomains.length >= 2 &&
    (matchedDomains.includes("public-api") ||
      matchedDomains.includes("payment") ||
      matchedDomains.includes("authentication") ||
      matchedDomains.includes("authorization"))
  ) {
    return {
      level: "critical",
      matchedDomains,
      isTestOrFixture: false,
      reason: `Touches multiple critical domains (${matchedDomains.join(", ")}).`
    };
  }

  if (matchedDomains.length >= 1) {
    return {
      level: "high",
      matchedDomains,
      isTestOrFixture: false,
      reason: `Touches sensitive domain (${matchedDomains.join(", ")}).`
    };
  }

  return {
    level: "medium",
    matchedDomains: [],
    isTestOrFixture: false,
    reason: "Standard application code path."
  };
}

/**
 * Calculate final PR risk from the complete, deduplicated list of findings.
 * Combines severity, confidence, verification status, and blast radius.
 */
export function calculatePrRisk(
  findings: Finding[],
  context?: RiskContext
): PrRiskAssessment {
  if (findings.length === 0) {
    const baseBlast = assessBlastRadius({ filename: context?.filename });
    return {
      level: "Low",
      score: 0,
      blastRadius: baseBlast.level,
      criticalDomains: baseBlast.matchedDomains,
      factors: ["No findings reported."]
    };
  }

  let rawScore = 0;
  let maxBlast: BlastRadiusLevel = "low";
  const allDomains = new Set<CriticalDomain>();
  const factors: string[] = [];

  let hasCriticalGate = false;
  let hasHighGate = false;
  let hasMediumGate = false;
  let hasUncertainCriticalGate = false;
  const uncertaintyReasons: string[] = [];
  let mediumReliableCount = 0;
  let mediumTotalCount = 0;

  for (const finding of findings) {
    if (isRejected(finding)) {
      factors.push(`Ignored rejected AI finding ${finding.ruleId}.`);
      continue;
    }

    const blast = assessBlastRadius({
      filename: context?.filename,
      finding
    });

    for (const domain of blast.matchedDomains) {
      allDomains.add(domain);
    }

    if (BLAST_RADIUS_ORDER[blast.level] > BLAST_RADIUS_ORDER[maxBlast]) {
      maxBlast = blast.level;
    }

    const { value: confidence, known } = getEffectiveConfidence(finding);
    const verified = isVerifiedOrDeterministic(finding);
    const security = isSecurityFinding(finding);

    const baseWeight = SEVERITY_BASE_WEIGHT[finding.severity];
    const confFactor = getConfidenceFactor(confidence);
    const blastMultiplier = BLAST_MULTIPLIER[blast.level];
    const verificationMultiplier = verified ? 1.0 : 0.45;

    const contribution =
      baseWeight * confFactor * blastMultiplier * verificationMultiplier;
    rawScore += contribution;

    const isHighOrCriticalBlast =
      blast.level === "high" || blast.level === "critical";

    if (finding.severity === "Critical") {
      if (
        verified &&
        ((known && confidence >= 0.7) ||
          (isHighOrCriticalBlast && confidence >= 0.6))
      ) {
        hasCriticalGate = true;
        factors.push(
          `Verified Critical finding (${finding.ruleId}) with confidence ${confidence.toFixed(2)}.`
        );
      } else if (verified) {
        // SRS 4.4 safety gate: ANY verified Critical finding must force PR Risk
        // to High or Critical regardless of numeric averages or low/unknown confidence.
        hasHighGate = true;
        hasUncertainCriticalGate = true;
        const confLabel = known ? confidence.toFixed(2) : "unknown";
        const msg = `Verified Critical finding (${finding.ruleId}) has low/uncertain confidence (${confLabel}); escalated to High per safety gate (manual review required).`;
        factors.push(msg);
        uncertaintyReasons.push(msg);
      } else if (confidence >= 0.4) {
        hasHighGate = true;
        const statusLabel = finding.verificationStatus ?? "unverified";
        const msg = `Unverified Critical finding (${finding.ruleId}, status: ${statusLabel}) escalated to High pending verification.`;
        factors.push(msg);
        uncertaintyReasons.push(msg);
      } else {
        hasMediumGate = true;
        const statusLabel = finding.verificationStatus ?? "unverified";
        uncertaintyReasons.push(
          `Unverified low-confidence Critical finding (${finding.ruleId}, status: ${statusLabel}, confidence: ${confidence.toFixed(2)}) requires verification.`
        );
      }
    } else if (finding.severity === "High") {
      if (
        verified &&
        security &&
        confidence >= 0.8 &&
        isHighOrCriticalBlast
      ) {
        hasCriticalGate = true;
        factors.push(
          `High-confidence security finding (${finding.ruleId}) in ${blast.level} blast radius (${blast.matchedDomains.join(", ")}).`
        );
      } else if (
        (verified && confidence >= 0.8) ||
        (verified && confidence >= 0.6 && isHighOrCriticalBlast)
      ) {
        hasHighGate = true;
        factors.push(
          `High severity finding (${finding.ruleId}) with confidence ${confidence.toFixed(2)} and ${blast.level} blast radius.`
        );
      } else {
        hasMediumGate = true;
      }
    } else if (finding.severity === "Medium") {
      mediumTotalCount += 1;
      if (confidence >= 0.5) {
        mediumReliableCount += 1;
      }
      if (isHighOrCriticalBlast && confidence >= 0.6) {
        hasMediumGate = true;
        factors.push(
          `Medium severity finding (${finding.ruleId}) in ${blast.level} blast radius.`
        );
      }
    }
  }

  const score = Math.min(100, Math.round(rawScore));

  const hasVerifiedHighOrCritical = findings.some(
    (f) =>
      !isRejected(f) &&
      isVerifiedOrDeterministic(f) &&
      (f.severity === "Critical" || f.severity === "High") &&
      getEffectiveConfidence(f).value >= 0.75
  );

  const hasMediumOrHigher = findings.some(
    (f) =>
      !isRejected(f) &&
      (f.severity === "Critical" ||
        f.severity === "High" ||
        f.severity === "Medium")
  );

  let level: PrRiskLevel = "Low";

  if (hasCriticalGate || (score >= 80 && hasVerifiedHighOrCritical)) {
    level = "Critical";
  } else if (hasHighGate || (score >= 45 && hasMediumOrHigher)) {
    level = "High";
  } else if (
    hasMediumGate ||
    mediumReliableCount >= 2 ||
    mediumTotalCount >= 3 ||
    score >= 18
  ) {
    level = "Medium";
  }

  if (factors.length === 0) {
    factors.push(
      `Evaluated ${findings.length} finding(s) with aggregate risk score ${score}.`
    );
  }

  return {
    level,
    score,
    blastRadius: maxBlast,
    criticalDomains: [...allDomains],
    factors,
    ...(hasUncertainCriticalGate ? { hasUncertainCriticalGate: true } : {}),
    ...(uncertaintyReasons.length > 0 ? { uncertaintyReasons } : {})
  };
}

/**
 * Build a standardized limited-confidence notice whenever evidence is missing,
 * AI/external analyzers are unavailable or failed, type checking is incomplete,
 * snapshot limits were hit, or Code Strength dimensions are unmeasured.
 */
export function assessLimitedConfidence(input: {
  findings?: readonly Finding[] | undefined;
  aiReviewStatus?: "completed" | "skipped" | "unavailable" | undefined;
  aiReviewMessage?: string | undefined;
  analyzerStatuses?:
    | ReadonlyArray<{
        analyzer: string;
        status: string;
        reason?: string | undefined;
      }>
    | undefined;
  typeCheckIncompleteReasons?: readonly string[] | undefined;
  snapshotWarnings?: readonly string[] | undefined;
  unmeasuredDimensions?: readonly string[] | undefined;
  uncertainFindingCount?: number | undefined;
}): LimitedConfidenceNotice {
  const reasons: LimitedConfidenceReason[] = [];

  if (input.aiReviewStatus === "unavailable") {
    reasons.push({
      code: "ai_unavailable",
      source: "ai",
      message:
        input.aiReviewMessage ||
        "AI review was unavailable; findings reflect deterministic checks only."
    });
  } else if (input.aiReviewStatus === "skipped") {
    reasons.push({
      code: "ai_skipped",
      source: "ai",
      message:
        input.aiReviewMessage ||
        "AI review was skipped for this run."
    });
  }

  for (const status of input.analyzerStatuses ?? []) {
    if (status.analyzer === "ai") continue;
    if (status.status === "unavailable") {
      reasons.push({
        code: "analyzer_unavailable",
        source: status.analyzer,
        message:
          status.reason || `${status.analyzer} analyzer was unavailable.`
      });
    } else if (status.status === "error" || status.status === "failed") {
      reasons.push({
        code: "analyzer_failed",
        source: status.analyzer,
        message:
          status.reason || `${status.analyzer} analyzer failed to complete.`
      });
    }
  }

  if (
    input.typeCheckIncompleteReasons &&
    input.typeCheckIncompleteReasons.length > 0
  ) {
    reasons.push({
      code: "typecheck_incomplete",
      source: "typescript",
      message: `Full project TypeScript type checking was incomplete (${input.typeCheckIncompleteReasons.join(", ")}).`
    });
  }

  for (const warning of input.snapshotWarnings ?? []) {
    reasons.push({
      code: "snapshot_truncated",
      source: "snapshot",
      message: warning
    });
  }

  const findings = input.findings ?? [];
  const missingEvidenceCount = findings.filter(
    (f) =>
      !(f.source === "ai" && f.verificationStatus === "rejected") &&
      (!f.evidence || f.evidence.trim().length === 0)
  ).length;
  if (missingEvidenceCount > 0) {
    reasons.push({
      code: "missing_evidence",
      source: "findings",
      message: `${missingEvidenceCount} finding(s) are missing exact evidence snippets.`
    });
  }

  const uncertainCount =
    input.uncertainFindingCount ??
    findings.filter(
      (f) =>
        f.verificationStatus === "uncertain" ||
        f.verificationStatus === "unavailable"
    ).length;
  if (uncertainCount > 0) {
    reasons.push({
      code: "uncertain_findings",
      source: "verifier",
      message: `${uncertainCount} AI finding(s) had uncertain or unavailable verification.`
    });
  }

  if (input.unmeasuredDimensions && input.unmeasuredDimensions.length > 0) {
    reasons.push({
      code: "unmeasured_dimensions",
      source: "scoring",
      message: `Code Strength dimensions unmeasured: ${input.unmeasuredDimensions.join(", ")}.`
    });
  }

  const active = reasons.length > 0;
  const summary = active
    ? `Limited confidence (${reasons.length} factor(s)): ${[
        ...new Set(reasons.map((r) => r.source))
      ].join(", ")} — do not treat a clean score as proof of safety.`
    : "Full configured evidence collected.";

  return {
    active,
    reasons,
    summary
  };
}
