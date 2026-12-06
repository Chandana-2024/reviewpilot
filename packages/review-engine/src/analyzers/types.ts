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

export interface CommandRunRequest {
  command: string;
  args: readonly string[];
  cwd: string;
  timeoutMs: number;
  maxBufferBytes?: number | undefined;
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
