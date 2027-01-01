import { useEffect, useMemo, useState } from "react";
import { ArrowLeft, ExternalLink, Search, ShieldAlert } from "lucide-react";
import { dashboardApi } from "../api/client";
import type {
  BenchmarkReportData,
  BenchmarksResponse,
  DashboardInstallation,
  DashboardPullRequest,
  DashboardRepository,
  DashboardReview,
  DashboardUser,
  FindingFeedbackRecord,
  FindingFeedbackVerdict,
  PersistedFinding,
  RepositorySettings,
  Severity,
  UsageResponse
} from "../api/types";
import {
  AlertBanner,
  EmptyState,
  formatDurationMs,
  formatNumberOrUnavailable,
  formatPercent,
  formatUsdOrUnavailable,
  HorizontalBarChart,
  RiskBadge,
  SeverityBadge,
  StatCard,
  StatusPill
} from "./DashboardUi";

const SEVERITIES: Severity[] = ["Critical", "High", "Medium", "Low", "Info"];

const FEEDBACK_OPTIONS: Array<{
  verdict: FindingFeedbackVerdict;
  label: string;
}> = [
  { verdict: "HELPFUL", label: "Helpful" },
  { verdict: "NOT_HELPFUL", label: "Not Helpful" },
  { verdict: "CORRECT", label: "Correct" },
  { verdict: "INCORRECT", label: "Incorrect" },
  { verdict: "FALSE_POSITIVE", label: "False Positive" }
];

/* ================= A. OVERVIEW PAGE ================= */
export function OverviewPage({
  reviews,
  usage,
  repositories,
  loading,
  error,
  onSelectReview,
  onSelectFinding,
  onNavigateRepositories
}: {
  reviews: DashboardReview[];
  usage: UsageResponse | null;
  repositories: DashboardRepository[];
  loading: boolean;
  error: string;
  onSelectReview: (reviewId: string) => void;
  onSelectFinding: (review: DashboardReview, finding: PersistedFinding) => void;
  onNavigateRepositories: () => void;
}) {
  const severityCounts = useMemo(() => {
    const counts = { Critical: 0, High: 0, Medium: 0, Low: 0, Info: 0 };
    for (const r of reviews) {
      for (const f of r.findings) {
        if (f.severity in counts) {
          counts[f.severity as Severity] += 1;
        }
      }
    }
    return counts;
  }, [reviews]);

  const totalReviews = usage ? usage.totalRecords : reviews.length;
  const completedCount = usage
    ? usage.statusCounts.completed
    : reviews.filter((r) => (r.reviewStatus ?? "COMPLETED") === "COMPLETED").length;
  const failedCount = usage
    ? usage.statusCounts.failed
    : reviews.filter((r) => r.reviewStatus === "FAILED").length;
  const pendingOrSuperseded = usage
    ? usage.statusCounts.superseded + usage.statusCounts.other
    : reviews.filter(
        (r) =>
          r.reviewStatus !== undefined &&
          r.reviewStatus !== "COMPLETED" &&
          r.reviewStatus !== "FAILED"
      ).length;

  if (loading) {
    return <p className="meta-sub">Loading dashboard overview…</p>;
  }

  return (
    <div className="page-stack">
      <div className="page-header">
        <div>
          <h2>Overview</h2>
          <p>Live summary of persisted pull request reviews, findings, and usage.</p>
        </div>
      </div>

      {error && <AlertBanner kind="error" message={error} />}

      <div className="stat-grid">
        <StatCard
          label="TOTAL REVIEWS"
          value={totalReviews}
          sublabel={`${repositories.length} accessible repo(s)`}
        />
        <StatCard label="COMPLETED" value={completedCount} />
        <StatCard label="FAILED" value={failedCount} />
        <StatCard label="SUPERSEDED / OTHER" value={pendingOrSuperseded} />
        <StatCard
          label="MEDIAN LATENCY"
          value={formatDurationMs(usage?.latency.medianLatencyMs)}
        />
        <StatCard
          label="TOTAL TOKENS"
          value={formatNumberOrUnavailable(usage?.tokens.totalTokens)}
          sublabel={
            usage?.estimatedCostUsd === null || usage?.estimatedCostUsd === undefined
              ? "Cost unavailable"
              : formatUsdOrUnavailable(usage.estimatedCostUsd)
          }
        />
      </div>

      <div className="dashboard-columns">
        <HorizontalBarChart
          title="Findings by severity"
          items={[
            { label: "Critical", value: severityCounts.Critical, tone: "critical" },
            { label: "High", value: severityCounts.High, tone: "high" },
            { label: "Medium", value: severityCounts.Medium, tone: "medium" },
            { label: "Low", value: severityCounts.Low, tone: "low" },
            { label: "Info", value: severityCounts.Info, tone: "info" }
          ]}
        />

        <div className="panel section-card">
          <h3>Recent repository activity</h3>
          {reviews.length === 0 ? (
            <p className="meta-sub">No persisted reviews yet.</p>
          ) : (
            <div className="dashboard-list">
              {reviews.slice(0, 6).map((item) => (
                <article className="dashboard-item" key={item.id}>
                  <div>
                    <strong>
                      {item.repository} #{item.pullRequestNumber}
                    </strong>
                    <p>
                      Score {item.codeStrengthScore}/100 · {item.findings.length} finding(s) ·{" "}
                      {new Date(item.createdAt).toLocaleString()}
                    </p>
                  </div>
                  <div className="item-actions">
                    <RiskBadge risk={item.riskLevel} />
                    <button
                      type="button"
                      className="secondary-button compact-btn"
                      onClick={() => onSelectReview(item.id)}
                    >
                      Details
                    </button>
                  </div>
                </article>
              ))}
            </div>
          )}
        </div>
      </div>

      {reviews.length === 0 ? (
        <EmptyState
          title="No reviews recorded yet"
          description="Queue a pull request review from an installed repository or deliver a GitHub pull_request webhook."
          action={
            <button
              type="button"
              className="review-button"
              onClick={onNavigateRepositories}
            >
              Go to Repositories
            </button>
          }
        />
      ) : (
        <div className="panel section-card">
          <h3>Recent findings requiring attention</h3>
          <div className="dashboard-list">
            {reviews
              .flatMap((review) =>
                review.findings.slice(0, 2).map((finding) => ({ review, finding }))
              )
              .slice(0, 8)
              .map(({ review, finding }) => (
                <article
                  className="dashboard-item"
                  key={`${review.id}-${finding.id}`}
                >
                  <div>
                    <div className="finding-top">
                      <SeverityBadge severity={finding.severity} />
                      <strong>{finding.title}</strong>
                    </div>
                    <p>
                      {review.repository} #{review.pullRequestNumber} ·{" "}
                      {finding.filePath}:{finding.line} ·{" "}
                      <code>{finding.ruleId}</code>
                    </p>
                  </div>
                  <button
                    type="button"
                    className="secondary-button compact-btn"
                    onClick={() => onSelectFinding(review, finding)}
                  >
                    Inspect
                  </button>
                </article>
              ))}
          </div>
        </div>
      )}
    </div>
  );
}

/* ================= B. REPOSITORY MANAGEMENT PAGE ================= */
export function RepositoriesPage({
  installations,
  selectedInstallationId,
  onSelectInstallation,
  repositories,
  selectedRepository,
  onSelectRepository,
  pullRequests,
  onQueueReview,
  onOpenSettings,
  message,
  error
}: {
  installations: DashboardInstallation[];
  selectedInstallationId: string;
  onSelectInstallation: (id: string) => void;
  repositories: DashboardRepository[];
  selectedRepository: string;
  onSelectRepository: (fullName: string) => void;
  pullRequests: DashboardPullRequest[];
  onQueueReview: (pr: DashboardPullRequest) => Promise<void>;
  onOpenSettings: (repo: DashboardRepository) => void;
  message: string;
  error: string;
}) {
  const [settingsByRepo, setSettingsByRepo] = useState<
    Record<string, RepositorySettings>
  >({});
  const [settingsFailed, setSettingsFailed] = useState<Record<string, boolean>>({});
  const [settingsError, setSettingsError] = useState("");
  const [togglingRepo, setTogglingRepo] = useState<string | null>(null);

  useEffect(() => {
    if (!selectedInstallationId || repositories.length === 0) return;
    let cancelled = false;
    setSettingsError("");
    setSettingsFailed({});
    void Promise.all(
      repositories.slice(0, 20).map(async (repo) => {
        try {
          const data = await dashboardApi.getRepositorySettings(
            selectedInstallationId,
            repo.owner,
            repo.name
          );
          return { repo: repo.fullName, settings: data.settings, failed: false as const };
        } catch {
          return { repo: repo.fullName, settings: null, failed: true as const };
        }
      })
    ).then((entries) => {
      if (cancelled) return;
      const next: Record<string, RepositorySettings> = {};
      const failed: Record<string, boolean> = {};
      for (const e of entries) {
        if (e.settings) next[e.repo] = e.settings;
        if (e.failed) failed[e.repo] = true;
      }
      setSettingsByRepo(next);
      setSettingsFailed(failed);
    });
    return () => {
      cancelled = true;
    };
  }, [selectedInstallationId, repositories]);

  async function toggleAutoReview(repo: DashboardRepository) {
    const current = settingsByRepo[repo.fullName];
    const nextEnabled = current ? !current.autoReviewEnabled : false;
    if (
      !nextEnabled &&
      typeof window !== "undefined" &&
      !window.confirm(
        `Disable automated pull request reviews for ${repo.fullName}?`
      )
    ) {
      return;
    }
    setTogglingRepo(repo.fullName);
    setSettingsError("");
    try {
      const updated = await dashboardApi.updateRepositorySettings(
        selectedInstallationId,
        repo.owner,
        repo.name,
        { autoReviewEnabled: nextEnabled }
      );
      setSettingsByRepo((prev) => ({
        ...prev,
        [repo.fullName]: updated.settings
      }));
    } catch (err) {
      setSettingsError(
        err instanceof Error ? err.message : "Failed to update repository."
      );
    } finally {
      setTogglingRepo(null);
    }
  }

  return (
    <div className="page-stack">
      <div className="page-header">
        <div>
          <h2>Repository Management</h2>
          <p>Browse installed repositories, toggle auto-reviews, and queue PR checks.</p>
        </div>
      </div>

      {error && <AlertBanner kind="error" message={error} />}
      {settingsError && <AlertBanner kind="error" message={settingsError} />}
      {message && <AlertBanner kind="success" message={message} />}

      {installations.length === 0 ? (
        <EmptyState
          title="No active GitHub App installations"
          description="Install ReviewPilot on your GitHub account or organization, then refresh."
        />
      ) : (
        <>
          <div className="dashboard-selectors">
            <label>
              <span className="field-label">GITHUB ACCOUNT</span>
              <select
                className="filename-input"
                value={selectedInstallationId}
                onChange={(e) => onSelectInstallation(e.target.value)}
              >
                {installations.map((inst) => (
                  <option key={inst.id} value={inst.id}>
                    {inst.accountLogin} ({inst.accountType})
                  </option>
                ))}
              </select>
            </label>
            <label>
              <span className="field-label">SELECTED REPOSITORY FOR PRS</span>
              <select
                className="filename-input"
                value={selectedRepository}
                onChange={(e) => onSelectRepository(e.target.value)}
              >
                {repositories.map((repo) => (
                  <option key={repo.id} value={repo.fullName}>
                    {repo.fullName}
                    {repo.isPrivate ? " (private)" : ""}
                  </option>
                ))}
              </select>
            </label>
          </div>

          <div className="panel section-card">
            <h3>Installed repositories ({repositories.length})</h3>
            {repositories.length === 0 ? (
              <p className="meta-sub">No repositories accessible for this installation.</p>
            ) : (
              <div className="table-wrap">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>Repository</th>
                      <th>Auto-Review</th>
                      <th>Mode</th>
                      <th>Min Severity</th>
                      <th>Confidence</th>
                      <th>Max Comments</th>
                      <th>Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {repositories.map((repo) => {
                      const cfg = settingsByRepo[repo.fullName];
                      return (
                        <tr key={repo.id}>
                          <td>
                            <strong>{repo.fullName}</strong>
                            {repo.isPrivate && <span className="tag-chip" style={{ marginLeft: 6 }}>private</span>}
                          </td>
                          <td>
                            {cfg ? (
                              <StatusPill
                                status={cfg.autoReviewEnabled ? "COMPLETED" : "SKIPPED"}
                              />
                            ) : settingsFailed[repo.fullName] ? (
                              <StatusPill status="UNAVAILABLE" />
                            ) : (
                              <span className="meta-sub">Loading…</span>
                            )}
                          </td>
                          <td>{cfg?.reviewMode ?? "—"}</td>
                          <td>{cfg?.minSeverity ?? "—"}</td>
                          <td>{cfg ? `${Math.round(cfg.minConfidence * 100)}%` : "—"}</td>
                          <td>{cfg?.maxComments ?? "—"}</td>
                          <td>
                            <div className="item-actions">
                              <button
                                type="button"
                                className="secondary-button compact-btn"
                                disabled={togglingRepo === repo.fullName || !cfg}
                                onClick={() => void toggleAutoReview(repo)}
                              >
                                {cfg?.autoReviewEnabled ? "Disable" : "Enable"}
                              </button>
                              <button
                                type="button"
                                className="secondary-button compact-btn"
                                onClick={() => onOpenSettings(repo)}
                              >
                                Settings
                              </button>
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          <div className="panel section-card">
            <h3>Open pull requests {selectedRepository ? `— ${selectedRepository}` : ""}</h3>
            {pullRequests.length === 0 ? (
              <p className="meta-sub">No open pull requests found for this repository.</p>
            ) : (
              <div className="dashboard-list">
                {pullRequests.map((pr) => (
                  <article className="dashboard-item" key={pr.number}>
                    <div>
                      <strong>
                        #{pr.number} {pr.title}
                      </strong>
                      <p>
                        {pr.headRef} → {pr.baseRef}
                        {pr.draft ? " · Draft" : ""} · <code>{pr.headSha.slice(0, 7)}</code>
                      </p>
                    </div>
                    <button
                      type="button"
                      className="review-button"
                      onClick={() => void onQueueReview(pr)}
                    >
                      Queue review
                    </button>
                  </article>
                ))}
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}

/* ================= C. PULL REQUEST REVIEWS PAGE ================= */
export function PullRequestReviewsPage({
  reviews,
  selectedReviewId,
  onSelectReview,
  onSelectFinding
}: {
  reviews: DashboardReview[];
  selectedReviewId: string | null;
  onSelectReview: (id: string | null) => void;
  onSelectFinding: (review: DashboardReview, finding: PersistedFinding) => void;
}) {
  const [search, setSearch] = useState("");
  const [riskFilter, setRiskFilter] = useState("ALL");

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return reviews.filter((r) => {
      if (riskFilter !== "ALL" && r.riskLevel.toUpperCase() !== riskFilter) {
        return false;
      }
      if (!q) return true;
      return (
        r.repository.toLowerCase().includes(q) ||
        String(r.pullRequestNumber).includes(q) ||
        r.headSha.toLowerCase().includes(q) ||
        r.summary.toLowerCase().includes(q)
      );
    });
  }, [reviews, search, riskFilter]);

  const activeReview = filtered.find((r) => r.id === selectedReviewId) ?? null;

  return (
    <div className="page-stack">
      <div className="page-header">
        <div>
          <h2>Pull Request Reviews</h2>
          <p>Persisted review history with severity-grouped findings and model metadata.</p>
        </div>
      </div>

      <div className="filter-bar">
        <div className="search-box">
          <Search size={14} />
          <input
            aria-label="Search reviews"
            className="filename-input"
            placeholder="Search repo, PR #, commit SHA…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
        <select
          aria-label="Filter by risk level"
          className="filename-input filter-select"
          value={riskFilter}
          onChange={(e) => setRiskFilter(e.target.value)}
        >
          <option value="ALL">All risks</option>
          <option value="CRITICAL">Critical</option>
          <option value="HIGH">High</option>
          <option value="MEDIUM">Medium</option>
          <option value="LOW">Low</option>
        </select>
      </div>

      {filtered.length === 0 ? (
        <EmptyState
          title="No matching reviews"
          description="Try clearing filters or queue a review on an open pull request."
        />
      ) : (
        <div className="dashboard-list">
          {filtered.map((item) => {
            const grouped = new Map<string, PersistedFinding[]>();
            for (const f of item.findings) {
              const list = grouped.get(f.severity) ?? [];
              list.push(f);
              grouped.set(f.severity, list);
            }
            const expanded = activeReview?.id === item.id;
            return (
              <section className="panel section-card" key={item.id}>
                <div className="review-row-head">
                  <div>
                    <strong>
                      {item.repository} #{item.pullRequestNumber}
                    </strong>
                    <div className="meta-sub">
                      Commit <code>{item.headSha.slice(0, 10)}</code> · Score{" "}
                      {item.codeStrengthScore}/100 · Duration{" "}
                      {formatDurationMs(item.reviewDurationMs)} · Model{" "}
                      <code>{item.llmDetectorModel ?? "deterministic-only"}</code> ·{" "}
                      {new Date(item.createdAt).toLocaleString()}
                    </div>
                  </div>
                  <div className="item-actions">
                    <StatusPill status={item.reviewStatus ?? "COMPLETED"} />
                    <RiskBadge risk={item.riskLevel} />
                    <button
                      type="button"
                      className="secondary-button compact-btn"
                      onClick={() => onSelectReview(expanded ? null : item.id)}
                    >
                      {expanded ? "Hide findings" : `View ${item.findings.length} finding(s)`}
                    </button>
                  </div>
                </div>
                <p className="review-summary-text">{item.summary}</p>
                {expanded && (
                  <div className="grouped-findings">
                    {item.findings.length === 0 ? (
                      <p className="meta-sub">No findings recorded for this review.</p>
                    ) : (
                      SEVERITIES.filter((sev) => grouped.has(sev)).map((sev) => (
                        <div key={sev} className="severity-group">
                          <div className="severity-group-head">
                            <SeverityBadge severity={sev} />
                            <span>{grouped.get(sev)!.length} finding(s)</span>
                          </div>
                          {grouped.get(sev)!.map((finding) => (
                            <article className="history-finding finding-clickable" key={finding.dbId ?? finding.id}>
                              <div>
                                <strong>{finding.title}</strong>
                                <p>
                                  <code>{finding.filePath}:{finding.line}</code> ·{" "}
                                  <code>{finding.ruleId}</code> · Feedback:{" "}
                                  <code>{finding.feedbackState ?? "PENDING"}</code>
                                </p>
                              </div>
                              <button
                                type="button"
                                className="secondary-button compact-btn"
                                onClick={() => onSelectFinding(item, finding)}
                              >
                                Details &amp; Feedback
                              </button>
                            </article>
                          ))}
                        </div>
                      ))
                    )}
                  </div>
                )}
              </section>
            );
          })}
        </div>
      )}
    </div>
  );
}

/* ================= D. FINDING DETAILS PAGE ================= */
export function FindingDetailsPage({
  review,
  finding,
  currentUser,
  onBack,
  onFeedbackUpdated
}: {
  review: DashboardReview;
  finding: PersistedFinding;
  currentUser: DashboardUser | null;
  onBack: () => void;
  onFeedbackUpdated: (findingDbId: string, nextState: string) => void;
}) {
  const [feedbackList, setFeedbackList] = useState<FindingFeedbackRecord[]>([]);
  const [feedbackState, setFeedbackState] = useState(
    finding.feedbackState ?? "PENDING"
  );
  const [explanation, setExplanation] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [initialAutoReview, setInitialAutoReview] = useState<boolean | null>(
    null
  );
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");

  const findingDbId = finding.dbId;

  useEffect(() => {
    if (!findingDbId) return;
    let cancelled = false;
    setLoading(true);
    setError("");
    void dashboardApi
      .getFindingFeedback(findingDbId)
      .then((data) => {
        if (cancelled) return;
        setFeedbackList(data.feedback);
        setFeedbackState(data.feedbackState);
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : "Could not load feedback.");
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [findingDbId]);

  const userAlreadySubmitted = Boolean(
    currentUser &&
      feedbackList.some((item) => item.githubUserId === currentUser.id)
  );

  async function submitFeedback(verdict: FindingFeedbackVerdict) {
    if (!findingDbId) {
      setError("This finding does not have a persisted database ID.");
      return;
    }
    setSubmitting(true);
    setError("");
    setSuccess("");
    try {
      const res = await dashboardApi.submitFindingFeedback(findingDbId, {
        verdict,
        ...(explanation.trim() ? { explanation: explanation.trim() } : {})
      });
      setFeedbackState(res.feedbackState);
      setSuccess(`Feedback recorded (${verdict}).`);
      setExplanation("");
      setFeedbackList((prev) =>
        prev.some((item) => item.id === res.feedback.id)
          ? prev
          : [res.feedback, ...prev]
      );
      onFeedbackUpdated(findingDbId, res.feedbackState);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to submit feedback."
      );
    } finally {
      setSubmitting(false);
    }
  }

  const lineRange =
    finding.startLine && finding.endLine && finding.endLine !== finding.startLine
      ? `${finding.startLine}-${finding.endLine}`
      : String(finding.line);

  return (
    <div className="page-stack">
      <div className="page-header">
        <div>
          <button
            type="button"
            className="secondary-button compact-btn"
            onClick={onBack}
            style={{ marginBottom: 10 }}
          >
            <ArrowLeft size={14} style={{ marginRight: 6 }} />
            Back to Reviews
          </button>
          <h2>{finding.title}</h2>
          <p>
            {review.repository} #{review.pullRequestNumber} ·{" "}
            <code>{finding.filePath}:{lineRange}</code> ·{" "}
            <code>{finding.ruleId}</code>
          </p>
        </div>
        <div className="item-actions">
          <SeverityBadge severity={finding.severity} />
          <StatusPill status={finding.verificationStatus ?? "DETERMINISTIC"} />
          <StatusPill status={feedbackState} />
        </div>
      </div>

      <div className="panel section-card">
        <h3>Explanation</h3>
        <p className="detail-body">{finding.description}</p>

        {finding.evidence && (
          <>
            <h3>Evidence</h3>
            <pre className="evidence">{finding.evidence}</pre>
          </>
        )}

        <h3>Recommendation</h3>
        <div className="suggestion">
          <p>{finding.recommendation}</p>
        </div>

        {finding.suggestedReplacement && (
          <>
            <h3 style={{ marginTop: 14 }}>Suggested Replacement</h3>
            <pre className="evidence">{finding.suggestedReplacement}</pre>
          </>
        )}

        <div className="meta-row-wrap">
          <span>Source: <code>{finding.source}</code></span>
          {finding.category && (
            <span>Category: <code>{finding.category}</code></span>
          )}
          {finding.analyzer && (
            <span>Analyzer: <code>{finding.analyzer}</code></span>
          )}
          <span>
            Confidence:{" "}
            <code>
              {typeof finding.confidence === "number"
                ? `${Math.round(finding.confidence * 100)}%`
                : "unavailable"}
            </code>
          </span>
          {finding.model && <span>Model: <code>{finding.model}</code></span>}
          {finding.promptVersion && (
            <span>Prompt: <code>{finding.promptVersion}</code></span>
          )}
        </div>
      </div>

      <div className="panel section-card">
        <h3>Submit Feedback (FR-9)</h3>
        {error && <AlertBanner kind="error" message={error} />}
        {success && <AlertBanner kind="success" message={success} />}

        {userAlreadySubmitted ? (
          <AlertBanner
            kind="warning"
            message="You have already submitted feedback for this finding. Duplicate submissions are prevented."
          />
        ) : (
          <>
            <label>
              <span className="field-label">OPTIONAL EXPLANATION</span>
              <textarea
                className="filename-input compact-textarea"
                placeholder="Explain why this finding is helpful, incorrect, or a false positive…"
                value={explanation}
                onChange={(e) => setExplanation(e.target.value)}
                maxLength={1000}
              />
            </label>
            <div className="feedback-actions">
              {FEEDBACK_OPTIONS.map((opt) => (
                <button
                  key={opt.verdict}
                  type="button"
                  className={
                    opt.verdict === "FALSE_POSITIVE"
                      ? "secondary-button"
                      : "review-button compact-btn"
                  }
                  disabled={submitting || !findingDbId}
                  onClick={() => void submitFeedback(opt.verdict)}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </>
        )}

        <h3 style={{ marginTop: 18 }}>Recorded Feedback</h3>
        {loading ? (
          <p className="meta-sub">Loading feedback…</p>
        ) : feedbackList.length === 0 ? (
          <p className="meta-sub">No feedback submitted yet.</p>
        ) : (
          <div className="dashboard-list">
            {feedbackList.map((fb) => (
              <div className="dashboard-item" key={fb.id}>
                <div>
                  <strong>@{fb.githubLogin}</strong> ·{" "}
                  <StatusPill status={fb.verdict} />
                  {fb.explanation && <p>{fb.explanation}</p>}
                </div>
                <span className="meta-sub">
                  {new Date(fb.createdAt).toLocaleString()}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

/* ================= E. USAGE & COST PAGE ================= */
export function UsageCostPage({
  usage,
  loading,
  error
}: {
  usage: UsageResponse | null;
  loading: boolean;
  error: string;
}) {
  if (loading) return <p className="meta-sub">Loading usage &amp; cost metrics…</p>;

  return (
    <div className="page-stack">
      <div className="page-header">
        <div>
          <h2>Usage &amp; Cost</h2>
          <p>Real persisted token consumption, latency, and review volume. Unavailable pricing is never reported as $0.</p>
        </div>
      </div>

      {error && <AlertBanner kind="error" message={error} />}

      {!usage || usage.totalRecords === 0 ? (
        <EmptyState
          title="No usage records yet"
          description="Usage metrics are recorded automatically as background PR reviews complete, fail, or are superseded."
        />
      ) : (
        <>
          <div className="stat-grid">
            <StatCard label="TOTAL JOBS" value={usage.totalRecords} />
            <StatCard
              label="INPUT TOKENS"
              value={formatNumberOrUnavailable(usage.tokens.inputTokens)}
            />
            <StatCard
              label="OUTPUT TOKENS"
              value={formatNumberOrUnavailable(usage.tokens.outputTokens)}
            />
            <StatCard
              label="TOTAL TOKENS"
              value={formatNumberOrUnavailable(usage.tokens.totalTokens)}
            />
            <StatCard
              label="ESTIMATED COST"
              value={
                usage.estimatedCostUsd === null
                  ? "Unavailable"
                  : formatUsdOrUnavailable(usage.estimatedCostUsd)
              }
              sublabel={
                usage.estimatedCostUsd === null
                  ? "Pricing env vars or tokens not set"
                  : undefined
              }
            />
            <StatCard
              label="LATENCY (MED / P95)"
              value={`${formatDurationMs(usage.latency.medianLatencyMs)} / ${formatDurationMs(usage.latency.p95LatencyMs)}`}
              sublabel={`Mean: ${formatDurationMs(usage.latency.meanLatencyMs)}`}
            />
          </div>

          <HorizontalBarChart
            title="Daily review volume"
            items={usage.dailyVolume.map((day) => ({
              label: day.date,
              value: day.completed + day.failed + day.superseded,
              tone: "accent" as const
            }))}
          />

          <div className="panel section-card">
            <h3>Provider &amp; model breakdown</h3>
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Provider</th>
                    <th>Model</th>
                    <th>Reviews</th>
                    <th>Input Tokens</th>
                    <th>Output Tokens</th>
                    <th>Total Tokens</th>
                    <th>Estimated Cost</th>
                  </tr>
                </thead>
                <tbody>
                  {usage.byModel.map((row) => (
                    <tr key={`${row.provider}-${row.model}`}>
                      <td><code>{row.provider}</code></td>
                      <td><code>{row.model}</code></td>
                      <td>{row.reviews}</td>
                      <td>{formatNumberOrUnavailable(row.inputTokens)}</td>
                      <td>{formatNumberOrUnavailable(row.outputTokens)}</td>
                      <td>{formatNumberOrUnavailable(row.totalTokens)}</td>
                      <td>{formatUsdOrUnavailable(row.estimatedCostUsd)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}
    </div>
  );
}

/* ================= F. REPOSITORY SETTINGS PAGE ================= */
export function RepositorySettingsPage({
  installations,
  selectedInstallationId,
  onSelectInstallation,
  repositories,
  selectedRepository,
  onSelectRepository
}: {
  installations: DashboardInstallation[];
  selectedInstallationId: string;
  onSelectInstallation: (id: string) => void;
  repositories: DashboardRepository[];
  selectedRepository: string;
  onSelectRepository: (fullName: string) => void;
}) {
  const [form, setForm] = useState<RepositorySettings | null>(null);
  const [ignoreText, setIgnoreText] = useState("");
  const [includeText, setIncludeText] = useState("");
  const [initialAutoReview, setInitialAutoReview] = useState<boolean | null>(
    null
  );
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");

  const [owner, repo] = selectedRepository.split("/");

  useEffect(() => {
    if (!selectedInstallationId || !owner || !repo) {
      setForm(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError("");
    setSuccess("");
    void dashboardApi
      .getRepositorySettings(selectedInstallationId, owner, repo)
      .then((data) => {
        if (cancelled) return;
        setForm(data.settings);
        setInitialAutoReview(data.settings.autoReviewEnabled);
        setIgnoreText(data.settings.ignorePatterns.join("\n"));
        setIncludeText(data.settings.includePatterns.join("\n"));
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setForm(null);
          setError(
            err instanceof Error
              ? err.message
              : "Could not load repository settings."
          );
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedInstallationId, owner, repo]);

  async function saveSettings(event: React.FormEvent) {
    event.preventDefault();
    if (!form || !owner || !repo) return;
    if (!Number.isFinite(form.minConfidence) || form.minConfidence < 0 || form.minConfidence > 1) {
      setError("Confidence threshold must be between 0 and 1.");
      return;
    }
    if (!Number.isInteger(form.maxComments) || form.maxComments < 0 || form.maxComments > 200) {
      setError("Maximum comments must be an integer between 0 and 200.");
      return;
    }
    if (
      initialAutoReview === true &&
      form.autoReviewEnabled === false &&
      typeof window !== "undefined" &&
      !window.confirm(
        `Disable automated pull request reviews for ${selectedRepository}?`
      )
    ) {
      return;
    }
    setSaving(true);
    setError("");
    setSuccess("");
    try {
      const updated = await dashboardApi.updateRepositorySettings(
        selectedInstallationId,
        owner,
        repo,
        {
          autoReviewEnabled: form.autoReviewEnabled,
          minSeverity: form.minSeverity,
          minConfidence: form.minConfidence,
          maxComments: form.maxComments,
          reviewMode: form.reviewMode,
          enableTypeCheck: form.enableTypeCheck,
          enableAstContext: form.enableAstContext,
          enableSemgrep: form.enableSemgrep,
          enableGitleaks: form.enableGitleaks,
          enableNpmAudit: form.enableNpmAudit,
          enableOsvScanner: form.enableOsvScanner,
          ignorePatterns: ignoreText
            .split(/\r?\n/)
            .map((s) => s.trim())
            .filter(Boolean),
          includePatterns: includeText
            .split(/\r?\n/)
            .map((s) => s.trim())
            .filter(Boolean),
          customInstructions: form.customInstructions?.trim() || null
        }
      );
      setForm(updated.settings);
      setInitialAutoReview(updated.settings.autoReviewEnabled);
      setSuccess(`Saved settings for ${selectedRepository}.`);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to save settings."
      );
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="page-stack">
      <div className="page-header">
        <div>
          <h2>Repository Settings (FR-10)</h2>
          <p>Configure automated review behavior, thresholds, and analyzer opt-ins per repository.</p>
        </div>
      </div>

      <div className="dashboard-selectors">
        <label>
          <span className="field-label">GITHUB ACCOUNT</span>
          <select
            className="filename-input"
            value={selectedInstallationId}
            onChange={(e) => onSelectInstallation(e.target.value)}
          >
            {installations.map((inst) => (
              <option key={inst.id} value={inst.id}>
                {inst.accountLogin} ({inst.accountType})
              </option>
            ))}
          </select>
        </label>
        <label>
          <span className="field-label">REPOSITORY</span>
          <select
            className="filename-input"
            value={selectedRepository}
            onChange={(e) => onSelectRepository(e.target.value)}
          >
            {repositories.map((item) => (
              <option key={item.id} value={item.fullName}>
                {item.fullName}
              </option>
            ))}
          </select>
        </label>
      </div>

      {error && <AlertBanner kind="error" message={error} />}
      {success && <AlertBanner kind="success" message={success} />}
      {loading && <p className="meta-sub">Loading repository settings…</p>}

      {!loading && form && (
        <form className="panel section-card settings-form" onSubmit={(e) => void saveSettings(e)}>
          {form.isDefault && (
            <AlertBanner
              kind="warning"
              message="Using safe default settings. Saving will persist custom settings for this repository."
            />
          )}

          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={form.autoReviewEnabled}
              onChange={(e) =>
                setForm({ ...form, autoReviewEnabled: e.target.checked })
              }
            />
            <span>Enable automated pull request reviews</span>
          </label>

          <div className="field-row">
            <label>
              <span className="field-label">REVIEW MODE</span>
              <select
                className="filename-input"
                value={form.reviewMode}
                onChange={(e) =>
                  setForm({
                    ...form,
                    reviewMode: e.target.value as RepositorySettings["reviewMode"]
                  })
                }
              >
                <option value="changed-lines">changed-lines</option>
                <option value="hybrid">hybrid</option>
                <option value="full-file">full-file</option>
              </select>
            </label>
            <label>
              <span className="field-label">MINIMUM SEVERITY</span>
              <select
                className="filename-input"
                value={form.minSeverity}
                onChange={(e) =>
                  setForm({
                    ...form,
                    minSeverity: e.target.value as Severity
                  })
                }
              >
                {SEVERITIES.map((s) => (
                  <option key={s} value={s}>{s}</option>
                ))}
              </select>
            </label>
          </div>

          <div className="field-row">
            <label>
              <span className="field-label">CONFIDENCE THRESHOLD (0–1)</span>
              <input
                type="number"
                step="0.05"
                min="0"
                max="1"
                className="filename-input"
                value={form.minConfidence}
                onChange={(e) =>
                  setForm({ ...form, minConfidence: Number(e.target.value) })
                }
              />
            </label>
            <label>
              <span className="field-label">MAX INLINE COMMENTS (0–200)</span>
              <input
                type="number"
                step="1"
                min="0"
                max="200"
                className="filename-input"
                value={form.maxComments}
                onChange={(e) =>
                  setForm({ ...form, maxComments: Number(e.target.value) })
                }
              />
            </label>
          </div>

          <h3>Analyzers</h3>
          <div className="checkbox-grid">
            {(
              [
                ["enableTypeCheck", "TypeScript project diagnostics"],
                ["enableAstContext", "AST context retrieval"],
                ["enableSemgrep", "Semgrep (requires worker opt-in)"],
                ["enableGitleaks", "Gitleaks (requires worker opt-in)"],
                ["enableNpmAudit", "npm audit (offline)"],
                ["enableOsvScanner", "OSV-Scanner (offline)"]
              ] as const
            ).map(([key, label]) => (
              <label className="checkbox-row" key={key}>
                <input
                  type="checkbox"
                  checked={form[key]}
                  onChange={(e) => setForm({ ...form, [key]: e.target.checked })}
                />
                <span>{label}</span>
              </label>
            ))}
          </div>

          <div className="field-row">
            <label>
              <span className="field-label">IGNORE PATTERNS (ONE PER LINE)</span>
              <textarea
                className="filename-input compact-textarea"
                value={ignoreText}
                onChange={(e) => setIgnoreText(e.target.value)}
                placeholder="generated/**"
              />
            </label>
            <label>
              <span className="field-label">INCLUDE PATTERNS (ONE PER LINE)</span>
              <textarea
                className="filename-input compact-textarea"
                value={includeText}
                onChange={(e) => setIncludeText(e.target.value)}
                placeholder="src/**"
              />
            </label>
          </div>

          <label>
            <span className="field-label">CUSTOM REVIEW INSTRUCTIONS</span>
            <textarea
              className="filename-input compact-textarea"
              value={form.customInstructions ?? ""}
              onChange={(e) =>
                setForm({ ...form, customInstructions: e.target.value })
              }
              maxLength={2000}
              placeholder="Optional repository-specific focus areas…"
            />
          </label>

          <div className="settings-footer">
            <button type="submit" className="review-button" disabled={saving}>
              {saving ? "Saving…" : "Save settings"}
            </button>
          </div>
        </form>
      )}
    </div>
  );
}

/* ================= G. BENCHMARK RESULTS PAGE ================= */
function BenchmarkReportBlock({ report }: { report: BenchmarkReportData }) {
  return (
    <div className="page-stack">
      <AlertBanner
        kind={report.isRealLlmEvaluation ? "success" : "warning"}
        message={
          report.isRealLlmEvaluation
            ? `Real live LLM evaluation (${report.modelName})`
            : `NOT real LLM accuracy — mode="${report.mode}", model="${report.modelName}". Deterministic/fixture checks do not measure LLM quality.`
        }
      />

      <div className="stat-grid">
        <StatCard
          label="DATASET VERSION"
          value={`v${report.datasetVersion}`}
          sublabel={`${report.datasetSize} cases`}
        />
        <StatCard
          label="PRECISION"
          value={formatPercent(report.overall.precision)}
        />
        <StatCard label="RECALL" value={formatPercent(report.overall.recall)} />
        <StatCard label="F1 SCORE" value={formatPercent(report.overall.f1)} />
        <StatCard
          label="SEVERITY ACCURACY"
          value={formatPercent(report.overall.severityAccuracy)}
        />
        <StatCard
          label="FALSE-POSITIVE RATE"
          value={formatPercent(report.overall.falsePositiveRate)}
        />
      </div>

      <div className="panel section-card">
        <h3>Execution details</h3>
        <div className="meta-row-wrap">
          <span>Prompt: <code>{report.promptVersion}</code></span>
          <span>Evaluated: <code>{new Date(report.evaluatedAt).toLocaleString()}</code></span>
          <span>TP / FP / FN / TN: <code>{report.overall.truePositives} / {report.overall.falsePositives} / {report.overall.falseNegatives} / {report.overall.trueNegatives}</code></span>
          <span>Critical missed: <code>{report.overall.criticalMissedCount}/{report.overall.criticalExpectedCount}</code></span>
          <span>Median latency: <code>{formatDurationMs(report.runtime.medianLatencyMs)}</code></span>
          <span>Tokens: <code>{formatNumberOrUnavailable(report.usage.totalTokens)}</code></span>
          <span>Cost: <code>{formatUsdOrUnavailable(report.usage.estimatedCostUsd)}</code></span>
        </div>
      </div>

      <div className="dashboard-columns">
        <div className="panel section-card">
          <h3>Per-language metrics</h3>
          <table className="data-table">
            <thead>
              <tr>
                <th>Language</th>
                <th>TP/FP/FN</th>
                <th>Precision</th>
                <th>Recall</th>
                <th>F1</th>
              </tr>
            </thead>
            <tbody>
              {Object.entries(report.byLanguage).map(([lang, m]) => (
                <tr key={lang}>
                  <td>{lang}</td>
                  <td>{m.truePositives}/{m.falsePositives}/{m.falseNegatives}</td>
                  <td>{formatPercent(m.precision)}</td>
                  <td>{formatPercent(m.recall)}</td>
                  <td>{formatPercent(m.f1)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="panel section-card">
          <h3>Per-category metrics</h3>
          <table className="data-table">
            <thead>
              <tr>
                <th>Category</th>
                <th>TP/FP/FN</th>
                <th>Precision</th>
                <th>Recall</th>
                <th>F1</th>
              </tr>
            </thead>
            <tbody>
              {Object.entries(report.byCategory).map(([cat, m]) => (
                <tr key={cat}>
                  <td>{cat}</td>
                  <td>{m.truePositives}/{m.falsePositives}/{m.falseNegatives}</td>
                  <td>{formatPercent(m.precision)}</td>
                  <td>{formatPercent(m.recall)}</td>
                  <td>{formatPercent(m.f1)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

export function BenchmarkResultsPage({
  benchmarks,
  loading,
  error
}: {
  benchmarks: BenchmarksResponse | null;
  loading: boolean;
  error: string;
}) {
  const [tab, setTab] = useState<"deterministic" | "live">("deterministic");

  if (loading) return <p className="meta-sub">Loading benchmark reports…</p>;

  return (
    <div className="page-stack">
      <div className="page-header">
        <div>
          <h2>Benchmark Results</h2>
          <p>Clearly separates deterministic static-rule checks from live LLM evaluations.</p>
        </div>
        <div className="mode-tabs">
          <button
            type="button"
            className={`mode-tab ${tab === "deterministic" ? "active" : ""}`}
            onClick={() => setTab("deterministic")}
          >
            Deterministic
          </button>
          <button
            type="button"
            className={`mode-tab ${tab === "live" ? "active" : ""}`}
            onClick={() => setTab("live")}
          >
            Live LLM
          </button>
        </div>
      </div>

      {error && <AlertBanner kind="error" message={error} />}

      {tab === "deterministic" ? (
        benchmarks?.deterministic ? (
          <BenchmarkReportBlock report={benchmarks.deterministic} />
        ) : (
          <EmptyState
            title="No deterministic benchmark report found"
            description="Run npm run benchmark:deterministic to generate benchmark-reports/benchmark-deterministic.json."
          />
        )
      ) : benchmarks?.live ? (
        <BenchmarkReportBlock report={benchmarks.live} />
      ) : (
        <EmptyState
          title="Live LLM evaluation has not been run"
          description="Live model metrics require GROQ_API_KEY and running npm run benchmark:live (or the optional GitHub Actions workflow)."
          action={
            <span className="meta-sub">
              <ShieldAlert size={13} style={{ verticalAlign: -2, marginRight: 5 }} />
              Deterministic results are intentionally never displayed as live LLM accuracy.
              <ExternalLink size={12} style={{ verticalAlign: -2, marginLeft: 5 }} />
            </span>
          }
        />
      )}
    </div>
  );
}
