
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
});
