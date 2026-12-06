import { describe, expect, it, vi } from "vitest";
import { parseGitleaksOutput, runGitleaksAnalyzer } from "../analyzers/gitleaks.js";
import type { CommandRunner } from "../analyzers/types.js";

describe("Gitleaks adapter", () => {
  it("parses Gitleaks findings and strictly redacts exposed secret values", () => {
    const secretVal = "sk-live-very-secret-token-987654";
    const raw = JSON.stringify([
      {
        RuleID: "generic-api-key",
        Description: "Detected a Generic API Key",
        StartLine: 3,
        EndLine: 3,
        StartColumn: 15,
        EndColumn: 48,
        Match: `apiKey = "${secretVal}"`,
        Secret: secretVal,
        File: "src/config.ts"
      }
    ]);

    const findings = parseGitleaksOutput(raw, "/tmp/ws");
    expect(findings).toHaveLength(1);
    expect(findings[0]!.ruleId).toBe("GITLEAKS-generic-api-key");
    expect(findings[0]!.evidence).not.toContain(secretVal);
    expect(findings[0]!.evidence).toContain("[REDACTED_SECRET]");
    expect(findings[0]!.explanation).not.toContain(secretVal);
    expect(findings[0]!.analyzer).toBe("gitleaks");
  });

  it("handles missing executable gracefully as unavailable", async () => {
    const missingRunner: CommandRunner = vi.fn(async () => ({
      exitCode: null,
      stdout: "",
      stderr: "",
      timedOut: false,
      notFound: true
    }));

    const res = await runGitleaksAnalyzer(
      { "src/a.ts": "const x = 1;" },
      { runner: missingRunner }
    );
    expect(res.status).toBe("unavailable");
    expect(res.findings).toEqual([]);
  });

  it("passes --no-git and --redact flags to gitleaks runner", async () => {
    const runner = vi.fn<CommandRunner>(async () => ({
      exitCode: 0,
      stdout: "[]",
      stderr: "",
      timedOut: false,
      notFound: false
    }));

    const res = await runGitleaksAnalyzer(
      { "src/a.ts": "const x = 1;" },
      { runner }
    );
    expect(res.status).toBe("completed");
    expect(runner).toHaveBeenCalledTimes(1);
    const args = runner.mock.calls[0]![0].args;
    expect(args).toContain("--no-git");
    expect(args).toContain("--redact");
  });
});
