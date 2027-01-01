
import { describe, it, expect } from "vitest";
import { reviewCode, ReviewRequestSchema } from "./index.js";

describe("reviewCode", () => {
  it("detects eval usage", () => {
    const result = reviewCode({
      filename: "test.js",
      code: "const result = eval(userInput);",
    });

    expect(result.findings.some(
      (finding) => finding.ruleId === "SEC-DYNAMIC-EVAL"
    )).toBe(true);
  });

  it("detects innerHTML assignment", () => {
    const result = reviewCode({
      filename: "test.js",
      code: "element.innerHTML = userInput;",
    });

    expect(result.findings.some(
      (finding) => finding.ruleId === "SEC-DOM-INNERHTML"
    )).toBe(true);
  });

  it("detects a likely hardcoded secret", () => {
    const result = reviewCode({
      filename: "test.js",
      code: 'const api_key = "my-super-secret-key-123";',
    });

    expect(result.findings.some(
      (finding) =>
        finding.ruleId === "SEC-POSSIBLE-HARDCODED-SECRET"
    )).toBe(true);
  });

  it("does not flag ordinary safe text", () => {
    const result = reviewCode({
      filename: "test.js",
      code: 'const message = "Hello world";\nconsole.log(message);',
    });

    expect(result.findings).toHaveLength(0);
  });

  it("rejects path traversal filenames", () => {
    expect(() =>
      ReviewRequestSchema.parse({
        filename: "../secret.js",
        code: "const x = 1;",
      })
    ).toThrow();
  });

  it("rejects empty code", () => {
    expect(() =>
      ReviewRequestSchema.parse({
        filename: "test.js",
        code: "",
      })
    ).toThrow();
  });

  it("reports line count and limitations", () => {
    const result = reviewCode({
      filename: "test.js",
      code: "const a = 1;\nconst b = 2;",
    });

    expect(result.linesReviewed).toBe(2);
    expect(Array.isArray(result.limitations)).toBe(true);
  });

  // ESLint integration tests

  it("detects debugger statements using ESLint", () => {
    const result = reviewCode({
      filename: "test.js",
      code: "debugger;",
    });

    expect(result.findings.some(
      (finding) => finding.ruleId === "ESLINT-no-debugger"
    )).toBe(true);
  });

  it("detects unused variables using TypeScript ESLint", () => {
    const result = reviewCode({
      filename: "test.ts",
      code: "const unusedValue = 10;",
    });

    expect(result.findings.some(
      (finding) =>
        finding.ruleId === "ESLINT-@typescript-eslint/no-unused-vars"
    )).toBe(true);
  });

  it("detects React Hooks rules violations", () => {
    const result = reviewCode({
      filename: "Component.jsx",
      code: `
import { useState } from "react";

function Component({ condition }) {
  if (condition) {
    const [value, setValue] = useState(0);
  }

  return <div>Hello</div>;
}
`,
    });

    expect(result.findings.some(
      (finding) =>
        finding.ruleId === "ESLINT-react-hooks/rules-of-hooks"
    )).toBe(true);
  });

  it("detects unreachable code using ESLint", () => {
    const result = reviewCode({
      filename: "test.js",
      code: `
function example() {
  return true;
  console.log("unreachable");
}
`,
    });

    expect(result.findings.some(
      (finding) => finding.ruleId === "ESLINT-no-unreachable"
    )).toBe(true);
  });

  it("detects security issues using eslint-plugin-security", () => {
    const childProc = reviewCode({
      filename: "exec.js",
      code: [
        'import { exec } from "node:child_process";',
        'export function run(cmd) { return exec(cmd); }'
      ].join("\n")
    });
    expect(
      childProc.findings.some(
        (f) =>
          f.ruleId === "ESLINT-security/detect-child-process" &&
          f.category === "security"
      )
    ).toBe(true);

    const redos = reviewCode({
      filename: "regex.js",
      code: "export const bad = /(a+)+$/;"
    });
    expect(
      redos.findings.some(
        (f) =>
          f.ruleId === "ESLINT-security/detect-unsafe-regex" &&
          f.category === "security"
      )
    ).toBe(true);
  });

  // Regression tests for benchmark-identified defects
  it("ignores eval, new Function, innerHTML, and secrets inside comments or string literals while catching executable calls", () => {
    const safe = reviewCode({
      filename: "docs.js",
      code: [
        "// Never use eval(userInput) or new Function(x) or el.innerHTML = y",
        "/* apiKey = 'sk-1234567890abcdefghijklmnop' */",
        "export const msg = 'eval(userInput) and el.innerHTML = x and new Function(body)';",
        "export const tpl = `eval(userInput)`;"
      ].join("\n")
    });
    expect(safe.findings).toHaveLength(0);

    const unsafe = reviewCode({
      filename: "unsafe.js",
      code: [
        "export function run(a, b, el) {",
        "  eval(a);",
        "  new Function('x', b)();",
        "  el.innerHTML = a;",
        "}"
      ].join("\n")
    });
    expect(unsafe.findings.find((f) => f.ruleId === "SEC-DYNAMIC-EVAL")?.severity).toBe("Critical");
    expect(unsafe.findings.find((f) => f.ruleId === "SEC-DYNAMIC-FUNCTION")?.severity).toBe("Critical");
    expect(unsafe.findings.find((f) => f.ruleId === "SEC-DOM-INNERHTML")?.severity).toBe("High");
  });

  it("deduplicates overlapping React Hooks plugin aliases and calibrates React XSS severity", () => {
    const hooksResult = reviewCode({
      filename: "Profile.tsx",
      code: [
        "import { useState } from 'react';",
        "export function Profile({ show }: { show: boolean }) {",
        "  if (show) {",
        "    const [name] = useState('Alice');",
        "    return <div>{name}</div>;",
        "  }",
        "  return null;",
        "}"
      ].join("\n")
    });
    const hookFindings = hooksResult.findings.filter((f) =>
      f.ruleId.includes("rules-of-hooks")
    );
    expect(hookFindings).toHaveLength(1);
    expect(hookFindings[0]?.ruleId).toBe("ESLINT-react-hooks/rules-of-hooks");
    expect(hookFindings[0]?.severity).toBe("High");

    const xssResult = reviewCode({
      filename: "Comment.tsx",
      code: "export function Comment({ html }: { html: string }) { return <div dangerouslySetInnerHTML={{ __html: html }} />; }"
    });
    const xss = xssResult.findings.find((f) =>
      f.ruleId.includes("dangerously-set-innerhtml")
    );
    expect(xss?.severity).toBe("High");
    expect(xss?.category).toBe("security");
  });

  it("detects literal-path sync fs calls inside handlers/async functions without flagging startup or sync helpers", () => {
    const handlerBad = reviewCode({
      filename: "handler.ts",
      code: [
        "import { readFileSync } from 'node:fs';",
        "export function handleRequest(_req: unknown, res: { end: (s: string) => void }) {",
        "  const body = readFileSync('/etc/app/template.html', 'utf8');",
        "  res.end(body);",
        "}"
      ].join("\n")
    });
    expect(
      handlerBad.findings.some(
        (f) =>
          f.ruleId === "PERF-SYNC-FS-IN-HANDLER" &&
          f.category === "performance" &&
          f.severity === "Medium" &&
          f.line === 3
      )
    ).toBe(true);

    const asyncBad = reviewCode({
      filename: "async-svc.ts",
      code: [
        "import * as fs from 'node:fs';",
        "export async function loadData() {",
        "  return fs.readFileSync('/etc/app/data.json', 'utf8');",
        "}"
      ].join("\n")
    });
    expect(
      asyncBad.findings.some((f) => f.ruleId === "PERF-SYNC-FS-IN-HANDLER")
    ).toBe(true);

    const safeStartup = reviewCode({
      filename: "startup.ts",
      code: [
        "import { readFileSync } from 'node:fs';",
        "export const TEMPLATE = readFileSync('/etc/app/template.html', 'utf8');",
        "export function readConfigSync() {",
        "  return readFileSync('/etc/app/config.json', 'utf8');",
        "}"
      ].join("\n")
    });
    expect(
      safeStartup.findings.some((f) => f.ruleId === "PERF-SYNC-FS-IN-HANDLER")
    ).toBe(false);
  });
});
