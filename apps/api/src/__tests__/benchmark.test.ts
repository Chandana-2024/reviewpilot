import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { Finding } from "@review-bot/review-engine";
import {
  BenchmarkDatasetSchema,
  computeClassificationMetrics,
  evaluateCaseFindings,
  evaluateRegressionThresholds,
  matchFindingsToExpectations,
  renderBenchmarkReportJson,
  renderBenchmarkReportMarkdown,
  runBenchmark,
  safeRatio,
  type BenchmarkDataset
} from "../benchmark/index.js";
import type { LlmProvider } from "../llm/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATASET_PATH = path.resolve(
  __dirname,
  "../../benchmark/dataset.v1.json"
);

function makeFinding(overrides: Partial<Finding> = {}): Finding {
  return {
    id: "f-1",
    ruleId: "SEC-TEST",
    title: "Test finding",
    severity: "High",
    confidence: 0.9,
    line: 2,
    column: 1,
    evidence: "x",
    explanation: "test explanation",
    suggestion: "fix it",
    source: "deterministic",
    ...overrides
  };
}

describe("Prompt 5: AI Review Benchmarking, Evaluation & Regression Testing", () => {
  it("validates dataset.v1.json schema and rejects duplicate IDs or out-of-range lines", () => {
    const rawDataset = JSON.parse(readFileSync(DATASET_PATH, "utf8"));
    const parsed = BenchmarkDatasetSchema.parse(rawDataset);
    expect(parsed.cases.length).toBeGreaterThanOrEqual(20);

    const languages = new Set(parsed.cases.map((c) => c.language));
    expect(languages).toEqual(
      new Set(["javascript", "typescript", "nodejs", "react"])
    );
    const categories = new Set(parsed.cases.map((c) => c.category));
    expect(categories).toEqual(
      new Set([
        "security",
        "logic",
        "performance",
        "quality",
        "false_positive_trap",
        "safe"
      ])
    );

    expect(() =>
      BenchmarkDatasetSchema.parse({
        datasetVersion: "1.0.0",
        description: "dup",
        cases: [parsed.cases[0], parsed.cases[0]]
      })
    ).toThrow(/Duplicate benchmark case ID/);

    expect(() =>
      BenchmarkDatasetSchema.parse({
        datasetVersion: "1.0.0",
        description: "oob",
        cases: [
          {
            id: "oob-1",
            language: "javascript",
            category: "security",
            filename: "a.js",
            code: "const a = 1;\n",
            deterministicSupported: true,
            expectedFindings: [
              {
                id: "oob-f1",
                expectedSeverity: "High",
                affectedLines: [99],
                expectedExplanation: "out of range",
                shouldReport: true
              }
            ]
          }
        ]
      })
    ).toThrow(/exceeds file length/);
  });

  it("computes precision, recall, F1, FPR, FNR, severity accuracy, line localization, and null for undefined denominators", () => {
    expect(safeRatio(0, 0)).toBeNull();
    expect(safeRatio(1, 2)).toBe(0.5);

    const emptyMetrics = computeClassificationMetrics([]);
    expect(emptyMetrics.precision).toBeNull();
    expect(emptyMetrics.recall).toBeNull();
    expect(emptyMetrics.f1).toBeNull();
    expect(emptyMetrics.falsePositiveRate).toBeNull();
    expect(emptyMetrics.falseNegativeRate).toBeNull();
    expect(emptyMetrics.severityAccuracy).toBeNull();
    expect(emptyMetrics.lineLocalizationAccuracy).toBeNull();

    const outcomes = [
      evaluateCaseFindings(
        {
          id: "c1",
          language: "javascript",
          category: "security",
          filename: "a.js",
          code: "1\n2\n3\n",
          deterministicSupported: true,
          expectedFindings: [
            {
              id: "e1",
              ruleHints: ["eval"],
              expectedSeverity: "Critical",
              affectedLines: [2],
              lineTolerance: 1,
              expectedExplanation: "eval",
              shouldReport: true
            }
          ]
        },
        [
          makeFinding({
            id: "a1",
            ruleId: "SEC-EVAL",
            severity: "High", // severity mismatch
            line: 3 // within tolerance 1, not exact line
          }),
          makeFinding({
            id: "a2",
            ruleId: "NOISE",
            severity: "Low",
            line: 1
          })
        ]
      ),
      evaluateCaseFindings(
        {
          id: "c2",
          language: "javascript",
          category: "security",
          filename: "b.js",
          code: "1\n2\n",
          deterministicSupported: true,
          expectedFindings: [
            {
              id: "e2",
              ruleHints: ["sql"],
              expectedSeverity: "Critical",
              affectedLines: [1],
              lineTolerance: 0,
              expectedExplanation: "sqli",
              shouldReport: true
            }
          ]
        },
        []
      ),
      evaluateCaseFindings(
        {
          id: "c3",
          language: "javascript",
          category: "safe",
          filename: "c.js",
          code: "const ok = 1;\n",
          deterministicSupported: true,
          expectedFindings: []
        },
        []
      )
    ];

    const m = computeClassificationMetrics(outcomes);
    expect(m.truePositives).toBe(1);
    expect(m.falsePositives).toBe(1);
    expect(m.falseNegatives).toBe(1);
    expect(m.trueNegatives).toBe(1);
    expect(m.precision).toBe(0.5);
    expect(m.recall).toBe(0.5);
    expect(m.f1).toBe(0.5);
    expect(m.falsePositiveRate).toBe(0.5);
    expect(m.falseNegativeRate).toBe(0.5);
    expect(m.severityAccuracy).toBe(0);
    expect(m.lineLocalizationAccuracy).toBe(0);
    expect(m.criticalMissedCount).toBe(1);
    expect(m.severityMismatches).toHaveLength(1);
  });

  it("performs 1-to-1 matching so duplicate findings count as false positives", () => {
    const match = matchFindingsToExpectations(
      [
        {
          id: "e1",
          ruleHints: ["eval"],
          expectedSeverity: "Critical",
          affectedLines: [2],
          lineTolerance: 1,
          expectedExplanation: "eval",
          shouldReport: true
        }
      ],
      [
        makeFinding({ id: "a1", ruleId: "SEC-EVAL", line: 2, severity: "Critical" }),
        makeFinding({ id: "a2", ruleId: "SEC-EVAL", line: 2, severity: "Critical" })
      ]
    );
    expect(match.matched).toHaveLength(1);
    expect(match.falsePositives).toHaveLength(1);
    expect(match.falseNegatives).toHaveLength(0);
  });

  it("evaluates detector and verifier stages separately and detects when verifier improves vs regresses", async () => {
    const miniDataset: BenchmarkDataset = {
      datasetVersion: "test-1",
      description: "mini fixture",
      cases: [
        {
          id: "fix-sqli",
          language: "nodejs",
          category: "security",
          filename: "src/db.ts",
          code: "export function q(db: any, id: string) {\n  return db.query(`SELECT * FROM u WHERE id = ${id}`);\n}\n",
          deterministicSupported: false,
          expectedFindings: [
            {
              id: "fix-sqli-e1",
              ruleHints: ["SQL", "injection"],
              expectedSeverity: "Critical",
              affectedLines: [2],
              lineTolerance: 1,
              expectedExplanation: "SQL injection",
              shouldReport: true
            }
          ]
        },
        {
          id: "fix-safe",
          language: "nodejs",
          category: "safe",
          filename: "src/ok.ts",
          code: "export function add(a: number, b: number) {\n  return a + b;\n}\n",
          deterministicSupported: true,
          expectedFindings: []
        }
      ]
    };

    const providerImproving: LlmProvider = {
      name: "fixture-mock",
      async complete(req) {
        if (req.role === "detector") {
          const isDb = req.messages.some((m) => m.content.includes("SELECT * FROM u"));
          if (isDb) {
            return {
              provider: "fixture-mock",
              model: req.model,
              usage: { promptTokens: 100, completionTokens: 50, totalTokens: 150 },
              content: JSON.stringify({
                findings: [
                  {
                    ruleId: "AI-SQLI",
                    title: "SQL injection",
                    severity: "Critical",
                    confidence: 0.9,
                    line: 2,
                    column: 3,
                    evidence: "return db.query(`SELECT * FROM u WHERE id = ${id}`);",
                    explanation: "Unsanitized SQL interpolation",
                    suggestion: "Use parameterized query"
                  }
                ]
              })
            };
          }
          return {
            provider: "fixture-mock",
            model: req.model,
            usage: { promptTokens: 80, completionTokens: 30, totalTokens: 110 },
            content: JSON.stringify({
              findings: [
                {
                  ruleId: "AI-FALSE-POS",
                  title: "Bogus addition warning",
                  severity: "Low",
                  confidence: 0.6,
                  line: 2,
                  column: 3,
                  evidence: "return a + b;",
                  explanation: "No real bug",
                  suggestion: "None"
                }
              ]
            })
          };
        }
        // Verifier keeps SQLi, rejects bogus addition FP
        const userText = req.messages.map((m) => m.content).join("\n");
        const isSqli = userText.includes("AI-SQLI");
        return {
          provider: "fixture-mock",
          model: req.model,
          usage: { promptTokens: 60, completionTokens: 20, totalTokens: 80 },
          content: JSON.stringify({
            verifications: [
              {
                id: isSqli ? "ai-AI-SQLI-2-0" : "ai-AI-FALSE-POS-2-0",
                status: isSqli ? "verified" : "rejected",
                reason: isSqli ? "Valid SQLi" : "Safe arithmetic"
              }
            ]
          })
        };
      }
    };

    const report = await runBenchmark({
      dataset: miniDataset,
      mode: "fixture",
      provider: providerImproving,
      detectorModel: "mock-det",
      verifierModel: "mock-ver",
      pricing: { inputCostPer1MTokensUsd: 1, outputCostPer1MTokensUsd: 2 }
    });

    expect(report.isRealLlmEvaluation).toBe(false);
    expect(report.mode).toBe("fixture");
    expect(report.stages.detector.findingCount).toBe(2);
    expect(report.stages.verifier.verifiedCount).toBe(1);
    expect(report.stages.verifier.rejectedCount).toBe(1);
    expect(report.stages.verifier.removedFalsePositivesCount).toBe(1);
    expect(report.stages.verifier.removedValidFindingsCount).toBe(0);
    expect(report.stages.verifier.netImpact).toBe("improved");
    expect(report.usage.totalTokens).toBe(420);
    expect(report.usage.estimatedCostUsd).toBeGreaterThan(0);

    const jsonText = renderBenchmarkReportJson(report);
    const mdText = renderBenchmarkReportMarkdown(report);
    expect(JSON.parse(jsonText).datasetVersion).toBe("test-1");
    expect(mdText).toContain("Fixture evaluation");
    expect(mdText).toContain("mock-det");
    expect(mdText).toContain("mock-ver");
  });

  it("handles malformed/empty model responses gracefully and tracks verifier regressions", async () => {
    const miniDataset: BenchmarkDataset = {
      datasetVersion: "test-bad",
      description: "bad model responses",
      cases: [
        {
          id: "bad-1",
          language: "javascript",
          category: "logic",
          filename: "src/x.js",
          code: "export function f(x) {\n  return x;\n}\n",
          deterministicSupported: false,
          expectedFindings: []
        }
      ]
    };

    const brokenProvider: LlmProvider = {
      name: "broken-mock",
      async complete() {
        return {
          provider: "broken-mock",
          model: "broken",
          content: "NOT VALID JSON {"
        };
      }
    };

    const report = await runBenchmark({
      dataset: miniDataset,
      mode: "fixture",
      provider: brokenProvider
    });
    expect(report.caseErrors).toHaveLength(1);
    expect(report.stages.verifier.unavailableCount).toBe(1);
    expect(report.usage.totalTokens).toBeNull();
    expect(report.usage.estimatedCostUsd).toBeNull();
  });

  it("detects regression threshold violations accurately", () => {
    const base = {
      truePositives: 10,
      falsePositives: 0,
      falseNegatives: 0,
      trueNegatives: 5,
      precision: 1,
      recall: 1,
      f1: 1,
      criticalHighPrecision: 1,
      falsePositiveRate: 0,
      falseNegativeRate: 0,
      severityAccuracy: 1,
      lineLocalizationAccuracy: 1,
      criticalMissedCount: 0,
      criticalExpectedCount: 3,
      highExpectedCount: 4,
      severityMismatches: []
    };
    const degraded = {
      ...base,
      precision: 0.7,
      recall: 0.8,
      falsePositiveRate: 0.25,
      criticalMissedCount: 1,
      severityAccuracy: 0.75
    };

    const res = evaluateRegressionThresholds({
      current: degraded,
      baseline: base,
      thresholds: {
        minPrecision: 0.85,
        minRecall: 0.9,
        maxFalsePositiveRate: 0.1,
        maxCriticalMissed: 0,
        minSeverityAccuracy: 0.9,
        maxPrecisionDrop: 0.05,
        maxRecallDrop: 0.05,
        maxFalsePositiveRateIncrease: 0.05,
        maxSeverityAccuracyDrop: 0.05
      }
    });
    expect(res.passed).toBe(false);
    expect(res.violations.length).toBe(9);
  });

  it("runs the real deterministic benchmark against dataset.v1.json without any API keys", async () => {
    const dataset = BenchmarkDatasetSchema.parse(
      JSON.parse(readFileSync(DATASET_PATH, "utf8"))
    );
    const report = await runBenchmark({
      dataset,
      mode: "deterministic"
    });
    expect(report.isRealLlmEvaluation).toBe(false);
    expect(report.modelName).toBe("deterministic-only");
    expect(report.stages.verifier.netImpact).toBe("not_applicable");
    expect(report.usage.totalTokens).toBeNull();
    expect(report.usage.estimatedCostUsd).toBeNull();
    expect(report.datasetSize).toBe(dataset.cases.length);
    expect(report.deterministicSubsetMetrics.truePositives).toBeGreaterThan(0);
  });
});
