import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import ts from "typescript";
import {
  evaluatePathFilter,
  isUnsafeRepoPath,
  normalizeRepoPath
} from "../diff/filter.js";
import type { Finding } from "../types.js";

const VIRTUAL_ROOT = "/repo";
const TS_EXTENSION_REGEX = /\.(?:[cm]?tsx?|[cm]?jsx?)$/i;
const require = createRequire(import.meta.url);

let cachedTsLibDir: string | null = null;
const libFileCache = new Map<string, string>();
const libSourceFileCache = new Map<string, ts.SourceFile>();

function getTypeScriptLibDir(): string {
  if (!cachedTsLibDir) {
    cachedTsLibDir = path.dirname(require.resolve("typescript/lib/lib.d.ts"));
  }
  return cachedTsLibDir;
}

function readSafeTsLibFile(fileName: string): string | undefined {
  const baseName = path.basename(fileName);
  if (!/^lib(?:\.[a-z0-9-]+)*\.d\.ts$/i.test(baseName)) {
    return undefined;
  }

  const cached = libFileCache.get(baseName);
  if (cached !== undefined) {
    return cached;
  }

  const libDir = getTypeScriptLibDir();
  const resolved = path.resolve(libDir, baseName);
  if (!resolved.startsWith(libDir + path.sep) && resolved !== libDir) {
    return undefined;
  }

  try {
    if (fs.existsSync(resolved)) {
      const content = fs.readFileSync(resolved, "utf8");
      libFileCache.set(baseName, content);
      return content;
    }
  } catch {
    return undefined;
  }

  return undefined;
}

function toVirtualPath(repoPath: string): string {
  return `${VIRTUAL_ROOT}/${normalizeRepoPath(repoPath)}`;
}

function fromVirtualPath(virtualPath: string): string {
  const normalized = virtualPath.replace(/\\/g, "/");
  if (normalized.startsWith(`${VIRTUAL_ROOT}/`)) {
    return normalized.slice(VIRTUAL_ROOT.length + 1);
  }
  return normalized.replace(/^\/+/, "");
}

export interface TypeScriptDiagnosticsConfig {
  enabled?: boolean | undefined;
  /** Maximum diagnostics emitted (default: 50). */
  maxDiagnostics?: number | undefined;
  /** Soft wall-clock budget in ms (default: 15000). */
  timeoutMs?: number | undefined;
  /** Maximum files loaded into the program (default: 200). */
  maxFiles?: number | undefined;
  /** Additional ignore patterns passed to the file filter. */
  ignorePatterns?: readonly string[] | undefined;
}

export type TypeScriptIncompleteReason =
  | "tsconfig-missing"
  | "tsconfig-invalid"
  | "timeout"
  | "external-modules-skipped"
  | "diagnostics-capped";

export interface TypeScriptDiagnosticsResult {
  status: "completed" | "skipped" | "error";
  tsconfigPath: string | null;
  tsconfigStatus: "found" | "missing" | "invalid";
  findings: Finding[];
  /** Actual total count of semantic Error diagnostics encountered (not capped by maxDiagnostics). */
  errorCount: number;
  /** Number of TS2307 unresolved external module diagnostics skipped due to absent node_modules. */
  skippedExternalModuleCount: number;
  /** Number of diagnostics omitted because maxDiagnostics was reached. */
  cappedDiagnosticsCount: number;
  /** True when diagnostics stopped early due to timeout or maxDiagnostics cap. */
  diagnosticsTruncated: boolean;
  /** True only when a complete project type check ran with valid tsconfig, no timeout, no skipped external modules, and no truncation. */
  fullTypeCheck: boolean;
  /** Explicit reasons why fullTypeCheck is false. */
  incompleteReasons: TypeScriptIncompleteReason[];
  timedOut: boolean;
  durationMs: number;
  limitations: string[];
  reason?: string | undefined;
}

function discoverTsConfig(
  virtualFiles: ReadonlyMap<string, string>,
  targetFiles?: readonly string[]
): { path: string | null; content: string | null } {
  const candidates: string[] = [];

  if (targetFiles && targetFiles.length > 0) {
    for (const target of targetFiles) {
      const parts = normalizeRepoPath(target).split("/");
      parts.pop();
      while (parts.length > 0) {
        candidates.push(`${parts.join("/")}/tsconfig.json`);
        parts.pop();
      }
    }
  }
  candidates.push("tsconfig.json");

  for (const candidate of candidates) {
    const vPath = toVirtualPath(candidate);
    const content = virtualFiles.get(vPath);
    if (content !== undefined) {
      return { path: candidate, content };
    }
  }

  return { path: null, content: null };
}

/**
 * Run isolated, read-only TypeScript semantic type checking over supplied repository files.
 * Never executes npm scripts, never loads untrusted compiler plugins, and never reads
 * arbitrary host filesystem paths.
 */
export function runTypeScriptDiagnostics(params: {
  files: Readonly<Record<string, string>>;
  targetFiles?: readonly string[] | undefined;
  config?: TypeScriptDiagnosticsConfig | undefined;
}): TypeScriptDiagnosticsResult {
  const startMs = Date.now();
  const enabled = params.config?.enabled ?? true;
  const maxDiagnostics = Math.max(1, params.config?.maxDiagnostics ?? 50);
  const timeoutMs = Math.max(100, params.config?.timeoutMs ?? 15000);
  const maxFiles = Math.max(1, params.config?.maxFiles ?? 200);
  const limitations: string[] = [];

  if (!enabled) {
    return {
      status: "skipped",
      tsconfigPath: null,
      tsconfigStatus: "missing",
      findings: [],
      errorCount: 0,
      skippedExternalModuleCount: 0,
      cappedDiagnosticsCount: 0,
      diagnosticsTruncated: false,
      fullTypeCheck: false,
      incompleteReasons: [],
      timedOut: false,
      durationMs: Date.now() - startMs,
      limitations: [],
      reason: "TypeScript project diagnostics disabled by configuration."
    };
  }

  // Load safe virtual files from the supplied snapshot.
  const virtualFiles = new Map<string, string>();
  const sourceFilePaths: string[] = [];

  for (const [rawPath, content] of Object.entries(params.files)) {
    if (isUnsafeRepoPath(rawPath).unsafe) {
      continue;
    }
    const normalized = normalizeRepoPath(rawPath);
    if (normalized.endsWith("tsconfig.json")) {
      virtualFiles.set(toVirtualPath(normalized), content);
      continue;
    }

    const decision = evaluatePathFilter(normalized, {
      ignorePatterns: params.config?.ignorePatterns,
      skipGeneratedDeclarations: false
    });
    if (!decision.included) {
      continue;
    }

    if (TS_EXTENSION_REGEX.test(decision.normalizedPath)) {
      if (sourceFilePaths.length < maxFiles) {
        const vPath = toVirtualPath(decision.normalizedPath);
        virtualFiles.set(vPath, content);
        sourceFilePaths.push(vPath);
      }
    }
  }

  if (sourceFilePaths.length === 0) {
    return {
      status: "skipped",
      tsconfigPath: null,
      tsconfigStatus: "missing",
      findings: [],
      errorCount: 0,
      skippedExternalModuleCount: 0,
      cappedDiagnosticsCount: 0,
      diagnosticsTruncated: false,
      fullTypeCheck: false,
      incompleteReasons: [],
      timedOut: false,
      durationMs: Date.now() - startMs,
      limitations: [],
      reason: "No TypeScript or JavaScript files to type-check."
    };
  }

  const discovered = discoverTsConfig(virtualFiles, params.targetFiles);
  let tsconfigStatus: "found" | "missing" | "invalid" = "missing";
  let compilerOptions: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    jsx: ts.JsxEmit.ReactJSX,
    strict: true,
    noEmit: true,
    allowJs: true,
    skipLibCheck: true
  };

  if (discovered.path && discovered.content !== null) {
    const parsed = ts.parseConfigFileTextToJson(
      discovered.path,
      discovered.content
    );
    if (parsed.error || typeof parsed.config !== "object" || parsed.config === null) {
      tsconfigStatus = "invalid";
      limitations.push(
        `Invalid ${discovered.path}; fell back to default strict TypeScript options.`
      );
    } else {
      tsconfigStatus = "found";
      const rawOptions = {
        ...((parsed.config as Record<string, unknown>).compilerOptions as
          | Record<string, unknown>
          | undefined)
      };
      // Security: never load arbitrary compiler plugins from untrusted repos.
      if ("plugins" in rawOptions) {
        delete rawOptions.plugins;
        limitations.push(
          "Stripped compilerOptions.plugins from tsconfig for isolated security."
        );
      }

      const converted = ts.convertCompilerOptionsFromJson(
        rawOptions,
        VIRTUAL_ROOT
      );
      if (converted.errors.length > 0) {
        tsconfigStatus = "invalid";
        limitations.push(
          `Found issues parsing compilerOptions in ${discovered.path}; applied valid subset with safe defaults.`
        );
      }
      compilerOptions = {
        ...compilerOptions,
        ...converted.options,
        noEmit: true,
        skipLibCheck: true
      };
    }
  } else {
    limitations.push(
      "No tsconfig.json found in repository snapshot; used default strict TypeScript options."
    );
  }

  const host: ts.CompilerHost = {
    getSourceFile(fileName, languageVersion) {
      const normalized = fileName.replace(/\\/g, "/");
      const virtualContent = virtualFiles.get(normalized);
      if (virtualContent !== undefined) {
        return ts.createSourceFile(normalized, virtualContent, languageVersion);
      }
      const baseName = path.basename(normalized);
      const cacheKey = `${baseName}:${languageVersion}`;
      const cachedSf = libSourceFileCache.get(cacheKey);
      if (cachedSf) {
        return cachedSf;
      }
      const libContent = readSafeTsLibFile(normalized);
      if (libContent !== undefined) {
        const sf = ts.createSourceFile(normalized, libContent, languageVersion);
        libSourceFileCache.set(cacheKey, sf);
        return sf;
      }
      return undefined;
    },
    getDefaultLibFileName(options) {
      return path.basename(ts.getDefaultLibFilePath(options));
    },
    writeFile() {
      // Read-only: no emit allowed.
    },
    getCurrentDirectory() {
      return VIRTUAL_ROOT;
    },
    getCanonicalFileName(fileName) {
      return fileName.replace(/\\/g, "/");
    },
    useCaseSensitiveFileNames() {
      return true;
    },
    getNewLine() {
      return "\n";
    },
    fileExists(fileName) {
      const normalized = fileName.replace(/\\/g, "/");
      if (virtualFiles.has(normalized)) return true;
      return readSafeTsLibFile(normalized) !== undefined;
    },
    readFile(fileName) {
      const normalized = fileName.replace(/\\/g, "/");
      return (
        virtualFiles.get(normalized) ?? readSafeTsLibFile(normalized)
      );
    },
    directoryExists(dirName) {
      const normalized = dirName.replace(/\\/g, "/").replace(/\/+$/, "");
      if (normalized === VIRTUAL_ROOT) return true;
      for (const vPath of virtualFiles.keys()) {
        if (vPath.startsWith(`${normalized}/`)) return true;
      }
      return false;
    },
    getDirectories() {
      return [];
    }
  };

  try {
    const program = ts.createProgram(sourceFilePaths, compilerOptions, host);
    const targetVirtualSet =
      params.targetFiles && params.targetFiles.length > 0
        ? new Set(params.targetFiles.map((f) => toVirtualPath(f)))
        : null;

    const findings: Finding[] = [];
    const seenIds = new Set<string>();
    let timedOut = false;
    let errorCount = 0;
    let skippedExternalModuleCount = 0;
    let cappedDiagnosticsCount = 0;
    let checkedSourceCount = 0;

    for (const vPath of sourceFilePaths) {
      if (targetVirtualSet && !targetVirtualSet.has(vPath)) {
        continue;
      }
      if (checkedSourceCount > 0 && Date.now() - startMs > timeoutMs) {
        timedOut = true;
        limitations.push(
          `TypeScript diagnostics stopped after exceeding timeout (${timeoutMs}ms).`
        );
        break;
      }
      checkedSourceCount += 1;

      const sf = program.getSourceFile(vPath);
      if (!sf) continue;

      // Only collect semantic diagnostics here; syntax errors are already covered by TS-SYNTAX.
      const semanticDiags = program.getSemanticDiagnostics(sf);
      for (const diag of semanticDiags) {
        if (diag.code === 2307) {
          const msg = ts.flattenDiagnosticMessageText(diag.messageText, " ");
          if (!msg.includes("'.")) {
            skippedExternalModuleCount += 1;
            limitations.push(
              `Skipped unresolved external module diagnostic in ${fromVirtualPath(vPath)}: ${msg}`
            );
            continue;
          }
        }

        if (diag.category === ts.DiagnosticCategory.Error) {
          errorCount += 1;
        }
        if (
          diag.category !== ts.DiagnosticCategory.Error &&
          diag.category !== ts.DiagnosticCategory.Warning
        ) {
          continue;
        }

        if (findings.length >= maxDiagnostics) {
          cappedDiagnosticsCount += 1;
          continue;
        }

        const start = diag.start ?? 0;
        const end = start + (diag.length ?? 0);
        const startPos = ts.getLineAndCharacterOfPosition(sf, start);
        const endPos = ts.getLineAndCharacterOfPosition(sf, end);

        const repoPath = fromVirtualPath(vPath);
        const line = startPos.line + 1;
        const column = startPos.character + 1;
        const endLine = Math.max(line, endPos.line + 1);
        const endColumn =
          endLine === line
            ? Math.max(column, endPos.character + 1)
            : endPos.character + 1;

        const sourceLine = sf.getFullText().split(/\r?\n/)[line - 1] ?? "";
        const messageText = ts.flattenDiagnosticMessageText(
          diag.messageText,
          " "
        );

        const ruleId = `TS-TYPE-${diag.code}`;
        const id = `${ruleId}:${repoPath}:${line}:${column}`;
        if (seenIds.has(id)) continue;
        seenIds.add(id);

        findings.push({
          id,
          filePath: repoPath,
          ruleId,
          title: `TypeScript type error (TS${diag.code})`,
          severity:
            diag.category === ts.DiagnosticCategory.Error ? "High" : "Medium",
          confidence: 0.95,
          line,
          column,
          startLine: line,
          endLine,
          startColumn: column,
          endColumn,
          evidence: sourceLine.trim().slice(0, 240) || messageText.slice(0, 240),
          explanation: messageText,
          description: messageText,
          suggestion:
            "Resolve the TypeScript type mismatch or missing symbol definition and verify with tsc --noEmit.",
          suggestedFix:
            "Align the variable, parameter, or return types with the expected TypeScript contract.",
          source: "deterministic",
          category: "type-safety",
          analyzer: "typescript"
        });
      }
    }

    if (cappedDiagnosticsCount > 0) {
      limitations.push(
        `TypeScript diagnostics capped at ${maxDiagnostics} finding(s) (${cappedDiagnosticsCount} additional diagnostic(s) omitted).`
      );
    }

    if (!timedOut && Date.now() - startMs > timeoutMs) {
      timedOut = true;
      limitations.push(
        `TypeScript diagnostics exceeded the soft time budget (${timeoutMs}ms) while checking a source file.`
      );
    }

    const incompleteReasons: TypeScriptIncompleteReason[] = [];
    if (tsconfigStatus === "missing") {
      incompleteReasons.push("tsconfig-missing");
    } else if (tsconfigStatus === "invalid") {
      incompleteReasons.push("tsconfig-invalid");
    }
    if (timedOut) {
      incompleteReasons.push("timeout");
    }
    if (skippedExternalModuleCount > 0) {
      incompleteReasons.push("external-modules-skipped");
    }
    if (cappedDiagnosticsCount > 0) {
      incompleteReasons.push("diagnostics-capped");
    }

    const diagnosticsTruncated = timedOut || cappedDiagnosticsCount > 0;
    const fullTypeCheck = incompleteReasons.length === 0;

    return {
      status: "completed",
      tsconfigPath: discovered.path,
      tsconfigStatus,
      findings,
      errorCount,
      skippedExternalModuleCount,
      cappedDiagnosticsCount,
      diagnosticsTruncated,
      fullTypeCheck,
      incompleteReasons,
      timedOut,
      durationMs: Date.now() - startMs,
      limitations
    };
  } catch (error) {
    return {
      status: "error",
      tsconfigPath: discovered.path,
      tsconfigStatus,
      findings: [],
      errorCount: 0,
      skippedExternalModuleCount: 0,
      cappedDiagnosticsCount: 0,
      diagnosticsTruncated: false,
      fullTypeCheck: false,
      incompleteReasons: [],
      timedOut: false,
      durationMs: Date.now() - startMs,
      limitations,
      reason: error instanceof Error ? error.message : String(error)
    };
  }
}
