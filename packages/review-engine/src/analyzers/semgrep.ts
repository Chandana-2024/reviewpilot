import { z } from "zod";
import type { Finding, Severity } from "../types.js";
import {
  defaultCommandRunner,
  normalizeToolPath,
  parseJsonSafely,
  withTempWorkspace
} from "./runner.js";
import type { AnalyzerRunResult, CommandRunner } from "./types.js";

const SemgrepResultSchema = z.object({
  check_id: z.string().min(1),
  path: z.string().min(1),
  start: z.object({
    line: z.number().int().positive(),
    col: z.number().int().positive()
  }),
  end: z.object({
    line: z.number().int().positive(),
    col: z.number().int().positive()
  }),
  extra: z
    .object({
      message: z.string().optional(),
      severity: z.string().optional(),
      lines: z.string().optional(),
      fix: z.string().optional(),
      metadata: z.record(z.string(), z.unknown()).optional()
    })
    .optional()
});

const SemgrepOutputSchema = z.object({
  results: z.array(SemgrepResultSchema).default([])
});

export interface SemgrepConfig {
  enabled?: boolean | undefined;
  executable?: string | undefined;
  configRef?: string | undefined;
  /** Absolute host/runner directory containing pre-fetched trusted Semgrep rules (mounted read-only at /rules). */
  rulesDir?: string | undefined;
  timeoutMs?: number | undefined;
  runner?: CommandRunner | undefined;
}

function isRemoteSemgrepConfigRef(configRef: string): boolean {
  return /^(?:p|r|s)\/|^https?:\/\//i.test(configRef.trim());
}

function normalizeSemgrepSeverity(raw?: string): Severity {
  switch ((raw ?? "").trim().toUpperCase()) {
    case "CRITICAL":
      return "Critical";
    case "ERROR":
    case "HIGH":
      return "High";
    case "WARNING":
    case "MEDIUM":
      return "Medium";
    case "INFO":
    case "LOW":
      return "Low";
    default:
      return "Medium";
  }
}

function normalizeSemgrepConfidence(metadata?: Record<string, unknown>): number {
  const raw = metadata?.confidence;
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return Math.max(0, Math.min(1, raw));
  }
  if (typeof raw === "string") {
    switch (raw.trim().toUpperCase()) {
      case "HIGH":
        return 0.9;
      case "MEDIUM":
        return 0.7;
      case "LOW":
        return 0.45;
      default:
        break;
    }
  }
  return 0.75;
}

/**
 * Parse raw Semgrep JSON output into normalized ReviewPilot findings.
 */
export function parseSemgrepOutput(
  rawStdout: string,
  workspaceDir: string
): Finding[] {
  const parsedJson = parseJsonSafely(rawStdout);
  if (parsedJson === null) {
    throw new Error("Semgrep returned invalid or empty JSON output.");
  }

  const parsed = SemgrepOutputSchema.parse(parsedJson);
  const findings: Finding[] = [];

  for (const item of parsed.results) {
    const filePath = normalizeToolPath(item.path, workspaceDir);
    const line = item.start.line;
    const column = item.start.col;
    const endLine = Math.max(line, item.end.line);
    const endColumn =
      endLine === line ? Math.max(column, item.end.col) : item.end.col;
    const message =
      item.extra?.message?.trim() || `Semgrep rule ${item.check_id} matched.`;
    const evidence =
      item.extra?.lines?.trim().slice(0, 240) || message.slice(0, 240);
    const suggestedFix =
      item.extra?.fix?.trim() ||
      "Review the Semgrep security finding and refactor the flagged pattern safely.";

    findings.push({
      id: `semgrep:${item.check_id}:${filePath}:${line}:${column}`,
      filePath,
      ruleId: item.check_id,
      title: `Semgrep: ${item.check_id}`,
      severity: normalizeSemgrepSeverity(item.extra?.severity),
      confidence: normalizeSemgrepConfidence(item.extra?.metadata),
      line,
      column,
      startLine: line,
      endLine,
      startColumn: column,
      endColumn,
      evidence,
      explanation: message,
      description: message,
      suggestion: suggestedFix,
      suggestedFix,
      source: "deterministic",
      category: "security",
      analyzer: "semgrep"
    });
  }

  return findings;
}

/**
 * Execute Semgrep in an isolated temporary workspace with argument arrays, timeouts,
 * and disabled telemetry. Gracefully returns `unavailable` if executable is missing.
 */
export async function runSemgrepAnalyzer(
  files: Readonly<Record<string, string>>,
  config?: SemgrepConfig
): Promise<AnalyzerRunResult> {
  const startMs = Date.now();

  if (config?.enabled === false) {
    return {
      analyzer: "semgrep",
      status: "skipped",
      findings: [],
      reason: "Semgrep analyzer disabled by configuration.",
      durationMs: Date.now() - startMs
    };
  }

  const runner = config?.runner ?? defaultCommandRunner;
  const executable = config?.executable ?? "semgrep";
  const timeoutMs = Math.max(500, config?.timeoutMs ?? 15000);
  const rulesDir = config?.rulesDir?.trim() || undefined;
  const configRef =
    config?.configRef?.trim() || (rulesDir ? "/rules" : "p/security-audit");

  // Under strict --network none isolation, remote registry configs cannot be fetched.
  if (!config?.runner && !rulesDir && isRemoteSemgrepConfigRef(configRef)) {
    return {
      analyzer: "semgrep",
      status: "unavailable",
      findings: [],
      reason: `Semgrep runs with --network none and cannot fetch remote rules "${configRef}". Supply a local read-only rules directory via REVIEW_SEMGREP_RULES_DIR.`,
      durationMs: Date.now() - startMs
    };
  }

  return withTempWorkspace(files, async (workspaceDir, writtenPaths) => {
    if (writtenPaths.length === 0) {
      return {
        analyzer: "semgrep",
        status: "skipped",
        findings: [],
        reason: "No valid files to scan with Semgrep.",
        durationMs: Date.now() - startMs
      };
    }

    const args = [
      "scan",
      "--json",
      "--quiet",
      "--metrics=off",
      "--disable-version-check",
      "--no-git-ignore",
      "--config",
      configRef,
      "."
    ];

    const res = await runner({
      command: executable,
      args,
      cwd: workspaceDir,
      timeoutMs,
      ...(rulesDir
        ? {
            offlineDataMounts: [{ source: rulesDir, target: "/rules" as const }]
          }
        : {})
    });

    if (res.notFound) {
      return {
        analyzer: "semgrep",
        status: "unavailable",
        findings: [],
        reason:
          "Docker is required to run the allow-listed Semgrep analyzer; the Docker runtime or configured command is unavailable.",
        durationMs: Date.now() - startMs
      };
    }

    if (res.timedOut) {
      return {
        analyzer: "semgrep",
        status: "error",
        findings: [],
        reason: `Semgrep timed out after ${timeoutMs}ms.`,
        durationMs: Date.now() - startMs
      };
    }

    if (res.exitCode === null) {
      return {
        analyzer: "semgrep",
        status: "error",
        findings: [],
        reason:
          res.errorMessage ?? "Semgrep failed to execute without an exit code.",
        durationMs: Date.now() - startMs
      };
    }

    if (res.exitCode !== null && res.exitCode > 1) {
      return {
        analyzer: "semgrep",
        status: "error",
        findings: [],
        reason: `Semgrep exited with code ${res.exitCode}: ${res.stderr.trim().slice(0, 200)}`,
        durationMs: Date.now() - startMs
      };
    }

    try {
      const findings = parseSemgrepOutput(res.stdout, workspaceDir);
      return {
        analyzer: "semgrep",
        status: "completed",
        findings,
        durationMs: Date.now() - startMs
      };
    } catch (error) {
      return {
        analyzer: "semgrep",
        status: "error",
        findings: [],
        reason: error instanceof Error ? error.message : String(error),
        durationMs: Date.now() - startMs
      };
    }
  });
}
