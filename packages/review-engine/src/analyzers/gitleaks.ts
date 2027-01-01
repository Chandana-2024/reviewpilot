import { z } from "zod";
import type { Finding } from "../types.js";
import {
  defaultCommandRunner,
  normalizeToolPath,
  parseJsonSafely,
  withTempWorkspace
} from "./runner.js";
import type { AnalyzerRunResult, CommandRunner } from "./types.js";

const GitleaksFindingSchema = z.object({
  RuleID: z.string().min(1),
  Description: z.string().optional(),
  StartLine: z.number().int().positive().default(1),
  EndLine: z.number().int().positive().optional(),
  StartColumn: z.number().int().positive().default(1),
  EndColumn: z.number().int().positive().optional(),
  Match: z.string().optional(),
  Secret: z.string().optional(),
  File: z.string().min(1)
});

const GitleaksOutputSchema = z.array(GitleaksFindingSchema);

export interface GitleaksConfig {
  enabled?: boolean | undefined;
  executable?: string | undefined;
  timeoutMs?: number | undefined;
  runner?: CommandRunner | undefined;
}

function redactGitleaksEvidence(matchText?: string, secretText?: string): string {
  let evidence = (matchText ?? "").trim();
  if (secretText && secretText.length > 0 && evidence.includes(secretText)) {
    evidence = evidence.split(secretText).join("[REDACTED_SECRET]");
  }
  if (!evidence || evidence === secretText) {
    return "[REDACTED_SECRET]";
  }
  // Also scrub common token prefixes if Gitleaks omitted Secret or returned raw match.
  evidence = evidence
    .replace(/gsk_[A-Za-z0-9_-]{6,}/g, "[REDACTED_SECRET]")
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, "[REDACTED_SECRET]")
    .replace(/ghp_[A-Za-z0-9]{10,}/g, "[REDACTED_SECRET]")
    .replace(/AKIA[0-9A-Z]{16}/g, "[REDACTED_SECRET]");

  // If no redaction placeholder appeared yet, replace quoted/assigned literal values.
  if (!evidence.includes("[REDACTED_SECRET]")) {
    evidence = evidence.replace(
      /([:=]\s*)(['"])[^'"]{4,}\2/g,
      "$1$2[REDACTED_SECRET]$2"
    );
  }

  return evidence.slice(0, 240);
}

/**
 * Parse Gitleaks JSON output into findings with complete secret redaction.
 */
export function parseGitleaksOutput(
  rawStdout: string,
  workspaceDir: string
): Finding[] {
  const trimmed = rawStdout.trim();
  if (trimmed === "" || trimmed === "null") {
    return [];
  }

  const parsedJson = parseJsonSafely(trimmed);
  if (parsedJson === null) {
    throw new Error("Gitleaks returned invalid JSON output.");
  }

  const parsed = GitleaksOutputSchema.parse(parsedJson);
  return parsed.map((item) => {
    const filePath = normalizeToolPath(item.File, workspaceDir);
    const startLine = item.StartLine;
    const endLine = Math.max(startLine, item.EndLine ?? startLine);
    const startColumn = item.StartColumn;
    const endColumn =
      endLine === startLine
        ? Math.max(startColumn, item.EndColumn ?? startColumn)
        : item.EndColumn;
    const ruleId = `GITLEAKS-${item.RuleID}`;
    const description =
      item.Description?.trim() ||
      `Potential secret detected by Gitleaks rule "${item.RuleID}".`;
    const redactedEvidence = redactGitleaksEvidence(item.Match, item.Secret);

    return {
      id: `gitleaks:${item.RuleID}:${filePath}:${startLine}:${startColumn}`,
      filePath,
      ruleId,
      title: `Secret detected (${item.RuleID})`,
      severity: "High",
      confidence: 0.9,
      line: startLine,
      column: startColumn,
      startLine,
      endLine,
      startColumn,
      ...(endColumn !== undefined ? { endColumn } : {}),
      evidence: redactedEvidence,
      explanation: `${description} Secret value has been redacted.`,
      description: `${description} Secret value has been redacted.`,
      suggestion:
        "Revoke and rotate the exposed credential immediately, and store secrets in environment variables or a secret manager.",
      suggestedFix:
        "Remove the hardcoded credential and load it from a managed secret store at runtime.",
      source: "deterministic",
      category: "security",
      analyzer: "gitleaks"
    };
  });
}

/**
 * Execute Gitleaks in an isolated temporary workspace with `--no-git` and `--redact`.
 */
export async function runGitleaksAnalyzer(
  files: Readonly<Record<string, string>>,
  config?: GitleaksConfig
): Promise<AnalyzerRunResult> {
  const startMs = Date.now();

  if (config?.enabled === false) {
    return {
      analyzer: "gitleaks",
      status: "skipped",
      findings: [],
      reason: "Gitleaks analyzer disabled by configuration.",
      durationMs: Date.now() - startMs
    };
  }

  const runner = config?.runner ?? defaultCommandRunner;
  const executable = config?.executable ?? "gitleaks";
  const timeoutMs = Math.max(500, config?.timeoutMs ?? 15000);

  return withTempWorkspace(files, async (workspaceDir, writtenPaths) => {
    if (writtenPaths.length === 0) {
      return {
        analyzer: "gitleaks",
        status: "skipped",
        findings: [],
        reason: "No valid files to scan with Gitleaks.",
        durationMs: Date.now() - startMs
      };
    }

    const res = await runner({
      command: executable,
      args: [
        "detect",
        "--no-git",
        "--source",
        workspaceDir,
        "--report-format",
        "json",
        "--report-path",
        "-",
        "--redact",
        "--exit-code",
        "0"
      ],
      cwd: workspaceDir,
      timeoutMs
    });

    if (res.notFound) {
      return {
        analyzer: "gitleaks",
        status: "unavailable",
        findings: [],
        reason:
          "Docker is required to run the allow-listed Gitleaks analyzer; the Docker runtime or configured command is unavailable.",
        durationMs: Date.now() - startMs
      };
    }

    if (res.timedOut) {
      return {
        analyzer: "gitleaks",
        status: "error",
        findings: [],
        reason: `Gitleaks timed out after ${timeoutMs}ms.`,
        durationMs: Date.now() - startMs
      };
    }

    if (res.exitCode === null) {
      return {
        analyzer: "gitleaks",
        status: "error",
        findings: [],
        reason:
          res.errorMessage ??
          "Gitleaks failed to execute without an exit code.",
        durationMs: Date.now() - startMs
      };
    }

    // Gitleaks commonly returns exitCode 0 (no leaks or --exit-code 0) or 1 (leaks found).
    if (res.exitCode !== null && res.exitCode > 1) {
      return {
        analyzer: "gitleaks",
        status: "error",
        findings: [],
        reason: `Gitleaks exited with code ${res.exitCode}: ${res.stderr.trim().slice(0, 200)}`,
        durationMs: Date.now() - startMs
      };
    }

    try {
      const findings = parseGitleaksOutput(res.stdout, workspaceDir);
      return {
        analyzer: "gitleaks",
        status: "completed",
        findings,
        durationMs: Date.now() - startMs
      };
    } catch (error) {
      return {
        analyzer: "gitleaks",
        status: "error",
        findings: [],
        reason: error instanceof Error ? error.message : String(error),
        durationMs: Date.now() - startMs
      };
    }
  });
}
