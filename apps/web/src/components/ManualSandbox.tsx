import { useMemo, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  FileCode2,
  GitPullRequest,
  LoaderCircle
} from "lucide-react";
import { buildManualReviewHeaders, readCsrfToken } from "../api/client";
import type { DashboardUser, Severity } from "../api/types";

type Finding = {
  id: string;
  filePath?: string;
  ruleId: string;
  title: string;
  severity: Severity;
  confidence?: number | null;
  line: number;
  column: number;
  evidence: string;
  explanation: string;
  suggestion: string;
  source: "deterministic" | "ai";
};

type CodeStrengthScore = {
  score: number;
  measuredWeight: number;
  unavailableWeight: number;
  dimensions: Record<
    string,
    { id: string; label: string; score: number | null; status: string }
  >;
};

type Review = {
  filename: string;
  findings: Finding[];
  summary: string;
  prRisk: string;
  codeStrength?: CodeStrengthScore;
  linesReviewed: number;
  limitations: string[];
  aiReviewStatus: "completed" | "skipped" | "unavailable";
  aiReviewMessage: string;
};

const sample = `function renderUserMessage(userInput: string) {
  const panel = document.querySelector("#message");
  if (panel) {
    panel.innerHTML = userInput;
  }
}

function runExpression(expression: string) {
  return eval(expression);
}`;

const sampleDiff = `diff --git a/src/api/payments/checkout.ts b/src/api/payments/checkout.ts
--- a/src/api/payments/checkout.ts
+++ b/src/api/payments/checkout.ts
@@ -2,3 +2,4 @@ export interface Order { amount: number; }
 export function chargeOrder(order: Order, discountExpr: string): number {
+  const dynamicRate = eval(discountExpr);
+  return order.amount * dynamicRate;
 }`;

const sampleRepoFiles = JSON.stringify(
  {
    "src/api/payments/checkout.ts": [
      "export interface Order { amount: number; }",
      "export function chargeOrder(order: Order, discountExpr: string): number {",
      "  const dynamicRate = eval(discountExpr);",
      "  return order.amount * dynamicRate;",
      "}"
    ].join("\n")
  },
  null,
  2
);

export function ManualSandbox({ dashboardUser }: { dashboardUser: DashboardUser | null }) {
  const [mode, setMode] = useState<"single" | "diff">("single");
  const [filename, setFilename] = useState("src/example.ts");
  const [code, setCode] = useState(sample);
  const [review, setReview] = useState<Review | null>(null);
  const [diffText, setDiffText] = useState(sampleDiff);
  const [filesJson, setFilesJson] = useState(sampleRepoFiles);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  const activeFindings = review?.findings ?? [];
  const counts = useMemo(() => {
    const c = { Critical: 0, High: 0, Medium: 0, Low: 0, Info: 0 };
    for (const f of activeFindings) c[f.severity]++;
    return c;
  }, [activeFindings]);

  async function runReview() {
    setLoading(true);
    setError("");
    setReview(null);
    const csrfToken = readCsrfToken();
    if (dashboardUser && !csrfToken) {
      setError("Your security token is missing. Refresh and try again.");
      setLoading(false);
      return;
    }
    const headers = buildManualReviewHeaders(csrfToken);

    try {
      if (mode === "single") {
        const res = await fetch("/api/review", {
          method: "POST",
          credentials: "same-origin",
          headers,
          body: JSON.stringify({ filename, code })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          throw new Error(
            res.status === 401
              ? "Sign in with GitHub to run manual reviews."
              : (data.error ?? "Review failed")
          );
        }
        setReview(data as Review);
      } else {
        const files = JSON.parse(filesJson) as Record<string, string>;
        const res = await fetch("/api/review/diff", {
          method: "POST",
          credentials: "same-origin",
          headers,
          body: JSON.stringify({ diff: diffText, files })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          throw new Error(data.message ?? data.error ?? "PR diff review failed");
        }
        setReview(data as Review);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not reach the API.");
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="page-stack">
      <div className="page-header">
        <div>
          <h2>Manual Review Sandbox</h2>
          <p>Run ad-hoc single-file or unified diff reviews using the ReviewPilot engine.</p>
        </div>
        <div className="mode-tabs">
          <button
            type="button"
            className={`mode-tab ${mode === "single" ? "active" : ""}`}
            onClick={() => setMode("single")}
          >
            Single File
          </button>
          <button
            type="button"
            className={`mode-tab ${mode === "diff" ? "active" : ""}`}
            onClick={() => setMode("diff")}
          >
            PR Diff
          </button>
        </div>
      </div>

      <div className="workspace">
        <div className="panel editor-panel">
          <div className="panel-head">
            <div className="panel-title">
              {mode === "single" ? <FileCode2 size={16} /> : <GitPullRequest size={16} />}
              {mode === "single" ? "Source Input" : "Unified Diff & Files"}
            </div>
          </div>

          {mode === "single" ? (
            <>
              <label className="field-label">FILENAME</label>
              <input
                className="filename-input"
                value={filename}
                onChange={(e) => setFilename(e.target.value)}
              />
              <label className="field-label code-label">CODE</label>
              <textarea value={code} onChange={(e) => setCode(e.target.value)} />
            </>
          ) : (
            <>
              <label className="field-label">UNIFIED DIFF</label>
              <textarea
                className="compact-textarea"
                value={diffText}
                onChange={(e) => setDiffText(e.target.value)}
              />
              <label className="field-label code-label">REPOSITORY FILES (JSON)</label>
              <textarea
                className="compact-textarea"
                value={filesJson}
                onChange={(e) => setFilesJson(e.target.value)}
              />
            </>
          )}

          <div className="editor-footer">
            <span>{review ? `${activeFindings.length} finding(s)` : "Ready"}</span>
            <button
              type="button"
              className="review-button"
              disabled={loading}
              onClick={() => void runReview()}
            >
              {loading && <LoaderCircle size={14} className="spin" />}
              Review code
            </button>
          </div>
        </div>

        <div className="results-column">
          {error && (
            <div className="error-box" role="alert">
              <AlertTriangle size={18} />
              <div>
                <strong>Review failed</strong>
                <p>{error}</p>
              </div>
            </div>
          )}

          {!review && !error && (
            <div className="panel empty-state">
              <div className="empty-icon">
                <CheckCircle2 size={22} />
              </div>
              <h2>Ready to review</h2>
              <p>Submit a source snippet or PR diff to inspect findings, severities, and Code Strength.</p>
            </div>
          )}

          {review && (
            <>
              <div className="panel risk-card">
                <div>
                  <div className="stat-label">PR RISK</div>
                  <div className="risk-caption">{review.aiReviewMessage}</div>
                </div>
                <span className={`risk-badge risk-${review.prRisk.toLowerCase()}`}>
                  {review.prRisk}
                </span>
                <div className="risk-summary">{review.summary}</div>
                <div className="metric-row">
                  {(["Critical", "High", "Medium", "Low", "Info"] as const).map((sev) => (
                    <div className="metric" key={sev}>
                      <span className={`metric-dot dot-${sev.toLowerCase()}`} />
                      <strong>{counts[sev]}</strong>
                      <span>{sev}</span>
                    </div>
                  ))}
                </div>
              </div>

              {activeFindings.map((f) => (
                <article className="panel finding" key={f.id}>
                  <div className="finding-top">
                    <span className={`severity severity-${f.severity.toLowerCase()}`}>
                      {f.severity}
                    </span>
                    <span className="rule-id">{f.ruleId}</span>
                    <span className="line-number">Line {f.line}</span>
                  </div>
                  <h3>{f.title}</h3>
                  {f.evidence && <pre className="evidence">{f.evidence}</pre>}
                  <p>{f.explanation}</p>
                  <div className="suggestion">
                    <strong>Suggestion</strong>
                    <p>{f.suggestion}</p>
                  </div>
                </article>
              ))}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
