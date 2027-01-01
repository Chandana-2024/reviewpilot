import { z } from "zod";
import type { Finding, Severity } from "../types.js";
import {
  defaultCommandRunner,
  parseJsonSafely,
  withTempWorkspace
} from "./runner.js";
import type { AnalyzerRunResult, CommandRunner } from "./types.js";

const NpmAuditViaObjectSchema = z.object({
  source: z.number().optional(),
  name: z.string().optional(),
  title: z.string().optional(),
  url: z.string().optional(),
  severity: z.string().optional(),
  range: z.string().optional()
});

const NpmAuditVulnerabilitySchema = z.object({
  name: z.string().min(1),
  severity: z.string().default("moderate"),
  isDirect: z.boolean().optional(),
  via: z
    .array(z.union([z.string(), NpmAuditViaObjectSchema]))
    .default([]),
  range: z.string().optional(),
  fixAvailable: z
    .union([
      z.boolean(),
      z.object({
        name: z.string().optional(),
        version: z.string().optional(),
        isSemVerMajor: z.boolean().optional()
      })
    ])
    .optional()
});

const NpmAuditOutputSchema = z.object({
  vulnerabilities: z.record(z.string(), NpmAuditVulnerabilitySchema).optional(),
  error: z
    .object({
      code: z.string().optional(),
      summary: z.string().optional()
    })
    .optional()
});

export interface NpmAuditConfig {
  enabled?: boolean | undefined;
  executable?: string | undefined;
  timeoutMs?: number | undefined;
  offline?: boolean | undefined;
  /** Absolute host/runner directory containing a pre-fetched npm cache/advisory store (mounted read-only at /npm-cache). */
  offlineCacheDir?: string | undefined;
  runner?: CommandRunner | undefined;
}

function normalizeNpmSeverity(raw: string): Severity {
  switch (raw.trim().toLowerCase()) {
    case "critical":
      return "Critical";
    case "high":
      return "High";
    case "moderate":
    case "medium":
      return "Medium";
    case "low":
      return "Low";
    default:
      return "Info";
  }
}

function extractGhsaOrCve(url?: string, title?: string): string | null {
  const combined = `${url ?? ""} ${title ?? ""}`;
  const ghsa = /GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}/i.exec(combined);
  if (ghsa) return ghsa[0].toUpperCase();
  const cve = /CVE-\d{4}-\d{4,}/i.exec(combined);
  if (cve) return cve[0].toUpperCase();
  return null;
}

function formatRemediation(
  pkgName: string,
  fixAvailable: z.infer<typeof NpmAuditVulnerabilitySchema>["fixAvailable"]
): string {
  if (fixAvailable === true) {
    return `Run npm audit fix or upgrade "${pkgName}" to a patched version.`;
  }
  if (typeof fixAvailable === "object" && fixAvailable !== null) {
    const targetName = fixAvailable.name ?? pkgName;
    const targetVer = fixAvailable.version ? `@${fixAvailable.version}` : "";
    const majorNote = fixAvailable.isSemVerMajor
      ? " (breaking major upgrade)"
      : "";
    return `Upgrade ${targetName}${targetVer}${majorNote} to remediate this vulnerability.`;
  }
  return `No automatic fix reported for "${pkgName}". Review transitive dependencies or replace the affected package.`;
}

/**
 * Parse `npm audit --json` output into normalized ReviewPilot findings.
 */
export function parseNpmAuditOutput(
  rawStdout: string,
  lockfilePath = "package-lock.json"
): Finding[] {
  const parsedJson = parseJsonSafely(rawStdout);
  if (parsedJson === null) {
    throw new Error("npm audit returned invalid or empty JSON output.");
  }

  const parsed = NpmAuditOutputSchema.parse(parsedJson);
  if (parsed.error && !parsed.vulnerabilities) {
    throw new Error(
      parsed.error.summary ?? parsed.error.code ?? "npm audit reported an error."
    );
  }

  const findings: Finding[] = [];
  const entries = Object.entries(parsed.vulnerabilities ?? {});

  for (const [pkgKey, vuln] of entries) {
    const directViaObjects = vuln.via.filter(
      (v): v is z.infer<typeof NpmAuditViaObjectSchema> =>
        typeof v === "object" && v !== null
    );

    const primaryAdvisory = directViaObjects[0];
    const advisoryId = extractGhsaOrCve(
      primaryAdvisory?.url,
      primaryAdvisory?.title
    );
    const titleSuffix = primaryAdvisory?.title
      ? `: ${primaryAdvisory.title}`
      : "";
    const severity = normalizeNpmSeverity(vuln.severity);
    const suggestion = formatRemediation(vuln.name || pkgKey, vuln.fixAvailable);

    const ruleId = advisoryId
      ? `NPM-AUDIT-${advisoryId}`
      : `NPM-AUDIT-${vuln.name || pkgKey}`;

    const rangeText = vuln.range ? ` (affected range: ${vuln.range})` : "";
    const explanation =
      `Dependency "${vuln.name || pkgKey}" has a ${vuln.severity} vulnerability${rangeText}.` +
      (primaryAdvisory?.title ? ` Advisory: ${primaryAdvisory.title}.` : "") +
      (primaryAdvisory?.url ? ` Reference: ${primaryAdvisory.url}` : "");

    findings.push({
      id: `npm-audit:${vuln.name || pkgKey}:${advisoryId ?? vuln.severity}`,
      filePath: lockfilePath,
      ruleId,
      title: `Vulnerable dependency ${vuln.name || pkgKey}${titleSuffix}`,
      severity,
      confidence: 0.9,
      line: 1,
      column: 1,
      startLine: 1,
      endLine: 1,
      startColumn: 1,
      evidence: `${vuln.name || pkgKey}${vuln.range ? `@${vuln.range}` : ""}`,
      explanation,
      description: explanation,
      suggestion,
      suggestedFix: suggestion,
      source: "deterministic",
      category: "security",
      analyzer: "npm-audit"
    });
  }

  return findings;
}

/**
 * Run `npm audit --json --ignore-scripts` inside an isolated temp directory containing
 * ONLY package.json and package-lock.json (never .npmrc or private registry credentials).
 */
export async function runNpmAuditAnalyzer(
  files: Readonly<Record<string, string>>,
  config?: NpmAuditConfig
): Promise<AnalyzerRunResult> {
  const startMs = Date.now();

  if (config?.enabled === false) {
    return {
      analyzer: "npm-audit",
      status: "skipped",
      findings: [],
      reason: "npm audit analyzer disabled by configuration.",
      durationMs: Date.now() - startMs
    };
  }

  const pkgJsonEntry = Object.entries(files).find(
    ([p]) => p.replace(/\\/g, "/") === "package.json"
  );
  const lockEntry = Object.entries(files).find(([p]) => {
    const norm = p.replace(/\\/g, "/");
    return norm === "package-lock.json" || norm === "npm-shrinkwrap.json";
  });

  if (!pkgJsonEntry || !lockEntry) {
    return {
      analyzer: "npm-audit",
      status: "skipped",
      findings: [],
      reason:
        "Both package.json and package-lock.json are required for npm audit.",
      durationMs: Date.now() - startMs
    };
  }

  const runner = config?.runner ?? defaultCommandRunner;
  const executable =
    config?.executable ?? (process.platform === "win32" ? "npm.cmd" : "npm");
  const timeoutMs = Math.max(500, config?.timeoutMs ?? 15000);
  const offlineCacheDir = config?.offlineCacheDir?.trim() || undefined;
  const offline = config?.offline ?? true;

  if (!config?.runner && !offlineCacheDir) {
    return {
      analyzer: "npm-audit",
      status: "unavailable",
      findings: [],
      reason:
        "npm audit runs with --network none and requires a pre-fetched offline cache directory via REVIEW_NPM_CACHE_DIR.",
      durationMs: Date.now() - startMs
    };
  }

  // Copy ONLY manifest & lockfile so no .npmrc credentials or code files are exposed.
  const isolatedFiles: Record<string, string> = {
    [pkgJsonEntry[0]]: pkgJsonEntry[1],
    [lockEntry[0]]: lockEntry[1]
  };

  return withTempWorkspace(isolatedFiles, async (workspaceDir) => {
    const args = ["audit", "--json", "--ignore-scripts"];
    if (offline) {
      args.push("--offline");
    }

    const res = await runner({
      command: executable,
      args,
      cwd: workspaceDir,
      timeoutMs,
      ...(offlineCacheDir
        ? {
            offlineDataMounts: [
              { source: offlineCacheDir, target: "/npm-cache" as const }
            ],
            extraEnv: {
              NPM_CONFIG_CACHE: "/npm-cache"
            }
          }
        : {})
    });

    if (res.notFound) {
      return {
        analyzer: "npm-audit",
        status: "unavailable",
        findings: [],
        reason:
          "Docker is required to run the allow-listed npm audit analyzer; the Docker runtime or configured command is unavailable.",
        durationMs: Date.now() - startMs
      };
    }

    if (res.timedOut) {
      return {
        analyzer: "npm-audit",
        status: "error",
        findings: [],
        reason: `npm audit timed out after ${timeoutMs}ms.`,
        durationMs: Date.now() - startMs
      };
    }

    if (res.exitCode === null) {
      return {
        analyzer: "npm-audit",
        status: "error",
        findings: [],
        reason:
          res.errorMessage ??
          "npm audit failed to execute without an exit code.",
        durationMs: Date.now() - startMs
      };
    }

    try {
      const findings = parseNpmAuditOutput(res.stdout, lockEntry[0]);
      return {
        analyzer: "npm-audit",
        status: "completed",
        findings,
        durationMs: Date.now() - startMs
      };
    } catch (error) {
      return {
        analyzer: "npm-audit",
        status: "error",
        findings: [],
        reason: error instanceof Error ? error.message : String(error),
        durationMs: Date.now() - startMs
      };
    }
  });
}
