import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { isUnsafeRepoPath, normalizeRepoPath } from "../diff/filter.js";
import type {
  CommandRunner,
  CommandRunRequest,
  CommandRunResponse
} from "./types.js";

const DEFAULT_MAX_BUFFER_BYTES = 4 * 1024 * 1024; // 4 MiB

/**
 * Build a minimal, secret-free environment for child analyzer processes.
 * Never passes GROQ_API_KEY, GITHUB_TOKEN, NPM_TOKEN, or user secrets.
 */
export function buildSanitizedChildEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    NO_COLOR: "1",
    CI: "true",
    SEMGREP_SEND_METRICS: "off",
    DO_NOT_TRACK: "1",
    npm_config_ignore_scripts: "true",
    npm_config_fund: "false",
    npm_config_audit_level: "low"
  };

  for (const safeKey of [
    "PATH",
    "Path",
    "HOME",
    "USERPROFILE",
    "TEMP",
    "TMP",
    "SystemRoot",
    "SYSTEMROOT",
    "COMSPEC"
  ]) {
    const val = process.env[safeKey];
    if (val !== undefined) {
      env[safeKey] = val;
    }
  }

  return env;
}

/**
 * Default sandboxed process runner using execFile (shell: false) with explicit argument arrays,
 * timeouts, memory/output caps, and a sanitized environment.
 */
export const defaultCommandRunner: CommandRunner = (
  request: CommandRunRequest
): Promise<CommandRunResponse> => {
  return new Promise((resolve) => {
    execFile(
      request.command,
      [...request.args],
      {
        cwd: request.cwd,
        shell: false,
        timeout: request.timeoutMs,
        maxBuffer: request.maxBufferBytes ?? DEFAULT_MAX_BUFFER_BYTES,
        env: buildSanitizedChildEnv(),
        windowsHide: true
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({
            exitCode: 0,
            stdout: stdout ?? "",
            stderr: stderr ?? "",
            timedOut: false,
            notFound: false
          });
          return;
        }

        const errObj = error as NodeJS.ErrnoException & {
          killed?: boolean;
          signal?: string | null;
          code?: string | number;
        };

        const notFound = errObj.code === "ENOENT";
        const timedOut =
          Boolean(errObj.killed) ||
          errObj.signal === "SIGTERM" ||
          /timed out/i.test(errObj.message);

        const exitCode =
          typeof errObj.code === "number" ? errObj.code : null;

        resolve({
          exitCode,
          stdout: stdout ?? "",
          stderr: stderr ?? "",
          timedOut,
          notFound,
          errorMessage: errObj.message
        });
      }
    );
  });
};

/**
 * Materialize untrusted repository snapshot files into an isolated temporary directory.
 * Rejects path traversal and ensures every write stays strictly inside the temp root.
 */
export async function withTempWorkspace<T>(
  files: Readonly<Record<string, string>>,
  fn: (workspaceDir: string, writtenPaths: string[]) => Promise<T>
): Promise<T> {
  const tempRoot = await fs.mkdtemp(
    path.join(os.tmpdir(), "reviewpilot-sandbox-")
  );
  const resolvedRoot = path.resolve(tempRoot);
  const writtenPaths: string[] = [];

  try {
    for (const [rawPath, content] of Object.entries(files)) {
      if (isUnsafeRepoPath(rawPath).unsafe) {
        continue;
      }
      const normalized = normalizeRepoPath(rawPath);
      const targetPath = path.resolve(resolvedRoot, normalized);
      if (
        !targetPath.startsWith(resolvedRoot + path.sep) &&
        targetPath !== resolvedRoot
      ) {
        continue;
      }

      await fs.mkdir(path.dirname(targetPath), { recursive: true });
      await fs.writeFile(targetPath, content, "utf8");
      writtenPaths.push(normalized);
    }

    return await fn(resolvedRoot, writtenPaths);
  } finally {
    await fs.rm(resolvedRoot, { recursive: true, force: true }).catch(() => {});
  }
}

export function normalizeToolPath(
  rawPath: string,
  workspaceDir: string
): string {
  const wsSlash = workspaceDir.replace(/\\/g, "/").replace(/\/+$/, "");
  let cleaned = rawPath.replace(/\\/g, "/");
  if (cleaned.startsWith(`${wsSlash}/`)) {
    cleaned = cleaned.slice(wsSlash.length + 1);
  }
  return normalizeRepoPath(cleaned);
}

export function parseJsonSafely(raw: string): unknown | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}
