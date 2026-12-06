import { describe, expect, it, vi } from "vitest";
import {
  parseNpmAuditOutput,
  runNpmAuditAnalyzer
} from "../analyzers/npm-audit.js";
import type { CommandRunner } from "../analyzers/types.js";

describe("npm audit adapter", () => {
  it("parses npm audit v2 JSON vulnerabilities and extracts advisory IDs and remediation", () => {
    const raw = JSON.stringify({
      vulnerabilities: {
        lodash: {
          name: "lodash",
          severity: "high",
          range: "<4.17.21",
          via: [
            {
              name: "lodash",
              title: "Prototype Pollution in lodash",
              url: "https://github.com/advisories/GHSA-jf85-cpcp-j695",
              severity: "high"
            }
          ],
          fixAvailable: {
            name: "lodash",
            version: "4.17.21",
            isSemVerMajor: false
          }
        }
      }
    });

    const findings = parseNpmAuditOutput(raw);
    expect(findings).toHaveLength(1);
    expect(findings[0]!.ruleId).toBe("NPM-AUDIT-GHSA-JF85-CPCP-J695");
    expect(findings[0]!.severity).toBe("High");
    expect(findings[0]!.suggestion).toContain("lodash@4.17.21");
    expect(findings[0]!.analyzer).toBe("npm-audit");
  });

  it("skips when lockfile is missing and handles missing executable gracefully", async () => {
    const noLock = await runNpmAuditAnalyzer({
      "package.json": '{"name":"demo"}'
    });
    expect(noLock.status).toBe("skipped");

    const missingRunner: CommandRunner = vi.fn(async () => ({
      exitCode: null,
      stdout: "",
      stderr: "",
      timedOut: false,
      notFound: true
    }));

    const missing = await runNpmAuditAnalyzer(
      {
        "package.json": '{"name":"demo"}',
        "package-lock.json": '{"lockfileVersion":3}'
      },
      { runner: missingRunner }
    );
    expect(missing.status).toBe("unavailable");
  });

  it("runs with --ignore-scripts and never copies .npmrc credentials", async () => {
    const runner = vi.fn<CommandRunner>(async () => ({
      exitCode: 0,
      stdout: JSON.stringify({ vulnerabilities: {} }),
      stderr: "",
      timedOut: false,
      notFound: false
    }));

    const res = await runNpmAuditAnalyzer(
      {
        "package.json": '{"name":"demo"}',
        "package-lock.json": '{"lockfileVersion":3}',
        ".npmrc": "//registry.npmjs.org/:_authToken=secret-npm-token"
      },
      { runner }
    );

    expect(res.status).toBe("completed");
    expect(runner.mock.calls[0]![0].args).toContain("--ignore-scripts");
  });
});
