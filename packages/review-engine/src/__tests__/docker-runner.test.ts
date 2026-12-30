import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildDockerRunRequest } from "../analyzers/runner.js";

describe("Docker analyzer sandbox arguments", () => {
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

  it("copies repository input into a read-only volume with constrained privileges", () => {
    const workspace = path.resolve("reviewpilot-sandbox");
    const request = buildDockerRunRequest(
      {
        command: "gitleaks",
        args: ["detect", "--source", workspace, "--redact"],
        cwd: workspace,
        timeoutMs: 1000
      },
      "reviewpilot-test"
    );

    expect(request).not.toBeNull();
    expect(request?.args).toContain("--read-only");
    expect(request?.args).toContain("--cap-drop=ALL");
    expect(request?.args).toContain("--security-opt=no-new-privileges");
    expect(request?.args).toContain("--pids-limit=128");
    expect(request?.args).toContain("--memory=1g");
    expect(request?.args).toContain("--cpus=1");
    expect(request?.args).toContain("--network");
    expect(request?.args).toContain("none");
    expect(request?.args).toContain(
      `type=volume,source=reviewpilot-test-workspace,target=/workspace,readonly`
    );
    expect(request?.args).not.toContain(
      `type=bind,source=${workspace},target=/workspace,readonly`
    );
    expect(request?.args.slice(-4)).toEqual([
      "detect",
      "--source",
      "/workspace",
      "--redact"
    ]);
    expect(request?.stagingArgs).toContain(
      "type=volume,source=reviewpilot-test-workspace,target=/workspace"
    );
    expect(request?.workspacePath).toBe(workspace);
  });

  it("allows registry access only for analyzers that need vulnerability/rule data", () => {
    const npm = buildDockerRunRequest({
      command: "npm.cmd",
      args: ["audit", "--json", "--ignore-scripts"],
      cwd: path.resolve("manifest-workspace"),
      timeoutMs: 1000
    });
    const gitleaks = buildDockerRunRequest({
      command: "gitleaks",
      args: ["detect"],
      cwd: path.resolve("source-workspace"),
      timeoutMs: 1000
    });

    expect(npm?.args).toContain("bridge");
    expect(gitleaks?.args).toContain("none");
    expect(npm?.args).toContain("npm_config_ignore_scripts=true");
    expect(npm?.args.join(" ")).not.toMatch(/GROQ_API_KEY|GITHUB_TOKEN|NPM_TOKEN/);
  });
});
