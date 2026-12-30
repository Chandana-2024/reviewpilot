import { useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  Bug,
  CheckCircle2,
  Code2,
  FileCode2,
  GitPullRequest,
  LoaderCircle,
  ShieldCheck
} from "lucide-react";

type Finding = {
  id: string;
  filePath?: string;
  ruleId: string;
  title: string;
  severity: "Critical" | "High" | "Medium" | "Low" | "Info";
  confidence?: number | null;
  line: number;
  column: number;
  inlineCommentLine?: number;
  diffScope?: "added" | "context" | "unchanged";
  preExisting?: boolean;
  analyzer?: string;
  evidence: string;
  explanation: string;
  suggestion: string;
  source: "deterministic" | "ai";
};

type CodeStrengthDimension = {
  id: string;
  label: string;
  weight: number;
  score: number | null;
  status: "measured" | "unavailable";
  reason: string;
};

type CodeStrengthScore = {
  score: number;
  measuredWeight: number;
  unavailableWeight: number;
  dimensions: Record<string, CodeStrengthDimension>;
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

type DiffReview = {
  repositoryId?: string;
  reviewMode: string;
  diffStats: { filesChanged: number; additions: number; deletions: number };
  fileStatuses: Array<{
    path: string;
    changeType: string;
    status: string;
    reason?: string;
    addedLinesCount: number;
    findingCount: number;
    preExistingExcludedCount: number;
  }>;
  skippedFiles: Array<{
    path: string;
    changeType: string;
    reason: string;
    matchedRule: string;
  }>;
  analyzerStatuses: Array<{
    analyzer: string;
    status: string;
    findingCount: number;
    durationMs: number;
    reason?: string;
  }>;
  contextSummaries: Array<{
    filePath: string;
    tokenBudget: number;
    estimatedTokens: number;
    includedCount: number;
    excludedCount: number;
    redactedSecretsCount: number;
    callersCount: number;
    calleesCount: number;
    relatedTestsCount: number;
  }>;
  findings: Finding[];
  preExistingFindingsCount: number;
  summary: string;
  prRisk: string;
  codeStrength: CodeStrengthScore;
  aiReviewStatus: "completed" | "skipped" | "unavailable";
  aiReviewMessage: string;
  limitations: string[];
};

type DashboardUser = {
  id: string;
  login: string;
  installationCount: number;
  installUrl: string | null;
};

type DashboardInstallation = {
  id: number;
  accountLogin: string;
  accountType: string;
};

type DashboardRepository = {
  id: number;
  owner: string;
  name: string;
  fullName: string;
  isPrivate: boolean;
};

type DashboardPullRequest = {
  number: number;
  title: string;
  headSha: string;
  headRef: string;
  baseRef: string;
  draft: boolean;
};

type DashboardReview = {
  id: string;
  repository: string;
  pullRequestNumber: number;
  headSha: string;
  riskLevel: string;
  codeStrengthScore: number;
  summary: string;
  createdAt: string;
  findings: Array<{
    id: string;
    filePath: string;
    line: number;
    ruleId: string;
    title: string;
    severity: string;
    description: string;
    recommendation: string;
  }>;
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
 }
diff --git a/dist/bundle.js b/dist/bundle.js
--- a/dist/bundle.js
+++ b/dist/bundle.js
@@ -1 +1 @@
-old
+eval("compiled");`;

const sampleRepoFiles = JSON.stringify(
  {
    "tsconfig.json": JSON.stringify(
      {
        compilerOptions: {
          target: "ES2022",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          strict: true
        }
      },
      null,
      2
    ),
    "src/api/payments/checkout.ts": [
      "export interface Order { amount: number; }",
      "export function chargeOrder(order: Order, discountExpr: string): number {",
      "  const dynamicRate = eval(discountExpr);",
      "  return order.amount * dynamicRate;",
      "}"
    ].join("\n"),
    "dist/bundle.js": 'eval("compiled");'
  },
  null,
  2
);

const severityOrder: Finding["severity"][] = [
  "Critical",
  "High",
  "Medium",
  "Low",
  "Info"
];

export default function App() {
  const [mode, setMode] = useState<"single" | "diff">("single");
  const [filename, setFilename] = useState("src/example.ts");
  const [code, setCode] = useState(sample);
  const [review, setReview] = useState<Review | null>(null);

  const [repositoryId, setRepositoryId] = useState("Chandana-2024/reviewpilot");
  const [reviewMode, setReviewMode] = useState<"changed-lines" | "hybrid" | "full-file">("changed-lines");
  const [diffText, setDiffText] = useState(sampleDiff);
  const [filesJson, setFilesJson] = useState(sampleRepoFiles);
  const [diffReview, setDiffReview] = useState<DiffReview | null>(null);

  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [dashboardUser, setDashboardUser] = useState<DashboardUser | null>(null);
  const [authLoading, setAuthLoading] = useState(true);
  const [dashboardError, setDashboardError] = useState("");
  const [dashboardMessage, setDashboardMessage] = useState("");
  const [installations, setInstallations] = useState<DashboardInstallation[]>([]);
  const [selectedInstallationId, setSelectedInstallationId] = useState("");
  const [repositories, setRepositories] = useState<DashboardRepository[]>([]);
  const [selectedRepository, setSelectedRepository] = useState("");
  const [pullRequests, setPullRequests] = useState<DashboardPullRequest[]>([]);
  const [reviewHistory, setReviewHistory] = useState<DashboardReview[]>([]);
  const [dashboardLoading, setDashboardLoading] = useState(false);

  async function dashboardRequest<T>(
    url: string,
    init?: RequestInit
  ): Promise<T> {
    const response = await fetch(url, {
      credentials: "same-origin",
      ...init
    });
    const data = (await response.json().catch(() => ({}))) as {
      error?: string;
    };
    if (!response.ok) {
      throw Object.assign(new Error(data.error ?? "Dashboard request failed."), {
        status: response.status
      });
    }
    return data as T;
  }

  useEffect(() => {
    let cancelled = false;
    void dashboardRequest<{
      authenticated: boolean;
      user?: DashboardUser;
    }>("/api/auth/me")
      .then((data) => {
        if (!cancelled && data.authenticated && data.user) {
          setDashboardUser(data.user);
        }
      })
      .catch((requestError: unknown) => {
        if (
          !cancelled &&
          !(requestError instanceof Error && "status" in requestError &&
            requestError.status === 401)
        ) {
          setDashboardError(
            requestError instanceof Error
              ? requestError.message
              : "Could not check GitHub login."
          );
        }
      })
      .finally(() => {
        if (!cancelled) setAuthLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!dashboardUser) return;
    let cancelled = false;
    setDashboardLoading(true);
    setDashboardError("");
    void Promise.all([
      dashboardRequest<{ installations: DashboardInstallation[] }>(
        "/api/dashboard/installations"
      ),
      dashboardRequest<{ reviews: DashboardReview[] }>(
        "/api/dashboard/reviews?limit=25"
      )
    ])
      .then(([installationData, reviewData]) => {
        if (cancelled) return;
        setInstallations(installationData.installations);
        setReviewHistory(reviewData.reviews);
        setSelectedInstallationId((current) =>
          current || String(installationData.installations[0]?.id ?? "")
        );
      })
      .catch((requestError: unknown) => {
        if (!cancelled) {
          setDashboardError(
            requestError instanceof Error
              ? requestError.message
              : "Could not load GitHub dashboard."
          );
        }
      })
      .finally(() => {
        if (!cancelled) setDashboardLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [dashboardUser]);

  useEffect(() => {
    if (!selectedInstallationId) {
      setRepositories([]);
      setSelectedRepository("");
      return;
    }
    let cancelled = false;
    const installationPath = encodeURIComponent(selectedInstallationId);
    void dashboardRequest<{ repositories: DashboardRepository[] }>(
      `/api/dashboard/installations/${installationPath}/repositories`
    )
      .then((data) => {
        if (cancelled) return;
        setRepositories(data.repositories);
        setSelectedRepository((current) =>
          data.repositories.some((repo) => repo.fullName === current)
            ? current
            : (data.repositories[0]?.fullName ?? "")
        );
      })
      .catch((requestError: unknown) => {
        if (!cancelled) {
          setRepositories([]);
          setSelectedRepository("");
          setDashboardError(
            requestError instanceof Error
              ? requestError.message
              : "Could not load repositories."
          );
        }
      });
    return () => {
      cancelled = true;
    };
  }, [selectedInstallationId]);

  useEffect(() => {
    if (!selectedInstallationId || !selectedRepository) {
      setPullRequests([]);
      return;
    }
    let cancelled = false;
    const [owner, repo] = selectedRepository.split("/");
    if (!owner || !repo) return;
    const url =
      `/api/dashboard/installations/${encodeURIComponent(selectedInstallationId)}` +
      `/repositories/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls`;
    void dashboardRequest<{ pullRequests: DashboardPullRequest[] }>(url)
      .then((data) => {
        if (!cancelled) setPullRequests(data.pullRequests);
      })
      .catch((requestError: unknown) => {
        if (!cancelled) {
          setPullRequests([]);
          setDashboardError(
            requestError instanceof Error
              ? requestError.message
              : "Could not load pull requests."
          );
        }
      });
    return () => {
      cancelled = true;
    };
  }, [selectedInstallationId, selectedRepository]);

  async function requestPullRequestReview(
    pullRequest: DashboardPullRequest
  ): Promise<void> {
    if (!selectedInstallationId || !selectedRepository) return;
    const [owner, repo] = selectedRepository.split("/");
    if (!owner || !repo) return;
    const csrfCookie = document.cookie
      .split("; ")
      .find((cookie) => cookie.startsWith("reviewpilot_csrf="))
      ?.slice("reviewpilot_csrf=".length);
    if (!csrfCookie) {
      setDashboardError("Your security token is missing. Refresh and try again.");
      return;
    }
    setDashboardError("");
    setDashboardMessage("");
    try {
      const response = await dashboardRequest<{ duplicate: boolean }>(
        `/api/dashboard/installations/${encodeURIComponent(selectedInstallationId)}` +
          `/repositories/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}` +
          `/pulls/${pullRequest.number}/review`,
        {
          method: "POST",
          headers: { "x-csrf-token": decodeURIComponent(csrfCookie) }
        }
      );
      setDashboardMessage(
        response.duplicate
          ? "This pull request already has a review job for its current commit."
          : `Review queued for ${selectedRepository} #${pullRequest.number}.`
      );
    } catch (requestError) {
      setDashboardError(
        requestError instanceof Error
          ? requestError.message
          : "Could not queue the pull request review."
      );
    }
  }

  async function logoutFromGitHub(): Promise<void> {
    const csrfCookie = document.cookie
      .split("; ")
      .find((cookie) => cookie.startsWith("reviewpilot_csrf="))
      ?.slice("reviewpilot_csrf=".length);
    if (!csrfCookie) {
      setDashboardError("Your security token is missing. Refresh and try again.");
      return;
    }
    try {
      await dashboardRequest("/api/auth/logout", {
        method: "POST",
        headers: { "x-csrf-token": decodeURIComponent(csrfCookie) }
      });
      setDashboardUser(null);
      setInstallations([]);
      setRepositories([]);
      setPullRequests([]);
      setReviewHistory([]);
      setSelectedInstallationId("");
      setSelectedRepository("");
    } catch (requestError) {
      setDashboardError(
        requestError instanceof Error
          ? requestError.message
          : "Could not sign out."
      );
    }
  }

  const activeFindings =
    mode === "single" ? review?.findings ?? [] : diffReview?.findings ?? [];

  const deterministicFindings = activeFindings.filter(
    (f) => f.source === "deterministic"
  );
  const aiFindings = activeFindings.filter((f) => f.source === "ai");

  const counts = useMemo(() => {
    const result = {
      Critical: 0,
      High: 0,
      Medium: 0,
      Low: 0,
      Info: 0
    };

    activeFindings.forEach((finding) => {
      result[finding.severity]++;
    });

    return result;
  }, [activeFindings]);

  async function runReview() {
    setLoading(true);
    setError("");

    if (mode === "single") {
      setReview(null);
      try {
        const response = await fetch("/api/review", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ filename, code })
        });
        const data = await response.json();
        if (!response.ok) {
          throw new Error(data.error ?? "Review failed");
        }
        setReview(data as Review);
      } catch (err) {
        setError(
          err instanceof Error
            ? err.message
            : "Could not reach the API. Is the server running?"
        );
      } finally {
        setLoading(false);
      }
      return;
    }

    setDiffReview(null);
    try {
      let parsedFiles: Record<string, string>;
      try {
        parsedFiles = JSON.parse(filesJson) as Record<string, string>;
      } catch {
        throw new Error("Repository snapshot must be valid JSON mapping paths to file strings.");
      }

      const response = await fetch("/api/review/diff", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          repositoryId: repositoryId.trim() || undefined,
          diff: diffText,
          files: parsedFiles,
          config: { reviewMode }
        })
      });
      const data = await response.json();
      if (!response.ok) {
        throw new Error(data.message ?? data.error ?? "PR diff review failed");
      }
      setDiffReview(data as DiffReview);
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : "Could not reach the API. Is the server running?"
      );
    } finally {
      setLoading(false);
    }
  }

  const aiStatusTitle = {
    completed: "AI review completed",
    skipped: "AI review skipped",
    unavailable: "AI review unavailable"
  } as const;

  const activeResult = mode === "single" ? review : diffReview;
  const activeCodeStrength =
    mode === "single" ? review?.codeStrength : diffReview?.codeStrength;

  return (
    <main className="shell">
      <header className="topbar">
        <div className="brand-mark">
          <Code2 size={21} />
        </div>

        <div>
          <div className="brand-name">
            ReviewPilot <span className="phase">PR REVIEW</span>
          </div>
          <div className="brand-subtitle">
            PR Diff Intelligence &amp; JavaScript / TypeScript review engine
          </div>
        </div>

        {authLoading ? (
          <div className="local-pill">Checking GitHub…</div>
        ) : dashboardUser ? (
          <div className="auth-actions">
            <span className="local-pill">
              <span />
              @{dashboardUser.login}
            </span>
            <button className="secondary-button" onClick={() => void logoutFromGitHub()}>
              Sign out
            </button>
          </div>
        ) : (
          <a className="review-button" href="/api/auth/github">
            Connect GitHub
          </a>
        )}
      </header>

      <section className="intro">
        <div className="eyebrow">
          <ShieldCheck size={15} /> EVIDENCE-FIRST CODE REVIEW
        </div>

        <h1>
          Find the bugs before
          <br />
          <span>they find production.</span>
        </h1>

        <p>
          Combine deterministic code checks, AST repository context, and
          AI-assisted review for actionable findings, changed-line evidence,
          and practical remediation guidance.
        </p>
      </section>

      <section className="dashboard-panel panel">
        <div className="dashboard-heading">
          <div>
            <h2>GitHub pull request dashboard</h2>
            <p>Choose an installed repository, review an open PR, and inspect saved results.</p>
          </div>
          {dashboardUser?.installUrl && (
            <a
              className="secondary-button"
              href={dashboardUser.installUrl}
              target="_blank"
              rel="noreferrer"
            >
              Install ReviewPilot
            </a>
          )}
        </div>

        {!authLoading && !dashboardUser && (
          <div className="dashboard-empty">
            <p>Sign in with GitHub to browse repositories and persisted review history.</p>
            <a className="review-button" href="/api/auth/github">
              Sign in with GitHub
            </a>
          </div>
        )}

        {dashboardUser && (
          <>
            {installations.length === 0 ? (
              <div className="dashboard-empty">
                <p>
                  No active ReviewPilot installation is linked to this account.
                  Install the GitHub App, then sign in again to refresh access.
                </p>
              </div>
            ) : (
              <div className="dashboard-selectors">
                <label>
                  <span className="field-label">GITHUB ACCOUNT</span>
                  <select
                    className="filename-input"
                    value={selectedInstallationId}
                    onChange={(event) => {
                      setSelectedInstallationId(event.target.value);
                      setDashboardError("");
                    }}
                  >
                    {installations.map((installation) => (
                      <option key={installation.id} value={installation.id}>
                        {installation.accountLogin} ({installation.accountType})
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  <span className="field-label">REPOSITORY</span>
                  <select
                    className="filename-input"
                    value={selectedRepository}
                    onChange={(event) => {
                      setSelectedRepository(event.target.value);
                      setDashboardError("");
                    }}
                  >
                    {repositories.map((repository) => (
                      <option key={repository.id} value={repository.fullName}>
                        {repository.fullName}{repository.isPrivate ? " (private)" : ""}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
            )}

            {dashboardLoading && <p className="meta-sub">Loading GitHub data…</p>}
            {dashboardError && (
              <div className="dashboard-alert" role="alert">{dashboardError}</div>
            )}
            {dashboardMessage && (
              <div className="dashboard-success" role="status">{dashboardMessage}</div>
            )}

            {installations.length > 0 && (
              <div className="dashboard-columns">
                <section>
                  <h3>Open pull requests</h3>
                  {pullRequests.length === 0 ? (
                    <p className="meta-sub">No open pull requests found for this repository.</p>
                  ) : (
                    <div className="dashboard-list">
                      {pullRequests.map((pullRequest) => (
                        <article className="dashboard-item" key={pullRequest.number}>
                          <div>
                            <strong>#{pullRequest.number} {pullRequest.title}</strong>
                            <p>
                              {pullRequest.headRef} → {pullRequest.baseRef}
                              {pullRequest.draft ? " · Draft" : ""}
                            </p>
                          </div>
                          <button
                            className="review-button"
                            onClick={() => void requestPullRequestReview(pullRequest)}
                          >
                            Queue review
                          </button>
                        </article>
                      ))}
                    </div>
                  )}
                </section>
                <section>
                  <h3>Recent saved reviews</h3>
                  {reviewHistory.length === 0 ? (
                    <p className="meta-sub">No saved reviews yet.</p>
                  ) : (
                    <div className="dashboard-list">
                      {reviewHistory.map((item) => (
                        <details className="dashboard-item history-item" key={item.id}>
                          <summary>
                            <strong>{item.repository} #{item.pullRequestNumber}</strong>
                            <span className={`risk-badge risk-${item.riskLevel.toLowerCase()}`}>
                              {item.riskLevel}
                            </span>
                            <p>
                              Code Strength {item.codeStrengthScore}/100 ·{" "}
                              {new Date(item.createdAt).toLocaleString()}
                            </p>
                            <p>{item.summary}</p>
                          </summary>
                          {item.findings.map((finding) => (
                            <div className="history-finding" key={finding.id}>
                              <strong>{finding.severity}: {finding.title}</strong>
                              <p>{finding.filePath}:{finding.line} · {finding.description}</p>
                              <p>{finding.recommendation}</p>
                            </div>
                          ))}
                        </details>
                      ))}
                    </div>
                  )}
                </section>
              </div>
            )}
          </>
        )}
      </section>

      <section className="workspace">
        <div className="editor-panel panel">
          <div className="panel-head">
            <div className="panel-title">
              {mode === "single" ? (
                <>
                  <FileCode2 size={17} /> Source file
                </>
              ) : (
                <>
                  <GitPullRequest size={17} /> Pull Request diff
                </>
              )}
            </div>

            <div className="mode-tabs" role="tablist" aria-label="Review mode">
              <button
                type="button"
                className={`mode-tab ${mode === "single" ? "active" : ""}`}
                onClick={() => {
                  setMode("single");
                  setError("");
                }}
              >
                Single File
              </button>
              <button
                type="button"
                className={`mode-tab ${mode === "diff" ? "active" : ""}`}
                onClick={() => {
                  setMode("diff");
                  setError("");
                }}
              >
                PR Diff
              </button>
            </div>
          </div>

          {mode === "single" ? (
            <>
              <label className="field-label" htmlFor="filename">
                FILE PATH
              </label>

              <input
                id="filename"
                className="filename-input"
                value={filename}
                onChange={(event) => setFilename(event.target.value)}
                maxLength={200}
              />

              <label className="field-label code-label" htmlFor="source">
                SOURCE CODE
              </label>

              <textarea
                id="source"
                spellCheck={false}
                value={code}
                onChange={(event) => setCode(event.target.value)}
              />

              <div className="editor-footer">
                <span>
                  {code.split(/\r?\n/).length} lines ·{" "}
                  {new TextEncoder().encode(code).length.toLocaleString()} bytes
                </span>

                <button
                  className="review-button"
                  onClick={runReview}
                  disabled={loading || !code.trim() || !filename.trim()}
                >
                  {loading ? (
                    <>
                      <LoaderCircle className="spin" size={16} />
                      Reviewing…
                    </>
                  ) : (
                    <>
                      <ShieldCheck size={16} />
                      Review code
                    </>
                  )}
                </button>
              </div>
            </>
          ) : (
            <>
              <div className="field-row">
                <div>
                  <label className="field-label" htmlFor="repo-id">
                    REPOSITORY ID
                  </label>
                  <input
                    id="repo-id"
                    className="filename-input"
                    value={repositoryId}
                    onChange={(event) => setRepositoryId(event.target.value)}
                  />
                </div>
                <div>
                  <label className="field-label" htmlFor="review-mode">
                    ANALYSIS MODE
                  </label>
                  <select
                    id="review-mode"
                    className="filename-input"
                    value={reviewMode}
                    onChange={(event) =>
                      setReviewMode(
                        event.target.value as
                          | "changed-lines"
                          | "hybrid"
                          | "full-file"
                      )
                    }
                  >
                    <option value="changed-lines">Changed lines (default)</option>
                    <option value="hybrid">Hybrid (changed + hunk context)</option>
                    <option value="full-file">Full file</option>
                  </select>
                </div>
              </div>

              <label className="field-label" htmlFor="pr-diff">
                UNIFIED GIT DIFF
              </label>
              <textarea
                id="pr-diff"
                className="compact-textarea"
                spellCheck={false}
                value={diffText}
                onChange={(event) => setDiffText(event.target.value)}
              />

              <label className="field-label code-label" htmlFor="repo-files">
                REPOSITORY SNAPSHOT FILES (JSON)
              </label>
              <textarea
                id="repo-files"
                className="compact-textarea"
                spellCheck={false}
                value={filesJson}
                onChange={(event) => setFilesJson(event.target.value)}
              />

              <div className="editor-footer">
                <span>{diffText.split(/\r?\n/).length} diff lines</span>

                <button
                  className="review-button"
                  onClick={runReview}
                  disabled={loading || !diffText.trim() || !filesJson.trim()}
                >
                  {loading ? (
                    <>
                      <LoaderCircle className="spin" size={16} />
                      Reviewing PR…
                    </>
                  ) : (
                    <>
                      <GitPullRequest size={16} />
                      Review PR diff
                    </>
                  )}
                </button>
              </div>
            </>
          )}

          <p className="privacy-note">
            <ShieldCheck size={14} /> Code is analyzed as text; ReviewPilot
            never executes submitted repository code.
          </p>
        </div>

        <div className="results-column">
          {!activeResult && !error && (
            <div className="empty-state panel">
              <div className="empty-icon">
                <Bug size={25} />
              </div>

              <h2>Your review starts here</h2>

              <p>
                Run a single-file review or switch to PR Diff mode to inspect
                multi-file changed lines, AST context, and Code Strength.
              </p>

              <div className="check-row">
                <CheckCircle2 size={15} /> Unified diff &amp; changed-line mapping
              </div>
              <div className="check-row">
                <CheckCircle2 size={15} /> TypeScript diagnostics &amp; AST context
              </div>
              <div className="check-row">
                <CheckCircle2 size={15} /> Weighted Code Strength &amp; PR risk
              </div>
            </div>
          )}

          {error && (
            <div className="error-box" role="alert">
              <AlertTriangle size={19} />
              <div>
                <strong>Review could not run</strong>
                <p>{error}</p>
              </div>
            </div>
          )}

          {activeResult && (
            <>
              <div className="risk-card panel">
                <div>
                  <div className="panel-title">
                    <ShieldCheck size={17} /> Final PR risk
                  </div>

                  <div className="risk-caption">
                    {activeResult.aiReviewStatus === "completed"
                      ? "Based on merged deterministic, static, and verified AI findings"
                      : "Based on deterministic & available static analyzers"}
                  </div>
                </div>

                <span
                  className={`risk-badge risk-${activeResult.prRisk.toLowerCase()}`}
                >
                  {activeResult.prRisk}
                </span>

                <div className="risk-summary">{activeResult.summary}</div>

                <div className="metric-row">
                  {severityOrder.map((severity) => (
                    <div className="metric" key={severity}>
                      <span
                        className={`metric-dot dot-${severity.toLowerCase()}`}
                      />
                      <strong>{counts[severity]}</strong>
                      <span>{severity}</span>
                    </div>
                  ))}
                </div>
              </div>

              {activeCodeStrength && (
                <div className="panel section-card">
                  <div className="strength-score-row">
                    <h3>Code Strength Score</h3>
                    <span className="strength-big">
                      {activeCodeStrength.score}/100
                    </span>
                  </div>
                  <div className="meta-sub" style={{ marginBottom: 10 }}>
                    Measured weight: {activeCodeStrength.measuredWeight}% ·
                    Unavailable: {activeCodeStrength.unavailableWeight}%
                  </div>
                  <div className="dim-grid">
                    {Object.values(activeCodeStrength.dimensions).map((dim) => (
                      <div className="dim-item" key={dim.id}>
                        <span>
                          {dim.label} ({dim.weight}%)
                        </span>
                        {dim.status === "measured" && dim.score !== null ? (
                          <strong>{dim.score}</strong>
                        ) : (
                          <span className="dim-unavailable">Unavailable</span>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {mode === "diff" && diffReview && (
                <>
                  <div className="panel section-card">
                    <h3>Changed Files ({diffReview.fileStatuses.length})</h3>
                    <div className="status-list">
                      {diffReview.fileStatuses.map((fs) => (
                        <div className="status-row" key={fs.path}>
                          <div>
                            <strong>{fs.path}</strong>
                            <div className="meta-sub">
                              {fs.changeType} · +{fs.addedLinesCount} line(s) ·{" "}
                              {fs.findingCount} finding(s)
                              {fs.preExistingExcludedCount > 0
                                ? ` · ${fs.preExistingExcludedCount} pre-existing excluded`
                                : ""}
                              {fs.reason ? ` · ${fs.reason}` : ""}
                            </div>
                          </div>
                          <span className={`status-pill pill-${fs.status}`}>
                            {fs.status}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>

                  {diffReview.skippedFiles.length > 0 && (
                    <div className="panel section-card">
                      <h3>Skipped Files ({diffReview.skippedFiles.length})</h3>
                      <div className="status-list">
                        {diffReview.skippedFiles.map((sf) => (
                          <div className="status-row" key={sf.path}>
                            <div>
                              <strong>{sf.path}</strong>
                              <div className="meta-sub">{sf.reason}</div>
                            </div>
                            <span className="status-pill pill-skipped">
                              skipped
                            </span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  <div className="panel section-card">
                    <h3>Analyzer Availability</h3>
                    <div className="status-list">
                      {diffReview.analyzerStatuses.map((an) => (
                        <div className="status-row" key={an.analyzer}>
                          <div>
                            <strong>{an.analyzer}</strong>
                            <div className="meta-sub">
                              {an.findingCount} finding(s) · {an.durationMs}ms
                              {an.reason ? ` · ${an.reason}` : ""}
                            </div>
                          </div>
                          <span className={`status-pill pill-${an.status}`}>
                            {an.status}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>

                  {diffReview.contextSummaries.length > 0 && (
                    <div className="panel section-card">
                      <h3>AST &amp; Token-Budgeted Context</h3>
                      <div className="status-list">
                        {diffReview.contextSummaries.map((ctx) => (
                          <div className="status-row" key={ctx.filePath}>
                            <div>
                              <strong>{ctx.filePath}</strong>
                              <div className="meta-sub">
                                {ctx.estimatedTokens}/{ctx.tokenBudget} tokens ·{" "}
                                {ctx.includedCount} included · {ctx.excludedCount} excluded ·{" "}
                                callers: {ctx.callersCount} · callees: {ctx.calleesCount} · tests:{" "}
                                {ctx.relatedTestsCount}
                                {ctx.redactedSecretsCount > 0
                                  ? ` · ${ctx.redactedSecretsCount} secret(s) redacted`
                                  : ""}
                              </div>
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </>
              )}

              <div className="panel" style={{ padding: "14px 17px" }} role="status" aria-live="polite">
                <strong>{aiStatusTitle[activeResult.aiReviewStatus]}</strong>
                <p style={{ margin: "6px 0 0", fontSize: 12, color: "#9ba8bb" }}>
                  {activeResult.aiReviewMessage}
                </p>
              </div>

              <div className="findings-heading">
                <div>
                  <h2>
                    Findings <span>{activeFindings.length}</span>
                  </h2>
                  <p>
                    {mode === "single" && review
                      ? `${review.filename} · ${review.linesReviewed} lines reviewed`
                      : diffReview
                        ? `${diffReview.diffStats.filesChanged} changed file(s) · +${diffReview.diffStats.additions} / -${diffReview.diffStats.deletions} (${diffReview.reviewMode})`
                        : ""}
                  </p>
                </div>
              </div>

              {activeFindings.length === 0 && (
                <div className="panel clean-state">
                  <CheckCircle2 size={23} />
                  <strong>No findings from enabled rules</strong>
                  <p>
                    A clean result is not proof that the code is bug-free.
                  </p>
                </div>
              )}

              {aiFindings.length > 0 && (
                <section className="ai-findings panel">
                  <div className="panel-head" style={{ padding: "14px 16px 10px", marginBottom: 0 }}>
                    <h2 style={{ fontSize: 15, margin: 0 }}>AI Code Review</h2>
                    <span className="meta-sub">{aiFindings.length} verified finding(s)</span>
                  </div>
                  {aiFindings.map((finding) => (
                    <article className="finding" key={finding.id}>
                      <div className="finding-top">
                        <span className={`severity severity-${finding.severity.toLowerCase()}`}>
                          {finding.severity}
                        </span>
                        <span className="rule-id">{finding.ruleId}</span>
                        {finding.diffScope && (
                          <span className="tag-chip">{finding.diffScope}</span>
                        )}
                        <span className="line-number">
                          {finding.filePath ? `${finding.filePath} ` : ""}
                          L{finding.inlineCommentLine ?? finding.line}:{finding.column}
                        </span>
                      </div>
                      <h3>{finding.title}</h3>
                      <pre className="evidence">
                        <code>{finding.evidence}</code>
                      </pre>
                      <p>{finding.explanation}</p>
                      <div className="suggestion">
                        <strong>Suggested next step</strong>
                        <p>{finding.suggestion}</p>
                      </div>
                      <div className="confidence">
                        AI confidence estimate:{" "}
                        {typeof finding.confidence === "number"
                          ? `${Math.round(finding.confidence * 100)}%`
                          : "Unknown"}
                      </div>
                    </article>
                  ))}
                </section>
              )}

              {deterministicFindings.map((finding) => (
                <article className="finding panel" key={finding.id}>
                  <div className="finding-top">
                    <span className={`severity severity-${finding.severity.toLowerCase()}`}>
                      {finding.severity}
                    </span>
                    <span className="rule-id">{finding.ruleId}</span>
                    {finding.analyzer && (
                      <span className="tag-chip">{finding.analyzer}</span>
                    )}
                    {finding.diffScope && (
                      <span className="tag-chip">{finding.diffScope}</span>
                    )}
                    <span className="line-number">
                      {finding.filePath ? `${finding.filePath} ` : ""}
                      L{finding.inlineCommentLine ?? finding.line}:{finding.column}
                    </span>
                  </div>
                  <h3>{finding.title}</h3>
                  <pre className="evidence">
                    <code>{finding.evidence}</code>
                  </pre>
                  <p>{finding.explanation}</p>
                  <div className="suggestion">
                    <strong>Suggested next step</strong>
                    <p>{finding.suggestion}</p>
                  </div>
                  <div className="confidence">
                    Rule confidence estimate:{" "}
                    {typeof finding.confidence === "number"
                      ? `${Math.round(finding.confidence * 100)}%`
                      : "Unknown"}
                  </div>
                </article>
              ))}

              <div className="panel limitations">
                <strong>Review limitations</strong>
                <ul>
                  {activeResult.limitations.map((item) => (
                    <li key={item}>{item}</li>
                  ))}
                </ul>
              </div>
            </>
          )}
        </div>
      </section>

      <footer>
        AI-assisted review is best-effort · Verify findings before merging ·
        GitHub App integration available
      </footer>
    </main>
  );
}
