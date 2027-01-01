import type {
  BenchmarksResponse,
  DashboardInstallation,
  DashboardPullRequest,
  DashboardRepository,
  DashboardReview,
  DashboardUser,
  FindingFeedbackRecord,
  FindingFeedbackResponse,
  FindingFeedbackVerdict,
  RepositorySettings,
  RepositorySettingsPatch,
  UsageResponse
} from "./types";

export function readCsrfToken(
  cookieString: string = typeof document !== "undefined" ? document.cookie : ""
): string | null {
  const raw = cookieString
    .split("; ")
    .find((cookie) => cookie.startsWith("reviewpilot_csrf="))
    ?.slice("reviewpilot_csrf=".length);
  if (!raw) {
    return null;
  }
  try {
    const decoded = decodeURIComponent(raw);
    return decoded.length > 0 ? decoded : null;
  } catch {
    return null;
  }
}

export function buildManualReviewHeaders(
  csrfToken: string | null
): Record<string, string> {
  return {
    "Content-Type": "application/json",
    ...(csrfToken ? { "x-csrf-token": csrfToken } : {})
  };
}

export class ApiRequestError extends Error {
  readonly status: number;
  readonly code?: string | undefined;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = "ApiRequestError";
    this.status = status;
    this.code = code;
  }
}

export async function apiRequest<T>(
  url: string,
  init?: RequestInit
): Promise<T> {
  const response = await fetch(url, {
    credentials: "same-origin",
    ...init
  });
  const data = (await response.json().catch(() => ({}))) as {
    error?: string;
    message?: string;
    code?: string;
  };
  if (!response.ok) {
    throw new ApiRequestError(
      data.error ?? data.message ?? `Request failed (HTTP ${response.status}).`,
      response.status,
      data.code
    );
  }
  return data as T;
}

function requireCsrfHeaders(includeJson = false): Record<string, string> {
  const csrf = readCsrfToken();
  if (!csrf) {
    throw new ApiRequestError(
      "Your security token is missing. Refresh the page and try again.",
      403
    );
  }
  return {
    ...(includeJson ? { "Content-Type": "application/json" } : {}),
    "x-csrf-token": csrf
  };
}

export const dashboardApi = {
  getAuthMe: () =>
    apiRequest<{ authenticated: boolean; user?: DashboardUser }>("/api/auth/me"),

  logout: () =>
    apiRequest<void>("/api/auth/logout", {
      method: "POST",
      headers: requireCsrfHeaders(false)
    }),

  getInstallations: () =>
    apiRequest<{ installations: DashboardInstallation[] }>(
      "/api/dashboard/installations"
    ),

  getRepositories: (installationId: number | string) =>
    apiRequest<{ repositories: DashboardRepository[] }>(
      `/api/dashboard/installations/${encodeURIComponent(String(installationId))}/repositories`
    ),

  getPullRequests: (
    installationId: number | string,
    owner: string,
    repo: string
  ) =>
    apiRequest<{ pullRequests: DashboardPullRequest[] }>(
      `/api/dashboard/installations/${encodeURIComponent(String(installationId))}/repositories/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls`
    ),

  queueReview: (
    installationId: number | string,
    owner: string,
    repo: string,
    pullNumber: number
  ) =>
    apiRequest<{ duplicate: boolean; jobId?: string; status?: string }>(
      `/api/dashboard/installations/${encodeURIComponent(String(installationId))}/repositories/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${pullNumber}/review`,
      {
        method: "POST",
        headers: requireCsrfHeaders(false)
      }
    ),

  getReviews: (limit = 50) =>
    apiRequest<{ reviews: DashboardReview[] }>(
      `/api/dashboard/reviews?limit=${limit}`
    ),

  getUsage: (limit = 100) =>
    apiRequest<UsageResponse>(`/api/dashboard/usage?limit=${limit}`),

  getBenchmarks: () =>
    apiRequest<BenchmarksResponse>("/api/dashboard/benchmarks"),

  getFindingFeedback: (findingDbId: string) =>
    apiRequest<FindingFeedbackResponse>(
      `/api/dashboard/findings/${encodeURIComponent(findingDbId)}/feedback`
    ),

  submitFindingFeedback: (
    findingDbId: string,
    payload: { verdict: FindingFeedbackVerdict; explanation?: string }
  ) =>
    apiRequest<{ feedback: FindingFeedbackRecord; feedbackState: string }>(
      `/api/dashboard/findings/${encodeURIComponent(findingDbId)}/feedback`,
      {
        method: "POST",
        headers: requireCsrfHeaders(true),
        body: JSON.stringify(payload)
      }
    ),

  getRepositorySettings: (
    installationId: number | string,
    owner: string,
    repo: string
  ) =>
    apiRequest<{ settings: RepositorySettings }>(
      `/api/dashboard/installations/${encodeURIComponent(String(installationId))}/repositories/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/settings`
    ),

  updateRepositorySettings: (
    installationId: number | string,
    owner: string,
    repo: string,
    patch: RepositorySettingsPatch
  ) =>
    apiRequest<{ settings: RepositorySettings }>(
      `/api/dashboard/installations/${encodeURIComponent(String(installationId))}/repositories/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/settings`,
      {
        method: "PUT",
        headers: requireCsrfHeaders(true),
        body: JSON.stringify(patch)
      }
    )
};
