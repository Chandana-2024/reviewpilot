import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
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
const DOCKER_EXECUTABLE = process.env.REVIEWPILOT_DOCKER_EXECUTABLE ?? "docker";

// SRS Section 7 & 8.3: ALL tools running on untrusted customer code execute
// with NO network access (--network none). Scanner rules and advisory databases
// must be supplied out-of-band via read-only offlineDataMounts.
const ANALYZER_CONTAINERS: Record<
  string,
  { image: string; entrypoint: string; network: "none" }
> = {
  semgrep: {
    image: "semgrep/semgrep:1.100.0",
    entrypoint: "semgrep",
    network: "none"
  },
  gitleaks: {
    image: "zricethezav/gitleaks:v8.24.2",
    entrypoint: "gitleaks",
    network: "none"
  },
  npm: {
    image: "node:22.13.1-alpine",
    entrypoint: "npm",
    network: "none"
  },
  "osv-scanner": {
    image: "ghcr.io/google/osv-scanner:v2.0.2",
    entrypoint: "osv-scanner",
    network: "none"
  }
};

const ALLOWED_OFFLINE_MOUNT_TARGETS = new Set<string>([
  "/rules",
  "/osv-db",
  "/npm-cache"
]);

const ALLOWED_CONTAINER_ENV_KEYS = new Set<string>([
  "OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY",
  "NPM_CONFIG_CACHE"
]);

function validateOfflineDataMount(source: string, target: string): string {
  if (!ALLOWED_OFFLINE_MOUNT_TARGETS.has(target)) {
    throw new Error(`Offline data mount target "${target}" is not allow-listed.`);
  }
  const trimmed = source.trim();
  if (
    !trimmed ||
    /[\r\n\t\0,]/.test(trimmed) ||
    !path.isAbsolute(trimmed) ||
    trimmed.split(/[\\/]/).includes("..")
  ) {
    throw new Error(
      `Offline data mount source for "${target}" must be a safe absolute path without traversal.`
    );
  }
  return path.resolve(trimmed);
}

/**
 * Check whether local Docker analyzer execution is explicitly disabled in this process
 * (for example in the internet-facing API container).
 */
export function isLocalDockerAnalyzerExecutionDisabled(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  const raw = env.REVIEW_ALLOW_LOCAL_DOCKER_ANALYZERS?.trim().toLowerCase();
  return raw === "false" || raw === "0";
}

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

export function buildDockerRunRequest(
  request: CommandRunRequest,
  containerName = `reviewpilot-analyzer-${randomUUID()}`
): {
  executable: string;
  args: string[];
  containerName: string;
  stagingContainerName: string;
  volumeName: string;
  workspacePath: string;
  stagingArgs: string[];
} | null {
  const normalizedExecutable = path
    .basename(request.command)
    .replace(/\.cmd$/i, "")
    .toLowerCase();
  const container = ANALYZER_CONTAINERS[normalizedExecutable];
  if (!container) return null;

  const workspacePath = path.resolve(request.cwd);
  const stagingContainerName = `${containerName}-stage`;
  const volumeName = `${containerName}-workspace`;
  const mappedArgs = request.args.map((arg) =>
    arg.split(request.cwd).join("/workspace")
  );
  const offlineMountArgs: string[] = [];
  for (const mount of request.offlineDataMounts ?? []) {
    const safeSource = validateOfflineDataMount(mount.source, mount.target);
    offlineMountArgs.push(
      "--mount",
      `type=bind,source=${safeSource},target=${mount.target},readonly`
    );
  }
  const extraEnvArgs: string[] = [];
  const envOverrides = request.extraEnv ?? {};
  for (const [key, value] of Object.entries(envOverrides)) {
    if (!ALLOWED_CONTAINER_ENV_KEYS.has(key)) {
      throw new Error(`Container environment variable "${key}" is not allow-listed.`);
    }
    if (/[\r\n\0]/.test(value)) {
      throw new Error(`Container environment variable "${key}" contains invalid characters.`);
    }
    extraEnvArgs.push("--env", `${key}=${value}`);
  }
  const npmCacheEnv =
    "NPM_CONFIG_CACHE" in envOverrides
      ? []
      : ["--env", "NPM_CONFIG_CACHE=/tmp/npm-cache"];
  const args = [
    "create",
    "--pull=never",
    "--name",
    containerName,
    "--network",
    container.network,
    "--read-only",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    "--pids-limit=128",
    "--memory=1g",
    "--cpus=1",
    "--user=65532:65532",
    "--tmpfs",
    "/tmp:rw,noexec,nosuid,size=64m",
    "--mount",
    `type=volume,source=${volumeName},target=/workspace,readonly`,
    ...offlineMountArgs,
    "--workdir",
    "/workspace",
    "--env",
    "HOME=/tmp",
    "--env",
    "NO_COLOR=1",
    "--env",
    "CI=true",
    "--env",
    "SEMGREP_SEND_METRICS=off",
    "--env",
    "DO_NOT_TRACK=1",
    "--env",
    "npm_config_ignore_scripts=true",
    "--env",
    "npm_config_offline=true",
    ...npmCacheEnv,
    ...extraEnvArgs,
    "--entrypoint",
    container.entrypoint,
    container.image,
    ...mappedArgs
  ];
  const stagingArgs = [
    "create",
    "--pull=never",
    "--name",
    stagingContainerName,
    "--network",
    "none",
    "--read-only",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    "--mount",
    `type=volume,source=${volumeName},target=/workspace`,
    "--entrypoint",
    container.entrypoint,
    container.image
  ];
  return {
    executable: DOCKER_EXECUTABLE,
    args,
    containerName,
    stagingContainerName,
    volumeName,
    workspacePath,
    stagingArgs
  };
}

interface DockerCliResult {
  stdout: string;
  stderr: string;
  error?: NodeJS.ErrnoException & { killed?: boolean; signal?: string | null };
}

function runDockerCli(
  args: string[],
  timeoutMs: number,
  maxBuffer: number
): Promise<DockerCliResult> {
  return new Promise((resolve) => {
    execFile(
      DOCKER_EXECUTABLE,
      args,
      {
        shell: false,
        timeout: timeoutMs,
        maxBuffer,
        env: buildSanitizedChildEnv(),
        windowsHide: true
      },
      (error, stdout, stderr) =>
        resolve({
          stdout: stdout ?? "",
          stderr: stderr ?? "",
          ...(error
            ? {
                error: error as NodeJS.ErrnoException & {
                  killed?: boolean;
                  signal?: string | null;
                }
              }
            : {})
        })
    );
  });
}

function dockerFailure(result: DockerCliResult): string | undefined {
  return result.error?.message ?? (result.stderr.trim() || undefined);
}

function isMissingDockerResource(result: DockerCliResult): boolean {
  return /no such (?:container|volume)/i.test(
    `${result.error?.message ?? ""} ${result.stderr}`
  );
}

/**
 * Detect whether a Docker CLI error indicates the Docker runtime, daemon,
 * socket, or pinned analyzer image is unavailable (as opposed to an analyzer bug).
 */
export function isDockerUnavailableResult(result: DockerCliResult): boolean {
  if (result.error?.code === "ENOENT") {
    return true;
  }
  const combined = `${result.error?.message ?? ""} ${result.stderr}`;
  return (
    /cannot connect to the docker daemon/i.test(combined) ||
    /is the docker daemon running/i.test(combined) ||
    /error during connect/i.test(combined) ||
    /permission denied.*(?:docker\.sock|docker daemon socket)/i.test(combined) ||
    /docker\.sock.*no such file or directory/i.test(combined) ||
    /pipe\/docker_engine/i.test(combined) ||
    /unable to find image.*locally/i.test(combined) ||
    /no such image/i.test(combined) ||
    /pull access denied/i.test(combined)
  );
}

async function cleanupDockerSandbox(
  dockerRequest: NonNullable<ReturnType<typeof buildDockerRunRequest>>
): Promise<boolean> {
  const stageRemoval = await runDockerCli(
    ["rm", "--force", dockerRequest.stagingContainerName],
    5_000,
    64 * 1024
  );
  const analyzerRemoval = await runDockerCli(
    ["rm", "--force", dockerRequest.containerName],
    5_000,
    64 * 1024
  );
  const volumeRemoval = await runDockerCli(
    ["volume", "rm", dockerRequest.volumeName],
    5_000,
    64 * 1024
  );
  return (
    (!stageRemoval.error || isMissingDockerResource(stageRemoval)) &&
    (!analyzerRemoval.error || isMissingDockerResource(analyzerRemoval)) &&
    (!volumeRemoval.error || isMissingDockerResource(volumeRemoval))
  );
}

/**
 * Run only allow-listed analyzers in resource-limited Docker containers.
 * No host-execution fallback is permitted when Docker is unavailable.
 */
export const defaultCommandRunner: CommandRunner = async (
  request: CommandRunRequest
): Promise<CommandRunResponse> => {
  if (isLocalDockerAnalyzerExecutionDisabled()) {
    return {
      exitCode: null,
      stdout: "",
      stderr: "",
      timedOut: false,
      notFound: true,
      errorMessage:
        "Local Docker analyzer execution is disabled in this service (REVIEW_ALLOW_LOCAL_DOCKER_ANALYZERS=false)."
    };
  }

  let dockerRequest: ReturnType<typeof buildDockerRunRequest>;
  try {
    dockerRequest = buildDockerRunRequest(request);
  } catch (error) {
    return {
      exitCode: null,
      stdout: "",
      stderr: "",
      timedOut: false,
      notFound: false,
      errorMessage: error instanceof Error ? error.message : String(error)
    };
  }
  if (!dockerRequest) {
    return {
      exitCode: null,
      stdout: "",
      stderr: "",
      timedOut: false,
      notFound: true,
      errorMessage: "Analyzer executable is not allow-listed for Docker."
    };
  }

  const maxBuffer = request.maxBufferBytes ?? DEFAULT_MAX_BUFFER_BYTES;
  const volumeCreation = await runDockerCli(
    ["volume", "create", "--label", "reviewpilot.sandbox=true", dockerRequest.volumeName],
    request.timeoutMs,
    maxBuffer
  );
  if (volumeCreation.error) {
    const error = volumeCreation.error;
    const cleaned = await cleanupDockerSandbox(dockerRequest);
    return {
      exitCode: null,
      stdout: volumeCreation.stdout,
      stderr: volumeCreation.stderr,
      timedOut: Boolean(error.killed),
      notFound: isDockerUnavailableResult(volumeCreation),
      errorMessage: `${dockerFailure(volumeCreation)}${cleaned ? "" : " Sandbox cleanup could not be confirmed."}`
    };
  }

  const stageCreation = await runDockerCli(
    dockerRequest.stagingArgs,
    request.timeoutMs,
    maxBuffer
  );
  if (stageCreation.error) {
    const cleaned = await cleanupDockerSandbox(dockerRequest);
    return {
      exitCode: null,
      stdout: stageCreation.stdout,
      stderr: stageCreation.stderr,
      timedOut: Boolean(stageCreation.error.killed),
      notFound: isDockerUnavailableResult(stageCreation),
      errorMessage: `${dockerFailure(stageCreation)}${cleaned ? "" : " Sandbox cleanup could not be confirmed."}`
    };
  }

  const copy = await runDockerCli(
    [
      "cp",
      `${dockerRequest.workspacePath}${path.sep}.`,
      `${dockerRequest.stagingContainerName}:/workspace`
    ],
    request.timeoutMs,
    maxBuffer
  );
  if (copy.error) {
    const cleaned = await cleanupDockerSandbox(dockerRequest);
    return {
      exitCode: null,
      stdout: copy.stdout,
      stderr: copy.stderr,
      timedOut: Boolean(copy.error.killed),
      notFound: isDockerUnavailableResult(copy),
      errorMessage: `${dockerFailure(copy)}${cleaned ? "" : " Sandbox cleanup could not be confirmed."}`
    };
  }

  const stageRemoval = await runDockerCli(
    ["rm", "--force", dockerRequest.stagingContainerName],
    5_000,
    64 * 1024
  );
  if (stageRemoval.error) {
    const cleaned = await cleanupDockerSandbox(dockerRequest);
    return {
      exitCode: null,
      stdout: stageRemoval.stdout,
      stderr: stageRemoval.stderr,
      timedOut: false,
      notFound: false,
      errorMessage: `${dockerFailure(stageRemoval)}${cleaned ? "" : " Sandbox cleanup could not be confirmed."}`
    };
  }

  const analyzerCreation = await runDockerCli(
    dockerRequest.args,
    request.timeoutMs,
    maxBuffer
  );
  if (analyzerCreation.error) {
    const cleaned = await cleanupDockerSandbox(dockerRequest);
    return {
      exitCode: null,
      stdout: analyzerCreation.stdout,
      stderr: analyzerCreation.stderr,
      timedOut: Boolean(analyzerCreation.error.killed),
      notFound: isDockerUnavailableResult(analyzerCreation),
      errorMessage: `${dockerFailure(analyzerCreation)}${cleaned ? "" : " Sandbox cleanup could not be confirmed."}`
    };
  }

  const start = await runDockerCli(
    ["start", "--attach", dockerRequest.containerName],
    request.timeoutMs,
    maxBuffer
  );
  if (start.error) {
    const timedOut =
      Boolean(start.error.killed) ||
      start.error.signal === "SIGTERM" ||
      /timed out/i.test(start.error.message);
    if (timedOut) {
      await runDockerCli(
        ["stop", "--time", "2", dockerRequest.containerName],
        5_000,
        64 * 1024
      );
    }
    const cleaned = await cleanupDockerSandbox(dockerRequest);
    return {
      exitCode: null,
      stdout: start.stdout,
      stderr: start.stderr,
      timedOut,
      notFound: isDockerUnavailableResult(start),
      errorMessage: `${start.error.message}${cleaned ? "" : " Sandbox cleanup could not be confirmed."}`
    };
  }

  const wait = await runDockerCli(
    ["wait", dockerRequest.containerName],
    5_000,
    64 * 1024
  );
  const cleaned = await cleanupDockerSandbox(dockerRequest);
  const parsedExitCode = Number(wait.stdout.trim());
  if (wait.error || !Number.isInteger(parsedExitCode) || parsedExitCode < 0) {
    return {
      exitCode: null,
      stdout: start.stdout,
      stderr: start.stderr,
      timedOut: false,
      notFound: isDockerUnavailableResult(wait),
      errorMessage: `${dockerFailure(wait) ?? "Docker returned an invalid analyzer exit code."}${cleaned ? "" : " Sandbox cleanup could not be confirmed."}`
    };
  }

  return {
    exitCode: parsedExitCode,
    stdout: start.stdout,
    stderr: start.stderr,
    timedOut: false,
    notFound: false,
    ...(!cleaned
      ? { errorMessage: "Sandbox cleanup could not be confirmed." }
      : {})
  };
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
