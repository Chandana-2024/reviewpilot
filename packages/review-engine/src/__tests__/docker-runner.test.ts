import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildDockerRunRequest,
  defaultCommandRunner,
  isDockerUnavailableResult,
  isLocalDockerAnalyzerExecutionDisabled
} from "../analyzers/runner.js";
import { runNpmAuditAnalyzer } from "../analyzers/npm-audit.js";
import { runOsvScannerAnalyzer } from "../analyzers/osv-scanner.js";
import { runSemgrepAnalyzer } from "../analyzers/semgrep.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("Docker analyzer sandbox arguments & offline isolation", () => {
  it("allow-lists tools and denies arbitrary host executables", () => {
    expect(
      buildDockerRunRequest({
        command: "custom-tool",
        args: ["--scan"],
        cwd: path.resolve("repo"),
        timeoutMs: 1000
      })
    ).toBeNull();
  });

  it("enforces --network none, read-only rootfs, dropped caps, non-root, and resource limits for ALL analyzers", () => {
    const workspace = path.resolve("reviewpilot-sandbox");
    for (const command of ["semgrep", "gitleaks", "npm.cmd", "osv-scanner"]) {
      const request = buildDockerRunRequest(
        {
          command,
          args: ["--version"],
          cwd: workspace,
          timeoutMs: 1000
        },
        `reviewpilot-test-${command.replace(/[^a-z]/g, "")}`
      );

      expect(request).not.toBeNull();
      const netIdx = request!.args.indexOf("--network");
      expect(netIdx).toBeGreaterThan(-1);
      expect(request!.args[netIdx + 1]).toBe("none");
      expect(request!.args).not.toContain("bridge");
      expect(request!.args).toContain("--pull=never");
      expect(request!.args).toContain("--read-only");
      expect(request!.args).toContain("--cap-drop=ALL");
      expect(request!.args).toContain("--security-opt=no-new-privileges");
      expect(request!.args).toContain("--pids-limit=128");
      expect(request!.args).toContain("--memory=1g");
      expect(request!.args).toContain("--cpus=1");
      expect(request!.args).toContain("--user=65532:65532");
      expect(request!.args).toContain("npm_config_ignore_scripts=true");
      expect(request!.args).toContain("npm_config_offline=true");
      expect(request!.args).toContain("/tmp:rw,noexec,nosuid,size=64m");
      expect(
        request!.args.some((a) =>
          a.includes("target=/workspace,readonly")
        )
      ).toBe(true);
      expect(
        request!.args.some((a) => a.startsWith(`type=bind,source=${workspace}`))
      ).toBe(false);
      expect(request!.args.join(" ")).not.toMatch(
        /GROQ_API_KEY|GITHUB_TOKEN|GITHUB_PRIVATE_KEY|DATABASE_URL|REDIS_URL|NPM_TOKEN/
      );
    }
  });

  it("mounts only allow-listed trusted offline rule/advisory DB paths read-only and rejects unsafe mounts or env vars", () => {
    const workspace = path.resolve("reviewpilot-sandbox");
    const rulesDir = path.resolve("trusted-rules");
    const osvDir = path.resolve("trusted-osv-db");

    const valid = buildDockerRunRequest({
      command: "semgrep",
      args: ["scan", "--config", "/rules", "."],
      cwd: workspace,
      timeoutMs: 1000,
      offlineDataMounts: [{ source: rulesDir, target: "/rules" }],
      extraEnv: { OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY: "/osv-db" }
    });
    expect(valid?.args).toContain(
      `type=bind,source=${rulesDir},target=/rules,readonly`
    );
    expect(valid?.args).toContain(
      "OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY=/osv-db"
    );

    const osvValid = buildDockerRunRequest({
      command: "osv-scanner",
      args: ["scan", "--offline", "--offline-vulnerabilities"],
      cwd: workspace,
      timeoutMs: 1000,
      offlineDataMounts: [{ source: osvDir, target: "/osv-db" }]
    });
    expect(osvValid?.args).toContain(
      `type=bind,source=${osvDir},target=/osv-db,readonly`
    );

    // Reject unallowlisted mount target
    expect(() =>
      buildDockerRunRequest({
        command: "semgrep",
        args: ["scan"],
        cwd: workspace,
        timeoutMs: 1000,
        offlineDataMounts: [
          {
            source: rulesDir,
            target: "/workspace" as "/rules"
          }
        ]
      })
    ).toThrow(/not allow-listed/i);

    // Reject relative or traversal mount source
    expect(() =>
      buildDockerRunRequest({
        command: "semgrep",
        args: ["scan"],
        cwd: workspace,
        timeoutMs: 1000,
        offlineDataMounts: [{ source: "../etc", target: "/rules" }]
      })
    ).toThrow(/safe absolute path/i);

    // Reject unallowlisted container env var
    expect(() =>
      buildDockerRunRequest({
        command: "npm",
        args: ["audit"],
        cwd: workspace,
        timeoutMs: 1000,
        extraEnv: { GITHUB_TOKEN: "should-never-pass" }
      })
    ).toThrow(/not allow-listed/i);
  });

  it("refuses local Docker execution when REVIEW_ALLOW_LOCAL_DOCKER_ANALYZERS=false", async () => {
    vi.stubEnv("REVIEW_ALLOW_LOCAL_DOCKER_ANALYZERS", "false");
    expect(isLocalDockerAnalyzerExecutionDisabled()).toBe(true);

    const res = await defaultCommandRunner({
      command: "gitleaks",
      args: ["detect"],
      cwd: path.resolve("reviewpilot-sandbox"),
      timeoutMs: 1000
    });
    expect(res.notFound).toBe(true);
    expect(res.exitCode).toBeNull();
    expect(res.errorMessage).toContain("REVIEW_ALLOW_LOCAL_DOCKER_ANALYZERS=false");
  });

  it("requires offline rule/advisory directories when running Semgrep, OSV-Scanner, and npm audit without network", async () => {
    const semgrepRes = await runSemgrepAnalyzer(
      { "src/a.js": "eval(x);" },
      { enabled: true, configRef: "p/security-audit" }
    );
    expect(semgrepRes.status).toBe("unavailable");
    expect(semgrepRes.reason).toContain("REVIEW_SEMGREP_RULES_DIR");

    const osvRes = await runOsvScannerAnalyzer(
      { "package-lock.json": '{"lockfileVersion":3}' },
      { enabled: true }
    );
    expect(osvRes.status).toBe("unavailable");
    expect(osvRes.reason).toContain("REVIEW_OSV_DB_DIR");

    const npmRes = await runNpmAuditAnalyzer(
      {
        "package.json": '{"name":"demo"}',
        "package-lock.json": '{"lockfileVersion":3}'
      },
      { enabled: true }
    );
    expect(npmRes.status).toBe("unavailable");
    expect(npmRes.reason).toContain("REVIEW_NPM_CACHE_DIR");
  });

  it("ensures compose.yaml removes docker.sock and docker-cli target from the internet-facing api service", () => {
    const composePath = path.resolve(
      process.cwd(),
      "..",
      "..",
      "compose.yaml"
    );
    const compose = fs.readFileSync(composePath, "utf8");
    const apiMatch = compose.match(/\n  api:\r?\n([\s\S]*?)\n  migrate:/);
    expect(apiMatch).not.toBeNull();
    const apiBlock = apiMatch![1]!;
    expect(apiBlock).not.toContain("docker.sock");
    expect(apiBlock).not.toContain("DOCKER_GID");
    expect(apiBlock).toContain("target: runtime-api");
    expect(apiBlock).toContain('REVIEW_ALLOW_LOCAL_DOCKER_ANALYZERS: "false"');
    expect(apiBlock).toContain("no-new-privileges:true");
    expect(apiBlock).toContain("read_only: true");
  });

  it("identifies unavailable Docker runtime, daemon, socket, and missing image errors accurately", () => {
    expect(
      isDockerUnavailableResult({
        stdout: "",
        stderr: "",
        error: Object.assign(new Error("spawn docker ENOENT"), {
          code: "ENOENT"
        })
      })
    ).toBe(true);

    expect(
      isDockerUnavailableResult({
        stdout: "",
        stderr:
          "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?"
      })
    ).toBe(true);

    expect(
      isDockerUnavailableResult({
        stdout: "",
        stderr:
          "permission denied while trying to connect to the Docker daemon socket"
      })
    ).toBe(true);

    expect(
      isDockerUnavailableResult({
        stdout: "",
        stderr: "Unable to find image 'semgrep/semgrep:1.100.0' locally"
      })
    ).toBe(true);

    expect(
      isDockerUnavailableResult({
        stdout: "",
        stderr: "no space left on device"
      })
    ).toBe(false);
  });
});
