export type Severity = "Critical" | "High" | "Medium" | "Low" | "Info";

export type DashboardUser = {
  id: string;
  login: string;
  installationCount: number;
  installUrl: string | null;
};

export type DashboardInstallation = {
  id: number;
  accountLogin: string;
  accountType: string;
};

export type DashboardRepository = {
  id: number;
  owner: string;
  name: string;
  fullName: string;
  defaultBranch?: string;
  isPrivate: boolean;
};

export type DashboardPullRequest = {
  number: number;
  title: string;
  headSha: string;
  headRef: string;
  baseRef: string;
  draft: boolean;
};

export type PersistedFinding = {
  id: string;
  dbId?: string;
  filePath: string;
  line: number;
  startLine?: number | null;
  endLine?: number | null;
  ruleId: string;
  title: string;
  severity: Severity | string;
  confidence?: number | null;
  evidence?: string | null;
  description: string;
  recommendation: string;
  suggestedReplacement?: string | null;
  model?: string | null;
  promptVersion?: string | null;
  verificationStatus?: string | null;
  feedbackState?: string;
  category?: string | null;
  analyzer?: string | null;
  source: string;
};

export type DashboardReview = {
  id: string;
  installationId?: number;
  repositoryId?: number;
  repository: string;
  pullRequestNumber: number;
  headSha: string;
  riskLevel: string;
  codeStrengthScore: number;
  summary: string;
  reviewStatus?: string;
  aiReviewStatus?: string;
  aiReviewMessage?: string | null;
  filesReviewedCount?: number;
  totalFindingsCount?: number;
  presentedFindingsCount?: number;
  llmProvider?: string | null;
  llmDetectorModel?: string | null;
  llmVerifierModel?: string | null;
  reviewDurationMs?: number | null;
  inputTokens?: number | null;
  outputTokens?: number | null;
  totalTokens?: number | null;
  estimatedCostUsd?: number | null;
  completedAt?: string | null;
  createdAt: string;
  findings: PersistedFinding[];
};

export type FindingFeedbackVerdict =
  | "HELPFUL"
  | "NOT_HELPFUL"
  | "CORRECT"
  | "INCORRECT"
  | "FALSE_POSITIVE";

export type FindingFeedbackRecord = {
  id: string;
  reviewFindingId: string;
  githubUserId: string;
  githubLogin: string;
  verdict: FindingFeedbackVerdict;
  explanation: string | null;
  createdAt: string;
};

export type FindingFeedbackResponse = {
  findingId: string;
  feedbackState: string;
  feedback: FindingFeedbackRecord[];
};

export type RepositorySettings = {
  installationId: number;
  repositoryId: number;
  repositoryOwner: string;
  repositoryName: string;
  autoReviewEnabled: boolean;
  minSeverity: Severity;
  minConfidence: number;
  maxComments: number;
  reviewMode: "changed-lines" | "full-file" | "hybrid";
  enableTypeCheck: boolean;
  enableAstContext: boolean;
  enableSemgrep: boolean;
  enableGitleaks: boolean;
  enableNpmAudit: boolean;
  enableOsvScanner: boolean;
  ignorePatterns: string[];
  includePatterns: string[];
  customInstructions: string | null;
  isDefault: boolean;
  updatedAt: string | null;
};

export type RepositorySettingsPatch = Partial<
  Pick<
    RepositorySettings,
    | "autoReviewEnabled"
    | "minSeverity"
    | "minConfidence"
    | "maxComments"
    | "reviewMode"
    | "enableTypeCheck"
    | "enableAstContext"
    | "enableSemgrep"
    | "enableGitleaks"
    | "enableNpmAudit"
    | "enableOsvScanner"
    | "ignorePatterns"
    | "includePatterns"
    | "customInstructions"
  >
>;

export type UsageResponse = {
  totalRecords: number;
  statusCounts: {
    completed: number;
    failed: number;
    superseded: number;
    other: number;
  };
  tokens: {
    inputTokens: number | null;
    outputTokens: number | null;
    totalTokens: number | null;
  };
  estimatedCostUsd: number | null;
  latency: {
    meanLatencyMs: number | null;
    medianLatencyMs: number | null;
    p95LatencyMs: number | null;
  };
  byModel: Array<{
    provider: string;
    model: string;
    reviews: number;
    inputTokens: number | null;
    outputTokens: number | null;
    totalTokens: number | null;
    estimatedCostUsd: number | null;
  }>;
  dailyVolume: Array<{
    date: string;
    completed: number;
    failed: number;
    superseded: number;
  }>;
};

export type BenchmarkMetrics = {
  truePositives: number;
  falsePositives: number;
  falseNegatives: number;
  trueNegatives: number;
  precision: number | null;
  recall: number | null;
  f1: number | null;
  criticalHighPrecision: number | null;
  falsePositiveRate: number | null;
  falseNegativeRate: number | null;
  severityAccuracy: number | null;
  lineLocalizationAccuracy: number | null;
  criticalMissedCount: number;
  criticalExpectedCount: number;
  severityMismatches?: Array<{
    caseId: string;
    ruleId: string;
    expectedSeverity: string;
    actualSeverity: string;
  }>;
};

export type BenchmarkReportData = {
  datasetVersion: string;
  datasetSize: number;
  mode: "deterministic" | "live" | "fixture";
  isRealLlmEvaluation: boolean;
  modelName: string;
  promptVersion: string;
  evaluatedAt: string;
  overall: BenchmarkMetrics;
  deterministicSubsetCount: number;
  deterministicSubsetMetrics: BenchmarkMetrics;
  byLanguage: Record<string, BenchmarkMetrics>;
  byCategory: Record<string, BenchmarkMetrics>;
  falsePositiveExamples: Array<{
    caseId: string;
    language: string;
    category: string;
    filename: string;
    line: number;
    ruleId: string;
    severity: string;
    title: string;
  }>;
  falseNegativeExamples: Array<{
    caseId: string;
    language: string;
    category: string;
    filename: string;
    affectedLines: number[];
    expectedSeverity: string;
    deterministicSupported: boolean;
    expectedExplanation: string;
  }>;
  runtime: {
    totalDurationMs: number;
    meanLatencyMs: number | null;
    medianLatencyMs: number | null;
    p95LatencyMs: number | null;
  };
  usage: {
    inputTokens: number | null;
    outputTokens: number | null;
    totalTokens: number | null;
    estimatedCostUsd: number | null;
  };
};

export type BenchmarksResponse = {
  deterministic: BenchmarkReportData | null;
  live: BenchmarkReportData | null;
};

export type DashboardRoute =
  | "overview"
  | "repositories"
  | "reviews"
  | "finding"
  | "usage"
  | "settings"
  | "benchmarks"
  | "sandbox";
