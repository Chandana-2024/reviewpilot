import type { BenchmarkReport } from "./runner.js";

function fmtPct(value: number | null): string {
  if (value === null) return "N/A";
  return `${(value * 100).toFixed(1)}%`;
}

function fmtNum(value: number | null, suffix = ""): string {
  if (value === null) return "N/A";
  return `${value}${suffix}`;
}

export function renderBenchmarkReportJson(report: BenchmarkReport): string {
  return JSON.stringify(report, null, 2);
}

export function renderBenchmarkReportMarkdown(report: BenchmarkReport): string {
  const modeNote =
    report.mode === "live"
      ? "Live LLM evaluation (real model responses)"
      : report.mode === "fixture"
        ? "Fixture evaluation (injected mock LLM — NOT real model performance evidence)"
        : "Deterministic analyzer evaluation (no LLM invoked — NOT an AI quality claim)";

  const lines: string[] = [
    `# ReviewPilot AI Benchmark Report`,
    "",
    `- **Dataset Version:** \`${report.datasetVersion}\` (${report.datasetSize} cases)`,
    `- **Mode:** \`${report.mode}\` — ${modeNote}`,
    `- **Real LLM Evaluation:** \`${report.isRealLlmEvaluation}\``,
    `- **Model:** \`${report.modelName}\``,
    `- **Prompt Version:** \`${report.promptVersion}\``,
    `- **Evaluated At:** \`${report.evaluatedAt}\``,
    "",
    "## Overall Metrics (Final Published Findings)",
    "",
    "| Metric | Value |",
    "|---|---|",
    `| True Positives / False Positives / False Negatives / True Negatives | ${report.overall.truePositives} / ${report.overall.falsePositives} / ${report.overall.falseNegatives} / ${report.overall.trueNegatives} |`,
    `| Precision | ${fmtPct(report.overall.precision)} |`,
    `| Recall | ${fmtPct(report.overall.recall)} |`,
    `| F1 Score | ${fmtPct(report.overall.f1)} |`,
    `| Critical/High Precision | ${fmtPct(report.overall.criticalHighPrecision)} |`,
    `| False-Positive Rate | ${fmtPct(report.overall.falsePositiveRate)} |`,
    `| False-Negative Rate | ${fmtPct(report.overall.falseNegativeRate)} |`,
    `| Severity Accuracy | ${fmtPct(report.overall.severityAccuracy)} |`,
    `| Line Localization Accuracy | ${fmtPct(report.overall.lineLocalizationAccuracy)} |`,
    `| Critical Findings Missed | ${report.overall.criticalMissedCount} / ${report.overall.criticalExpectedCount} |`,
    "",
    "## Deterministic-Targeted Subset",
    "",
    `- Cases marked \`deterministicSupported: true\`: **${report.deterministicSubsetCount}**`,
    `- Precision: **${fmtPct(report.deterministicSubsetMetrics.precision)}** · Recall: **${fmtPct(report.deterministicSubsetMetrics.recall)}** · F1: **${fmtPct(report.deterministicSubsetMetrics.f1)}** · Critical Missed: **${report.deterministicSubsetMetrics.criticalMissedCount}**`,
    "",
    "## Detector vs Verifier Stage Analysis",
    "",
    `- **Verifier Net Impact:** \`${report.stages.verifier.netImpact}\``,
    `- **Detector Metrics:** P=${fmtPct(report.stages.detector.metrics.precision)}, R=${fmtPct(report.stages.detector.metrics.recall)}, F1=${fmtPct(report.stages.detector.metrics.f1)} (${report.stages.detector.findingCount} findings)`,
    `- **Verifier Decisions:** verified=${report.stages.verifier.verifiedCount}, rejected=${report.stages.verifier.rejectedCount}, uncertain=${report.stages.verifier.uncertainCount}, unavailable=${report.stages.verifier.unavailableCount}`,
    `- **Correctly Removed False Positives:** ${report.stages.verifier.removedFalsePositivesCount}`,
    `- **Incorrectly Rejected Valid Findings:** ${report.stages.verifier.removedValidFindingsCount}`,
    "",
    "## Per-Language Metrics",
    "",
    "| Language | TP | FP | FN | TN | Precision | Recall | F1 |",
    "|---|---|---|---|---|---|---|---|"
  ];

  for (const [lang, m] of Object.entries(report.byLanguage)) {
    lines.push(
      `| ${lang} | ${m.truePositives} | ${m.falsePositives} | ${m.falseNegatives} | ${m.trueNegatives} | ${fmtPct(m.precision)} | ${fmtPct(m.recall)} | ${fmtPct(m.f1)} |`
    );
  }

  lines.push(
    "",
    "## Per-Category Metrics",
    "",
    "| Category | TP | FP | FN | TN | Precision | Recall | F1 |",
    "|---|---|---|---|---|---|---|---|"
  );
  for (const [cat, m] of Object.entries(report.byCategory)) {
    lines.push(
      `| ${cat} | ${m.truePositives} | ${m.falsePositives} | ${m.falseNegatives} | ${m.trueNegatives} | ${fmtPct(m.precision)} | ${fmtPct(m.recall)} | ${fmtPct(m.f1)} |`
    );
  }

  lines.push(
    "",
    "## Runtime & Token Usage",
    "",
    `- Total Duration: \`${report.runtime.totalDurationMs} ms\``,
    `- Latency (mean / median / p95): \`${fmtNum(report.runtime.meanLatencyMs, " ms")}\` / \`${fmtNum(report.runtime.medianLatencyMs, " ms")}\` / \`${fmtNum(report.runtime.p95LatencyMs, " ms")}\``,
    `- Input / Output / Total Tokens: \`${fmtNum(report.usage.inputTokens)}\` / \`${fmtNum(report.usage.outputTokens)}\` / \`${fmtNum(report.usage.totalTokens)}\``,
    `- Estimated Cost (USD): \`${report.usage.estimatedCostUsd === null ? "N/A (pricing or tokens unavailable)" : `$${report.usage.estimatedCostUsd}`}\``
  );

  if (report.overall.severityMismatches.length > 0) {
    lines.push("", "## Severity Mismatches", "");
    for (const sm of report.overall.severityMismatches) {
      lines.push(
        `- \`${sm.caseId}\` (\`${sm.ruleId}\`): expected \`${sm.expectedSeverity}\`, got \`${sm.actualSeverity}\``
      );
    }
  }

  lines.push("", "## False-Positive Examples", "");
  if (report.falsePositiveExamples.length === 0) {
    lines.push("_None._");
  } else {
    for (const fp of report.falsePositiveExamples.slice(0, 20)) {
      lines.push(
        `- \`${fp.caseId}\` (${fp.language}/${fp.category}) \`${fp.filename}:${fp.line}\` — **[${fp.severity}]** \`${fp.ruleId}\`: ${fp.title}`
      );
    }
  }

  lines.push("", "## False-Negative Examples", "");
  if (report.falseNegativeExamples.length === 0) {
    lines.push("_None._");
  } else {
    for (const fn of report.falseNegativeExamples.slice(0, 20)) {
      lines.push(
        `- \`${fn.caseId}\` (${fn.language}/${fn.category}) \`${fn.filename}\` lines \`${fn.affectedLines.join(",")}\` — **[${fn.expectedSeverity}]** (deterministicSupported=${fn.deterministicSupported}): ${fn.expectedExplanation}`
      );
    }
  }

  if (report.regression) {
    lines.push(
      "",
      "## Regression Check",
      "",
      `- **Status:** \`${report.regression.passed ? "PASSED" : "FAILED"}\``
    );
    for (const v of report.regression.violations) {
      lines.push(`- **VIOLATION:** ${v.message}`);
    }
    for (const s of report.regression.skippedChecks) {
      lines.push(`- **Skipped:** ${s}`);
    }
  }

  lines.push(
    "",
    "## Limitations",
    "",
    "- Synthetic/curated single-file snippets do not replace a manually verified real-world PR benchmark (SRS target: ≥85% precision on high-confidence findings).",
    "- Deterministic mode does not measure LLM detector or verifier quality.",
    "- Cost estimates remain `N/A` unless explicit pricing env vars and real provider token counts are available.",
    ""
  );

  return lines.join("\n");
}
