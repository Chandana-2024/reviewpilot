import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  BenchmarkDatasetSchema,
  BenchmarkThresholdsSchema,
  renderBenchmarkReportJson,
  renderBenchmarkReportMarkdown,
  runBenchmark,
  type BenchmarkMode,
  type BenchmarkReport
} from "./index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_DATASET_PATH = path.resolve(
  __dirname,
  "../../benchmark/dataset.v1.json"
);
const DEFAULT_BASELINE_PATH = path.resolve(
  __dirname,
  "../../benchmark/baseline.deterministic.json"
);
const DEFAULT_OUT_DIR = path.resolve(
  __dirname,
  "../../../../benchmark-reports"
);

function parseArg(name: string): string | undefined {
  const prefix = `--${name}=`;
  const found = process.argv.find((arg) => arg.startsWith(prefix));
  return found ? found.slice(prefix.length) : undefined;
}

async function main() {
  const rawMode = (parseArg("mode") ?? "deterministic").toLowerCase();
  if (rawMode !== "deterministic" && rawMode !== "live") {
    throw new Error(
      `Unsupported benchmark mode "${rawMode}". Use --mode=deterministic or --mode=live.`
    );
  }
  const mode: BenchmarkMode = rawMode;
  const datasetPath = path.resolve(parseArg("dataset") ?? DEFAULT_DATASET_PATH);
  const outDir = path.resolve(parseArg("out-dir") ?? DEFAULT_OUT_DIR);
  const writeBaseline = process.argv.includes("--write-baseline");
  const baselinePath = path.resolve(
    parseArg("baseline") ?? DEFAULT_BASELINE_PATH
  );

  const dataset = BenchmarkDatasetSchema.parse(
    JSON.parse(readFileSync(datasetPath, "utf8"))
  );

  let baselineMetrics = null;
  if (mode === "deterministic" && !writeBaseline && existsSync(baselinePath)) {
    const baselineReport = JSON.parse(
      readFileSync(baselinePath, "utf8")
    ) as Partial<BenchmarkReport>;
    baselineMetrics = baselineReport.deterministicSubsetMetrics ?? null;
  }

  const thresholds =
    mode === "deterministic"
      ? BenchmarkThresholdsSchema.parse({
          maxPrecisionDrop: 0.05,
          maxRecallDrop: 0.05,
          maxFalsePositiveRateIncrease: 0.05,
          maxSeverityAccuracyDrop: 0.05
        })
      : BenchmarkThresholdsSchema.parse({
          minPrecision: 0.85,
          maxCriticalMissed: 0
        });

  const report = await runBenchmark({
    dataset,
    mode,
    thresholds: writeBaseline ? undefined : thresholds,
    baselineMetrics
  });

  mkdirSync(outDir, { recursive: true });
  const jsonPath = path.join(outDir, `benchmark-${mode}.json`);
  const mdPath = path.join(outDir, `benchmark-${mode}.md`);
  writeFileSync(jsonPath, renderBenchmarkReportJson(report), "utf8");
  writeFileSync(mdPath, renderBenchmarkReportMarkdown(report), "utf8");

  if (writeBaseline && mode === "deterministic") {
    writeFileSync(baselinePath, renderBenchmarkReportJson(report), "utf8");
    console.log(`Wrote deterministic baseline to ${baselinePath}`);
  }

  console.log(`Benchmark (${mode}) complete.`);
  console.log(
    `Dataset v${report.datasetVersion} (${report.datasetSize} cases) | Overall TP=${report.overall.truePositives} FP=${report.overall.falsePositives} FN=${report.overall.falseNegatives} TN=${report.overall.trueNegatives}`
  );
  console.log(
    `Deterministic subset (${report.deterministicSubsetCount} cases): P=${report.deterministicSubsetMetrics.precision} R=${report.deterministicSubsetMetrics.recall} F1=${report.deterministicSubsetMetrics.f1} SevAcc=${report.deterministicSubsetMetrics.severityAccuracy} CritMissed=${report.deterministicSubsetMetrics.criticalMissedCount}`
  );
  console.log(`JSON report: ${jsonPath}`);
  console.log(`Markdown report: ${mdPath}`);

  if (report.regression && !report.regression.passed) {
    console.error("Benchmark regression checks FAILED:");
    for (const v of report.regression.violations) {
      console.error(`  - ${v.message}`);
    }
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
