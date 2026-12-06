import { describe, expect, it, vi } from "vitest";
import { parseSemgrepOutput, runSemgrepAnalyzer } from "../analyzers/semgrep.js";
import type { CommandRunner } from "../analyzers/types.js";

describe("Semgrep adapter", () => {
  it("parses Semgrep JSON findings and normalizes severity, confidence, and file paths", () => {
    const raw = JSON.stringify({
      results: [
        {
          check_id: "javascript.lang.security.audit.eval-detected",
          path: "src/api/handler.ts",
          start: { line: 12, col: 5 },
          end: { line: 12, col: 18 },
          extra: {
            message: "Detected dynamic eval call.",
            severity: "ERROR",
            lines: "eval(userInput);",
            fix: "Remove eval.",
            metadata: { confidence: "HIGH" }
          }
        }
      ]
    });

    const findings = parseSemgrepOutput(raw, "/tmp/ws");
    expect(findings).toHaveLength(1);
    expect(findings[0]!.ruleId).toBe(
      "javascript.lang.security.audit.eval-detected"
    );
    expect(findings[0]!.severity).toBe("High");
    expect(findings[0]!.confidence).toBe(0.9);
    expect(findings[0]!.filePath).toBe("src/api/handler.ts");
    expect(findings[0]!.startLine).toBe(12);
    expect(findings[0]!.analyzer).toBe("semgrep");
  });

  it("returns unavailable when semgrep executable is missing and error on timeout", async () => {
    const missingRunner: CommandRunner = vi.fn(async () => ({
      exitCode: null,
      stdout: "",
      stderr: "spawn semgrep ENOENT",
      timedOut: false,
      notFound: true
    }));

    const missingRes = await runSemgrepAnalyzer(
      { "src/a.ts": "const x = 1;" },
      { runner: missingRunner }
    );
    expect(missingRes.status).toBe("unavailable");
    expect(missingRes.findings).toEqual([]);

    const timeoutRunner: CommandRunner = vi.fn(async () => ({
      exitCode: null,
      stdout: "",
      stderr: "",
      timedOut: true,
      notFound: false
    }));

    const timeoutRes = await runSemgrepAnalyzer(
      { "src/a.ts": "const x = 1;" },
      { runner: timeoutRunner, timeoutMs: 500 }
    );
    expect(timeoutRes.status).toBe("error");
    expect(timeoutRes.reason).toMatch(/timed out/i);
  });

  it("returns skipped when disabled", async () => {
    const res = await runSemgrepAnalyzer(
      { "src/a.ts": "const x = 1;" },
      { enabled: false }
    );
    expect(res.status).toBe("skipped");
  });
});
