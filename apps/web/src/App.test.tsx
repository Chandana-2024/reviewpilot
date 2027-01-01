import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import App, { buildManualReviewHeaders, readCsrfToken } from "./App";
import {
  BenchmarkResultsPage,
  FindingDetailsPage,
  OverviewPage,
  PullRequestReviewsPage,
  RepositoriesPage,
  RepositorySettingsPage,
  UsageCostPage
} from "./components/DashboardPages";
import { ManualSandbox } from "./components/ManualSandbox";
import type { DashboardReview, UsageResponse } from "./api/types";

const sampleReview: DashboardReview = {
  id: "rev-1",
  installationId: 1001,
  repositoryId: 2001,
  repository: "org/repo",
  pullRequestNumber: 12,
  headSha: "abcdef1234567890",
  riskLevel: "High",
  codeStrengthScore: 72,
  summary: "Found 1 potential issue.",
  reviewStatus: "COMPLETED",
  llmDetectorModel: "openai/gpt-oss-120b",
  reviewDurationMs: 1450,
  createdAt: "2027-01-01T10:00:00.000Z",
  findings: [
    {
      id: "fk-1",
      dbId: "fnd-db-1",
      filePath: "src/app.ts",
      line: 14,
      startLine: 14,
      endLine: 15,
      ruleId: "SEC-DYNAMIC-EVAL",
      title: "Dynamic code execution with eval",
      severity: "Critical",
      confidence: 0.91,
      evidence: "eval(expr)",
      description: "Arbitrary code execution risk.",
      recommendation: "Replace with safe parser.",
      suggestedReplacement: "safeParse(expr)",
      model: "openai/gpt-oss-120b",
      promptVersion: "phase1-v1",
      verificationStatus: "VERIFIED",
      feedbackState: "PENDING",
      source: "deterministic"
    }
  ]
};

const sampleUsage: UsageResponse = {
  totalRecords: 3,
  statusCounts: { completed: 2, failed: 1, superseded: 0, other: 0 },
  tokens: { inputTokens: 1200, outputTokens: 300, totalTokens: 1500 },
  estimatedCostUsd: null,
  latency: { meanLatencyMs: 1200, medianLatencyMs: 950, p95LatencyMs: 2100 },
  byModel: [
    {
      provider: "groq",
      model: "openai/gpt-oss-120b",
      reviews: 2,
      inputTokens: 1200,
      outputTokens: 300,
      totalTokens: 1500,
      estimatedCostUsd: null
    }
  ],
  dailyVolume: [
    { date: "2027-01-01", completed: 2, failed: 1, superseded: 0 }
  ]
};

describe("ReviewPilot web UI & Prompt 6 dashboard pages", () => {
  it("renders navigation sidebar and existing manual sandbox defaults without runtime errors", () => {
    const html = renderToStaticMarkup(<App />);
    expect(html).toContain("ReviewPilot");
    expect(html).toContain("PR REVIEW");
    expect(html).toContain("Overview");
    expect(html).toContain("Repositories");
    expect(html).toContain("PR Reviews");
    expect(html).toContain("Usage &amp; Cost");
    expect(html).toContain("Settings");
    expect(html).toContain("Benchmarks");
    expect(html).toContain("Manual Sandbox");
    expect(html).toContain("Checking GitHub");

    const sandboxHtml = renderToStaticMarkup(
      <ManualSandbox dashboardUser={null} />
    );
    expect(sandboxHtml).toContain("Single File");
    expect(sandboxHtml).toContain("PR Diff");
    expect(sandboxHtml).toContain("Review code");
  });

  it("extracts and decodes the CSRF cookie safely", () => {
    expect(readCsrfToken("other=1; reviewpilot_csrf=abc%2B123%3D")).toBe(
      "abc+123="
    );
    expect(readCsrfToken("other=1")).toBeNull();
    expect(readCsrfToken("reviewpilot_csrf=")).toBeNull();
    expect(readCsrfToken("reviewpilot_csrf=%E0%A4%A")).toBeNull();
  });

  it("includes x-csrf-token on manual review headers when available", () => {
    expect(buildManualReviewHeaders("csrf-token-123")).toEqual({
      "Content-Type": "application/json",
      "x-csrf-token": "csrf-token-123"
    });
    expect(buildManualReviewHeaders(null)).toEqual({
      "Content-Type": "application/json"
    });
  });

  it("renders OverviewPage with real stats, severity chart, and review links", () => {
    const html = renderToStaticMarkup(
      <OverviewPage
        reviews={[sampleReview]}
        usage={sampleUsage}
        repositories={[
          { id: 2001, owner: "org", name: "repo", fullName: "org/repo", isPrivate: false }
        ]}
        loading={false}
        error=""
        onSelectReview={() => {}}
        onSelectFinding={() => {}}
        onNavigateRepositories={() => {}}
      />
    );
    expect(html).toContain("Overview");
    expect(html).toContain("Findings by severity");
    expect(html).toContain("org/repo #12");
    expect(html).toContain("Cost unavailable");
  });

  it("renders RepositoriesPage and PullRequestReviewsPage cleanly", () => {
    const repoHtml = renderToStaticMarkup(
      <RepositoriesPage
        installations={[{ id: 1001, accountLogin: "org", accountType: "Organization" }]}
        selectedInstallationId="1001"
        onSelectInstallation={() => {}}
        repositories={[
          { id: 2001, owner: "org", name: "repo", fullName: "org/repo", isPrivate: true }
        ]}
        selectedRepository="org/repo"
        onSelectRepository={() => {}}
        pullRequests={[
          {
            number: 12,
            title: "Fix auth",
            headSha: "abcdef1",
            headRef: "feat/auth",
            baseRef: "main",
            draft: false
          }
        ]}
        onQueueReview={async () => {}}
        onOpenSettings={() => {}}
        message=""
        error=""
      />
    );
    expect(repoHtml).toContain("Repository Management");
    expect(repoHtml).toContain("org/repo");
    expect(repoHtml).toContain("Queue review");

    const prHtml = renderToStaticMarkup(
      <PullRequestReviewsPage
        reviews={[sampleReview]}
        selectedReviewId="rev-1"
        onSelectReview={() => {}}
        onSelectFinding={() => {}}
      />
    );
    expect(prHtml).toContain("Pull Request Reviews");
    expect(prHtml).toContain("Dynamic code execution with eval");
    expect(prHtml).toContain("openai/gpt-oss-120b");
  });

  it("renders FindingDetailsPage with evidence, replacement, and all five feedback verdicts", () => {
    const html = renderToStaticMarkup(
      <FindingDetailsPage
        review={sampleReview}
        finding={sampleReview.findings[0]!}
        currentUser={{ id: "42", login: "alice", installationCount: 1, installUrl: null }}
        onBack={() => {}}
        onFeedbackUpdated={() => {}}
      />
    );
    expect(html).toContain("eval(expr)");
    expect(html).toContain("safeParse(expr)");
    expect(html).toContain("VERIFIED");
    expect(html).toContain("Helpful");
    expect(html).toContain("Not Helpful");
    expect(html).toContain("Correct");
    expect(html).toContain("Incorrect");
    expect(html).toContain("False Positive");
  });

  it("renders UsageCostPage showing Unavailable instead of $0 when pricing is missing", () => {
    const html = renderToStaticMarkup(
      <UsageCostPage usage={sampleUsage} loading={false} error="" />
    );
    expect(html).toContain("Usage &amp; Cost");
    expect(html).toContain("Unavailable");
    expect(html).toContain("openai/gpt-oss-120b");
    expect(html).not.toContain("$0.00");
  });

  it("renders RepositorySettingsPage and BenchmarkResultsPage honestly", () => {
    const settingsHtml = renderToStaticMarkup(
      <RepositorySettingsPage
        installations={[{ id: 1001, accountLogin: "org", accountType: "Organization" }]}
        selectedInstallationId="1001"
        onSelectInstallation={() => {}}
        repositories={[
          { id: 2001, owner: "org", name: "repo", fullName: "org/repo", isPrivate: false }
        ]}
        selectedRepository="org/repo"
        onSelectRepository={() => {}}
      />
    );
    expect(settingsHtml).toContain("Repository Settings");

    const benchHtml = renderToStaticMarkup(
      <BenchmarkResultsPage
        benchmarks={{
          deterministic: {
            datasetVersion: "1.0.0",
            datasetSize: 24,
            mode: "deterministic",
            isRealLlmEvaluation: false,
            modelName: "deterministic-only",
            promptVersion: "deterministic-only",
            evaluatedAt: "2027-01-01T09:49:10.745Z",
            overall: {
              truePositives: 13,
              falsePositives: 0,
              falseNegatives: 4,
              trueNegatives: 7,
              precision: 1,
              recall: 0.7647,
              f1: 0.8667,
              criticalHighPrecision: 1,
              falsePositiveRate: 0,
              falseNegativeRate: 0.2353,
              severityAccuracy: 0.8462,
              lineLocalizationAccuracy: 1,
              criticalMissedCount: 1,
              criticalExpectedCount: 6
            },
            deterministicSubsetCount: 20,
            deterministicSubsetMetrics: {
              truePositives: 13,
              falsePositives: 0,
              falseNegatives: 0,
              trueNegatives: 7,
              precision: 1,
              recall: 1,
              f1: 1,
              criticalHighPrecision: 1,
              falsePositiveRate: 0,
              falseNegativeRate: 0,
              severityAccuracy: 0.8462,
              lineLocalizationAccuracy: 1,
              criticalMissedCount: 0,
              criticalExpectedCount: 5
            },
            byLanguage: {},
            byCategory: {},
            falsePositiveExamples: [],
            falseNegativeExamples: [],
            runtime: { totalDurationMs: 1080, meanLatencyMs: 45, medianLatencyMs: 11, p95LatencyMs: 363 },
            usage: { inputTokens: null, outputTokens: null, totalTokens: null, estimatedCostUsd: null }
          },
          live: null
        }}
        loading={false}
        error=""
      />
    );
    expect(benchHtml).toContain("NOT real LLM accuracy");
    expect(benchHtml).toContain("v1.0.0");
    expect(benchHtml).toContain("deterministic-only");
    expect(benchHtml).toContain("100.0%");
  });
});
