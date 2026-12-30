import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import App from "./App";

describe("ReviewPilot web UI", () => {
  it("renders single-file and PR diff mode switcher without runtime errors", () => {
    const html = renderToStaticMarkup(<App />);
    expect(html).toContain("ReviewPilot");
    expect(html).toContain("PR REVIEW");
    expect(html).toContain("Single File");
    expect(html).toContain("PR Diff");
    expect(html).toContain("Review code");
    expect(html).toContain("GitHub pull request dashboard");
    expect(html).toContain("Checking GitHub");
  });
});
