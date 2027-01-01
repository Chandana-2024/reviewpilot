import type { Finding } from "../types.js";

export type ExternalAnalyzerName =
  | "semgrep"
  | "gitleaks"
  | "npm-audit"
  | "osv-scanner";

export type AnalyzerStatusState =
  | "completed"
  | "skipped"
  | "unavailable"
  | "error";

export interface AnalyzerRunResult {
  analyzer: ExternalAnalyzerName;
  status: AnalyzerStatusState;
  findings: Finding[];
  reason?: string | undefined;
  durationMs: number;
  metadata?: Record<string, unknown> | undefined;
}

export type AllowedOfflineMountTarget = "/rules" | "/osv-db" | "/npm-cache";

export interface OfflineDataMount {
  /** Absolute host/runner path containing pre-fetched trusted rules or advisory DBs. */
  source: string;
  /** Fixed allow-listed read-only container target path. */
  target: AllowedOfflineMountTarget;
}

export interface CommandRunRequest {
  command: string;
  args: readonly string[];
  cwd: string;
  timeoutMs: number;
  maxBufferBytes?: number | undefined;
  /** Optional trusted read-only rule/advisory DB mounts (never writable). */
  offlineDataMounts?: readonly OfflineDataMount[] | undefined;
  /** Optional allow-listed non-secret container env overrides. */
  extraEnv?: Readonly<Record<string, string>> | undefined;
}

export interface CommandRunResponse {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  notFound: boolean;
  errorMessage?: string | undefined;
}

export type CommandRunner = (
  request: CommandRunRequest
) => Promise<CommandRunResponse>;
