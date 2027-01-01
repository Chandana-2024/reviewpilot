import { z } from "zod";
import type { Finding, Severity } from "../types.js";
import {
  defaultCommandRunner,
  normalizeToolPath,
  parseJsonSafely,
  withTempWorkspace
} from "./runner.js";
import type { AnalyzerRunResult, CommandRunner } from "./types.js";

const OsvVulnerabilitySchema = z.object({
  id: z.string().min(1),
  summary: z.string().optional(),
  details: z.string().optional(),
  aliases: z.array(z.string()).default([]),
  severity: z
    .array(
      z.object({
        type: z.string().optional(),
        score: z.string().optional()
      })
    )
    .optional(),
  database_specific: z
    .object({
      severity: z.string().optional()
    })
    .optional()
});

const OsvPackageEntrySchema = z.object({
  package: z.object({
    name: z.string().min(1),
    version: z.string().optional(),
    ecosystem: z.string().optional()
  }),
  vulnerabilities: z.array(OsvVulnerabilitySchema).default([])
});

const OsvOutputSchema = z.object({
  results: z
    .array(
      z.object({
        source: z
          .object({
            path: z.string().optional(),
            type: z.string().optional()
          })
          .optional(),
        packages: z.array(OsvPackageEntrySchema).default([])
      })
    )
    .default([])
});

export interface OsvScannerConfig {
  enabled?: boolean | undefined;
  executable?: string | undefined;
  timeoutMs?: number | undefined;
  offline?: boolean | undefined;
  /** Absolute host/runner directory containing a pre-fetched OSV advisory DB (mounted read-only at /osv-db). */
  offlineDbDir?: string | undefined;
  runner?: CommandRunner | undefined;
}

function normalizeOsvSeverity(
  vuln: z.infer<typeof OsvVulnerabilitySchema>
): Severity {
  const dbSev = vuln.database_specific?.severity?.trim().toUpperCase();
  switch (dbSev) {
    case "CRITICAL":
      return "Critical";
    case "HIGH":
      return "High";
    case "MODERATE":
    case "MEDIUM":
      return "Medium";
    case "LOW":
      return "Low";
    default:
      break;
  }

  // Fallback: inspect numeric CVSS score if present.
  const cvssText = vuln.severity?.[0]?.score;
  if (cvssText) {
    const scoreNum = Number(cvssText);
    if (Number.isFinite(scoreNum)) {
      if (scoreNum >= 9.0) return "Critical";
      if (scoreNum >= 7.0) return "High";
      if (scoreNum >= 4.0) return "Medium";
      return "Low";
    }
  }

  return "Medium";
}

/**
 * Parse OSV-Scanner JSON output into normalized ReviewPilot findings.
 */
export function parseOsvScannerOutput(
  rawStdout: string,
  workspaceDir: string
): Finding[] {
  const parsedJson = parseJsonSafely(rawStdout);
  if (parsedJson === null) {
    throw new Error("osv-scanner returned invalid or empty JSON output.");
  }

  const parsed = OsvOutputSchema.parse(parsedJson);
  const findings: Finding[] = [];

  for (const result of parsed.results) {
    const sourcePath = result.source?.path
      ? normalizeToolPath(result.source.path, workspaceDir)
      : "package-lock.json";

    for (const pkgEntry of result.packages) {
      const pkgName = pkgEntry.package.name;
      const pkgVersion = pkgEntry.package.version;

      for (const vuln of pkgEntry.vulnerabilities) {
        const allIds = [vuln.id, ...vuln.aliases];
        const canonicalAlias =
          allIds.find((a) => /^GHSA-/i.test(a)) ??
          allIds.find((a) => /^CVE-/i.test(a)) ??
          vuln.id;
        const severity = normalizeOsvSeverity(vuln);
        const summary =
          vuln.summary?.trim() ||
          vuln.details?.trim().slice(0, 300) ||
          `Open-source vulnerability ${vuln.id} affects ${pkgName}.`;

        const aliasNote =
          vuln.aliases.length > 0
            ? ` (${vuln.id}; Aliases: ${vuln.aliases.join(", ")})`
            : ` (${vuln.id})`;

        findings.push({
          id: `osv:${pkgName}:${vuln.id}`,
          filePath: sourcePath,
          ruleId: `OSV-${canonicalAlias.toUpperCase()}`,
          title: `Vulnerable dependency ${pkgName}: ${vuln.id}`,
          severity,
          confidence: 0.92,
          line: 1,
          column: 1,
          startLine: 1,
          endLine: 1,
          startColumn: 1,
          evidence: `${pkgName}${pkgVersion ? `@${pkgVersion}` : ""}`,
          explanation: `${summary}${aliasNote}`,
          description: `${summary}${aliasNote}`,
          suggestion: `Upgrade "${pkgName}" to a version that patches ${canonicalAlias}.`,
          suggestedFix: `Update "${pkgName}" in your manifest/lockfile to a non-vulnerable release.`,
          source: "deterministic",
          category: "security",
          analyzer: "osv-scanner"
        });
      }
    }
  }

  return findings;
}

const LOCKFILE_NAMES = new Set([
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "npm-shrinkwrap.json"
]);

/**
 * Execute OSV-Scanner against lockfiles in an isolated temporary workspace.
 */
export async function runOsvScannerAnalyzer(
  files: Readonly<Record<string, string>>,
  config?: OsvScannerConfig
): Promise<AnalyzerRunResult> {
  const startMs = Date.now();

  if (config?.enabled === false) {
    return {
      analyzer: "osv-scanner",
      status: "skipped",
      findings: [],
      reason: "OSV-Scanner disabled by configuration.",
      durationMs: Date.now() - startMs
    };
  }

  const lockEntries = Object.entries(files).filter(([p]) =>
    LOCKFILE_NAMES.has(p.replace(/\\/g, "/").split("/").pop() ?? "")
  );

  if (lockEntries.length === 0) {
    return {
      analyzer: "osv-scanner",
      status: "skipped",
      findings: [],
      reason: "No supported lockfile found in repository snapshot for OSV-Scanner.",
      durationMs: Date.now() - startMs
    };
  }

  const runner = config?.runner ?? defaultCommandRunner;
  const executable = config?.executable ?? "osv-scanner";
  const timeoutMs = Math.max(500, config?.timeoutMs ?? 15000);
  const offlineDbDir = config?.offlineDbDir?.trim() || undefined;
  const offline = config?.offline ?? true;

  if (!config?.runner && !offlineDbDir) {
    return {
      analyzer: "osv-scanner",
      status: "unavailable",
      findings: [],
      reason:
        "OSV-Scanner runs with --network none and requires a pre-fetched offline advisory DB directory via REVIEW_OSV_DB_DIR.",
      durationMs: Date.now() - startMs
    };
  }

  const isolatedFiles = Object.fromEntries(lockEntries);

  return withTempWorkspace(isolatedFiles, async (workspaceDir) => {
    const args = ["scan", "--format", "json"];
    if (offline) {
      args.push("--offline");
      if (offlineDbDir) {
        args.push("--offline-vulnerabilities");
      }
    }
    args.push("--recursive", ".");

    const res = await runner({
      command: executable,
      args,
      cwd: workspaceDir,
      timeoutMs,
      ...(offlineDbDir
        ? {
            offlineDataMounts: [
              { source: offlineDbDir, target: "/osv-db" as const }
            ],
            extraEnv: {
              OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY: "/osv-db"
            }
          }
        : {})
    });

    if (res.notFound) {
      return {
        analyzer: "osv-scanner",
        status: "unavailable",
        findings: [],
        reason:
          "Docker is required to run the allow-listed OSV-Scanner analyzer; the Docker runtime or configured command is unavailable.",
        durationMs: Date.now() - startMs
      };
    }

    if (res.timedOut) {
      return {
        analyzer: "osv-scanner",
        status: "error",
        findings: [],
        reason: `OSV-Scanner timed out after ${timeoutMs}ms.`,
        durationMs: Date.now() - startMs
      };
    }

    if (res.exitCode === null) {
      return {
        analyzer: "osv-scanner",
        status: "error",
        findings: [],
        reason:
          res.errorMessage ??
          "OSV-Scanner failed to execute without an exit code.",
        durationMs: Date.now() - startMs
      };
    }

    // OSV-Scanner exits with 1 when vulnerabilities are found.
    if (res.exitCode !== null && res.exitCode > 1) {
      return {
        analyzer: "osv-scanner",
        status: "error",
        findings: [],
        reason: `OSV-Scanner exited with code ${res.exitCode}: ${res.stderr.trim().slice(0, 200)}`,
        durationMs: Date.now() - startMs
      };
    }

    try {
      const findings = parseOsvScannerOutput(res.stdout, workspaceDir);
      return {
        analyzer: "osv-scanner",
        status: "completed",
        findings,
        durationMs: Date.now() - startMs
      };
    } catch (error) {
      return {
        analyzer: "osv-scanner",
        status: "error",
        findings: [],
        reason: error instanceof Error ? error.message : String(error),
        durationMs: Date.now() - startMs
      };
    }
  });
}
