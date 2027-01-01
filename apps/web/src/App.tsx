import { useEffect, useState } from "react";
import {
  BarChart3,
  Code2,
  FlaskConical,
  FolderGit2,
  Gauge,
  GitPullRequest,
  LayoutDashboard,
  Settings2,
  ShieldCheck
} from "lucide-react";
import {
  buildManualReviewHeaders,
  dashboardApi,
  readCsrfToken
} from "./api/client";
import type {
  BenchmarksResponse,
  DashboardInstallation,
  DashboardPullRequest,
  DashboardRepository,
  DashboardReview,
  DashboardRoute,
  DashboardUser,
  PersistedFinding,
  UsageResponse
} from "./api/types";
import {
  BenchmarkResultsPage,
  FindingDetailsPage,
  OverviewPage,
  PullRequestReviewsPage,
  RepositoriesPage,
  RepositorySettingsPage,
  UsageCostPage
} from "./components/DashboardPages";
import { ManualSandbox } from "./components/ManualSandbox";

export { buildManualReviewHeaders, readCsrfToken };

const NAV_ITEMS: Array<{
  route: DashboardRoute;
  label: string;
  icon: typeof LayoutDashboard;
}> = [
  { route: "overview", label: "Overview", icon: LayoutDashboard },
  { route: "repositories", label: "Repositories", icon: FolderGit2 },
  { route: "reviews", label: "PR Reviews", icon: GitPullRequest },
  { route: "usage", label: "Usage & Cost", icon: BarChart3 },
  { route: "settings", label: "Settings", icon: Settings2 },
  { route: "benchmarks", label: "Benchmarks", icon: Gauge },
  { route: "sandbox", label: "Manual Sandbox", icon: FlaskConical }
];

function readInitialRoute(): DashboardRoute {
  if (typeof window === "undefined") return "overview";
  const hash = window.location.hash.replace(/^#\/?/, "").trim();
  const valid: DashboardRoute[] = [
    "overview",
    "repositories",
    "reviews",
    "usage",
    "settings",
    "benchmarks",
    "sandbox"
  ];
  return valid.includes(hash as DashboardRoute)
    ? (hash as DashboardRoute)
    : "overview";
}

export default function App() {
  const [route, setRoute] = useState<DashboardRoute>(readInitialRoute);
  const [dashboardUser, setDashboardUser] = useState<DashboardUser | null>(null);
  const [authLoading, setAuthLoading] = useState(true);
  const [dashboardError, setDashboardError] = useState("");
  const [usageError, setUsageError] = useState("");
  const [benchmarksError, setBenchmarksError] = useState("");
  const [dashboardMessage, setDashboardMessage] = useState("");
  const [installations, setInstallations] = useState<DashboardInstallation[]>([]);
  const [selectedInstallationId, setSelectedInstallationId] = useState("");
  const [repositories, setRepositories] = useState<DashboardRepository[]>([]);
  const [selectedRepository, setSelectedRepository] = useState("");
  const [pullRequests, setPullRequests] = useState<DashboardPullRequest[]>([]);
  const [reviewHistory, setReviewHistory] = useState<DashboardReview[]>([]);
  const [usageData, setUsageData] = useState<UsageResponse | null>(null);
  const [benchmarksData, setBenchmarksData] =
    useState<BenchmarksResponse | null>(null);
  const [dashboardLoading, setDashboardLoading] = useState(false);

  const [selectedReviewId, setSelectedReviewId] = useState<string | null>(null);
  const [selectedFinding, setSelectedFinding] = useState<{
    review: DashboardReview;
    finding: PersistedFinding;
  } | null>(null);

  function navigate(nextRoute: DashboardRoute) {
    setRoute(nextRoute);
    if (typeof window !== "undefined" && nextRoute !== "finding") {
      window.location.hash = `#/${nextRoute}`;
    }
  }

  useEffect(() => {
    let cancelled = false;
    void dashboardApi
      .getAuthMe()
      .then((data) => {
        if (!cancelled && data.authenticated && data.user) {
          setDashboardUser(data.user);
        }
      })
      .catch((requestError: unknown) => {
        if (
          !cancelled &&
          !(
            requestError instanceof Error &&
            "status" in requestError &&
            requestError.status === 401
          )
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
    setUsageError("");
    setBenchmarksError("");
    void Promise.allSettled([
      dashboardApi.getInstallations(),
      dashboardApi.getReviews(50),
      dashboardApi.getUsage(100),
      dashboardApi.getBenchmarks()
    ])
      .then(([instRes, revRes, usageRes, benchRes]) => {
        if (cancelled) return;
        const coreErrors: string[] = [];
        if (instRes.status === "fulfilled") {
          setInstallations(instRes.value.installations);
          setSelectedInstallationId(
            (current) =>
              current || String(instRes.value.installations[0]?.id ?? "")
          );
        } else {
          coreErrors.push(
            instRes.reason instanceof Error
              ? instRes.reason.message
              : "Could not load installations."
          );
        }
        if (revRes.status === "fulfilled") {
          setReviewHistory(revRes.value.reviews);
        } else {
          coreErrors.push(
            revRes.reason instanceof Error
              ? revRes.reason.message
              : "Could not load review history."
          );
        }
        if (usageRes.status === "fulfilled") {
          setUsageData(usageRes.value);
        } else {
          setUsageData(null);
          setUsageError(
            usageRes.reason instanceof Error
              ? usageRes.reason.message
              : "Could not load usage metrics."
          );
        }
        if (benchRes.status === "fulfilled") {
          setBenchmarksData(benchRes.value);
        } else {
          setBenchmarksData(null);
          setBenchmarksError(
            benchRes.reason instanceof Error
              ? benchRes.reason.message
              : "Could not load benchmark results."
          );
        }
        if (coreErrors.length > 0) {
          setDashboardError([...new Set(coreErrors)].join(" · "));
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
    void dashboardApi
      .getRepositories(selectedInstallationId)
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
    const [owner, repo] = selectedRepository.split("/");
    if (!owner || !repo) return;
    let cancelled = false;
    void dashboardApi
      .getPullRequests(selectedInstallationId, owner, repo)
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
    setDashboardError("");
    setDashboardMessage("");
    try {
      const response = await dashboardApi.queueReview(
        selectedInstallationId,
        owner,
        repo,
        pullRequest.number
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
    try {
      await dashboardApi.logout();
      setDashboardUser(null);
      setInstallations([]);
      setRepositories([]);
      setPullRequests([]);
      setReviewHistory([]);
      setUsageData(null);
      setBenchmarksData(null);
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

  function handleFeedbackUpdated(findingDbId: string, nextState: string) {
    setReviewHistory((prev) =>
      prev.map((rev) => ({
        ...rev,
        findings: rev.findings.map((f) =>
          f.dbId === findingDbId ? { ...f, feedbackState: nextState } : f
        )
      }))
    );
  }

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
            GitHub pull request dashboard &amp; JavaScript / TypeScript review engine
          </div>
        </div>

        {authLoading ? (
          <div className="local-pill">Checking GitHub…</div>
        ) : dashboardUser ? (
          <div className="auth-actions">
            <span className="local-pill">
              <span />@{dashboardUser.login}
            </span>
            <button
              type="button"
              className="secondary-button"
              onClick={() => void logoutFromGitHub()}
            >
              Sign out
            </button>
          </div>
        ) : (
          <a className="review-button" href="/api/auth/github">
            Connect GitHub
          </a>
        )}
      </header>

      <div className="app-layout">
        <nav className="sidebar panel" aria-label="Dashboard navigation">
          {NAV_ITEMS.map(({ route: itemRoute, label, icon: Icon }) => (
            <button
              key={itemRoute}
              type="button"
              className={`nav-item ${
                route === itemRoute ||
                (route === "finding" && itemRoute === "reviews")
                  ? "active"
                  : ""
              }`}
              onClick={() => navigate(itemRoute)}
            >
              <Icon size={15} />
              <span>{label}</span>
            </button>
          ))}
        </nav>

        <section className="main-content">
          {route === "sandbox" ? (
            <ManualSandbox dashboardUser={dashboardUser} />
          ) : !authLoading && !dashboardUser ? (
            <div className="page-stack">
              <div className="panel dashboard-panel">
                <div className="eyebrow" style={{ marginBottom: 10 }}>
                  <ShieldCheck size={14} /> EVIDENCE-FIRST CODE REVIEW
                </div>
                <h2 style={{ margin: "0 0 8px" }}>
                  Sign in to access your ReviewPilot dashboard
                </h2>
                <p className="detail-body">
                  Connect with GitHub to view installed repositories, persisted PR
                  review history, finding feedback, repository settings, usage
                  metrics, and benchmark reports.
                </p>
                <div style={{ display: "flex", gap: 10, marginTop: 16 }}>
                  <a className="review-button" href="/api/auth/github">
                    Sign in with GitHub
                  </a>
                  <button
                    type="button"
                    className="secondary-button"
                    onClick={() => navigate("sandbox")}
                  >
                    Open Manual Sandbox
                  </button>
                </div>
              </div>
              <ManualSandbox dashboardUser={null} />
            </div>
          ) : route === "overview" ? (
            <OverviewPage
              reviews={reviewHistory}
              usage={usageData}
              repositories={repositories}
              loading={dashboardLoading}
              error={dashboardError}
              onSelectReview={(id) => {
                setSelectedReviewId(id);
                navigate("reviews");
              }}
              onSelectFinding={(review, finding) => {
                setSelectedFinding({ review, finding });
                navigate("finding");
              }}
              onNavigateRepositories={() => navigate("repositories")}
            />
          ) : route === "repositories" ? (
            <RepositoriesPage
              installations={installations}
              selectedInstallationId={selectedInstallationId}
              onSelectInstallation={(id) => {
                setSelectedInstallationId(id);
                setDashboardError("");
              }}
              repositories={repositories}
              selectedRepository={selectedRepository}
              onSelectRepository={(fullName) => {
                setSelectedRepository(fullName);
                setDashboardError("");
              }}
              pullRequests={pullRequests}
              onQueueReview={requestPullRequestReview}
              onOpenSettings={(repo) => {
                setSelectedRepository(repo.fullName);
                navigate("settings");
              }}
              message={dashboardMessage}
              error={dashboardError}
            />
          ) : route === "reviews" ? (
            <PullRequestReviewsPage
              reviews={reviewHistory}
              selectedReviewId={selectedReviewId}
              onSelectReview={setSelectedReviewId}
              onSelectFinding={(review, finding) => {
                setSelectedFinding({ review, finding });
                navigate("finding");
              }}
            />
          ) : route === "finding" && selectedFinding ? (
            <FindingDetailsPage
              review={selectedFinding.review}
              finding={selectedFinding.finding}
              currentUser={dashboardUser}
              onBack={() => navigate("reviews")}
              onFeedbackUpdated={handleFeedbackUpdated}
            />
          ) : route === "finding" ? (
            <PullRequestReviewsPage
              reviews={reviewHistory}
              selectedReviewId={selectedReviewId}
              onSelectReview={setSelectedReviewId}
              onSelectFinding={(review, finding) => {
                setSelectedFinding({ review, finding });
                navigate("finding");
              }}
            />
          ) : route === "usage" ? (
            <UsageCostPage
              usage={usageData}
              loading={dashboardLoading}
              error={usageError}
            />
          ) : route === "settings" ? (
            <RepositorySettingsPage
              installations={installations}
              selectedInstallationId={selectedInstallationId}
              onSelectInstallation={setSelectedInstallationId}
              repositories={repositories}
              selectedRepository={selectedRepository}
              onSelectRepository={setSelectedRepository}
            />
          ) : route === "benchmarks" ? (
            <BenchmarkResultsPage
              benchmarks={benchmarksData}
              loading={dashboardLoading}
              error={benchmarksError}
            />
          ) : (
            <ManualSandbox dashboardUser={dashboardUser} />
          )}
        </section>
      </div>

      <footer>
        ReviewPilot AI · Automated PR review dashboard · Evidence-first static, AST, and AI analysis
      </footer>
    </main>
  );
}
