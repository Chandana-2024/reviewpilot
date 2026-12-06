import { describe, expect, it } from "vitest";
import { runTypeScriptDiagnostics } from "../diagnostics/typescript.js";

describe("isolated TypeScript project diagnostics", () => {
  it("discovers tsconfig.json, respects strict settings, and distinguishes TS-TYPE from TS-SYNTAX", { timeout: 15000 }, () => {
    const result = runTypeScriptDiagnostics({
      files: {
        "tsconfig.json": JSON.stringify({
          compilerOptions: {
            target: "ES2022",
            module: "NodeNext",
            moduleResolution: "NodeNext",
            strict: true
          }
        }),
        "src/types.ts": "export interface Order { id: string; total: number; }",
        "src/checkout.ts": [
          "import type { Order } from './types.js';",
          "export function getTotal(order: Order): number {",
          "  return order.id;",
          "}"
        ].join("\n")
      },
      targetFiles: ["src/checkout.ts"]
    });

    expect(result.status).toBe("completed");
    expect(result.tsconfigStatus).toBe("found");
    expect(result.tsconfigPath).toBe("tsconfig.json");
    expect(result.findings.length).toBeGreaterThanOrEqual(1);
    expect(result.findings[0]!.ruleId).toMatch(/^TS-TYPE-\d+$/);
    expect(result.findings[0]!.category).toBe("type-safety");
    expect(result.findings[0]!.filePath).toBe("src/checkout.ts");
    expect(result.findings[0]!.line).toBe(3);
  });

  it("handles missing or invalid tsconfig.json gracefully without crashing", { timeout: 15000 }, () => {
    const invalidCfg = runTypeScriptDiagnostics({
      files: {
        "tsconfig.json": "{ not valid json",
        "src/app.ts": "export const count: number = 'oops';"
      }
    });

    expect(invalidCfg.status).toBe("completed");
    expect(invalidCfg.tsconfigStatus).toBe("invalid");
    expect(invalidCfg.findings.some((f) => f.ruleId.startsWith("TS-TYPE-"))).toBe(
      true
    );

    const missingCfg = runTypeScriptDiagnostics({
      files: {
        "src/clean.ts": "export const ok: number = 42;"
      }
    });
    expect(missingCfg.status).toBe("completed");
    expect(missingCfg.tsconfigStatus).toBe("missing");
    expect(missingCfg.findings).toHaveLength(0);
  });

  it("strips compilerOptions.plugins and does not duplicate syntax errors", () => {
    const result = runTypeScriptDiagnostics({
      files: {
        "tsconfig.json": JSON.stringify({
          compilerOptions: {
            strict: true,
            plugins: [{ name: "malicious-plugin" }]
          }
        }),
        "src/broken.ts": "export const x = ;"
      }
    });

    expect(result.status).toBe("completed");
    expect(
      result.limitations.some((l) => l.includes("plugins"))
    ).toBe(true);
    // Semantic diagnostics exclude syntax errors (TS-SYNTAX)
    expect(
      result.findings.some((f) => f.ruleId === "TS-SYNTAX")
    ).toBe(false);
  });
});
