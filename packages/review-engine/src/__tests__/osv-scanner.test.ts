import { describe, expect, it, vi } from "vitest";
import {
  parseOsvScannerOutput,
  runOsvScannerAnalyzer
} from "../analyzers/osv-scanner.js";
import type { CommandRunner } from "../analyzers/types.js";
import { deduplicateAllFindings } from "../dedup.js";
import { parseNpmAuditOutput } from "../analyzers/npm-audit.js";

describe("OSV-Scanner adapter and dependency deduplication", () => {
  it("parses OSV-Scanner JSON output into normalized findings", () => {
    const raw = JSON.stringify({
      results: [
        {
          source: { path: "package-lock.json", type: "lockfile" },
          packages: [
            {
              package: { name: "lodash", version: "4.17.20", ecosystem: "npm" },
              vulnerabilities: [
                {
                  id: "GHSA-jf85-cpcp-j695",
                  summary: "Prototype Pollution in lodash",
                  aliases: ["CVE-2021-23337"],
                  database_specific: { severity: "HIGH" }
                }
              ]
            }
          ]
        }
      ]
    });

    const findings = parseOsvScannerOutput(raw, "/tmp/ws");
    expect(findings).toHaveLength(1);
    expect(findings[0]!.ruleId).toBe("OSV-GHSA-JF85-CPCP-J695");
    expect(findings[0]!.severity).toBe("High");
    expect(findings[0]!.evidence).toBe("lodash@4.17.20");
    expect(findings[0]!.analyzer).toBe("osv-scanner");
  });

  it("avoids duplicate dependency findings across npm-audit and osv-scanner", () => {
    const npmFindings = parseNpmAuditOutput(
      JSON.stringify({
        vulnerabilities: {
          lodash: {
            name: "lodash",
            severity: "high",
            range: "<4.17.21",
            via: [
              {
                name: "lodash",
                title: "Prototype Pollution in lodash",
                url: "https://github.com/advisories/GHSA-jf85-cpcp-j695"
              }
            ]
          }
        }
      })
    );

    const osvFindings = parseOsvScannerOutput(
      JSON.stringify({
        results: [
          {
            source: { path: "package-lock.json" },
            packages: [
              {
                package: { name: "lodash", version: "4.17.20" },
                vulnerabilities: [
                  {
                    id: "GHSA-jf85-cpcp-j695",
                    summary: "Prototype Pollution in lodash",
                    aliases: ["CVE-2021-23337"],
                    database_specific: { severity: "HIGH" }
                  }
                ]
              }
            ]
          }
        ]
      }),
      "/tmp/ws"
    );

    const deduped = deduplicateAllFindings([...npmFindings, ...osvFindings]);
    expect(deduped.findings).toHaveLength(1);
    expect(deduped.duplicatesRemoved).toBe(1);
  });

  it("handles missing osv-scanner executable gracefully", async () => {
    const missingRunner: CommandRunner = vi.fn(async () => ({
      exitCode: null,
      stdout: "",
      stderr: "",
      timedOut: false,
      notFound: true
    }));

    const res = await runOsvScannerAnalyzer(
      { "package-lock.json": '{"lockfileVersion":3}' },
      { runner: missingRunner }
    );
    expect(res.status).toBe("unavailable");
  });
});
