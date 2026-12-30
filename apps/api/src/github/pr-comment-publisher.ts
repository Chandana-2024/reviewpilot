import { createHash } from "node:crypto";
import {
  normalizeRepoPath,
  parseUnifiedDiff,
  type ChangedFile,
  type Finding,
  type RepositoryReviewResult
} from "@review-bot/review-engine";
import type { PersistenceUnit, PullRequestCommentRecord } from "../db/index.js";
import type { GitHubInstallationClient } from "./github-client.js";
import { GitHubApiError, redactGitHubSecrets } from "./github-types.js";

export const DEFAULT_MAX_INLINE_COMMENTS = 25;
export const DEFAULT_PUBLICATION_LEASE_MS = 60_000;
const MAX_GITHUB_COMMENT_CHARS = 60_000;

const SUMMARY_MARKER = "<!-- reviewpilot:summary -->";
const INLINE_MARKER_REGEX =
  /<!--\s*reviewpilot:inline\s+key="([^"]+)"(?:\s+rule="([^"]*)")?(?:\s+state="([^"]+)")?\s*-->/;

export interface MappedInlineComment {
  commentKey: string;
  findingKey: string;
  ruleId: string;
  severity: string;
  filePath: string;
  lineNumber: number;
  title: string;
  body: string;
  bodyHash: string;
}

export interface InlineCommentMappingResult {
  inlineComments: MappedInlineComment[];
  unmappedFindings: Finding[];
  skippedInvalidCount: number;
}

export interface PublishPullRequestReviewParams {
  persistence: PersistenceUnit;
  githubClient: GitHubInstallationClient;
  reviewResultId: string;
  jobId: string;
  installationId: number;
  repositoryId: number;
  owner: string;
  repo: string;
  pullNumber: number;
  headSha: string;
  diff: string;
  review: RepositoryReviewResult;
  lockOwner: string;
  leaseDurationMs?: number | undefined;
  maxInlineComments?: number | undefined;
  now?: (() => Date) | undefined;
  logger?:
    | {
        info?(meta: Record<string, unknown>, message: string): void;
        warn?(meta: Record<string, unknown>, message: string): void;
      }
    | undefined;
}

export interface PublishPullRequestReviewOutcome {
  published: boolean;
  skippedReason?:
    | "already_published"
    | "lease_held"
    | "stale_head_sha"
    | "pr_closed"
    | undefined;
  inlineCreatedCount: number;
  inlineUpdatedCount: number;
  inlineSkippedDuplicateCount: number;
  inlineResolvedCount: number;
  inlineFailedCount: number;
  summaryAction: "created" | "updated" | "unchanged" | "none";
  summaryCommentId: string | null;
}

export function sanitizeCommentText(input: string): string {
  const cleaned = redactGitHubSecrets(input)
    .replace(/gsk_[A-Za-z0-9_-]+/g, "[REDACTED]")
    .replace(/postgresql:\/\/[^@\s]+@/gi, "postgresql://[REDACTED]@")
    .replace(/postgres:\/\/[^@\s]+@/gi, "postgres://[REDACTED]@")
    .replace(/redis:\/\/[^@\s]+@/gi, "redis://[REDACTED]@");

  if (cleaned.length <= MAX_GITHUB_COMMENT_CHARS) {
    return cleaned;
  }
  return `${cleaned.slice(0, MAX_GITHUB_COMMENT_CHARS - 32)}\n\n...(truncated)`;
}

function hashBody(body: string): string {
  return createHash("sha256").update(body).digest("hex").slice(0, 24);
}

export function buildPrInlineCommentKey(
  finding: Pick<Finding, "ruleId" | "source" | "analyzer" | "filePath" | "line" | "inlineCommentLine" | "title">,
  occurrenceIndex = 0
): string {
  const path = finding.filePath ? normalizeRepoPath(finding.filePath) : "unknown";
  const line = finding.inlineCommentLine ?? finding.line;
  const raw = [
    finding.ruleId,
    finding.source,
    finding.analyzer ?? "",
    path,
    String(line),
    finding.title
  ].join("|");
  const digest = createHash("sha256").update(raw).digest("hex").slice(0, 16);
  return occurrenceIndex > 0 ? `${digest}-${occurrenceIndex}` : digest;
}

export function extractInlineMarkerKey(body: string): {
  key: string | null;
  ruleId: string | null;
  state: string | null;
} {
  const match = INLINE_MARKER_REGEX.exec(body);
  if (!match) {
    return { key: null, ruleId: null, state: null };
  }
  return {
    key: match[1] ?? null,
    ruleId: match[2] ? match[2] : null,
    state: match[3] ?? null
  };
}

export function hasSummaryMarker(body: string): boolean {
  return body.includes(SUMMARY_MARKER);
}

function sanitizeMarkerAttribute(value: string): string {
  return value
    .replace(/[\r\n\t]+/g, " ")
    .replace(/"/g, "'")
    .replace(/--+/g, "-")
    .replace(/[<>]/g, "")
    .trim();
}

function sanitizeInlineCode(value: string): string {
  return value.replace(/[`\r\n]+/g, " ").trim();
}

function sanitizeMarkdownOutsideCodeSpans(text: string): string {
  return text
    .replace(/!\[([^\]]*)\]\(([^)]+)\)/g, (_m, alt: string) => {
      const cleanAlt = alt.replace(/[`\r\n]/g, " ").trim();
      return cleanAlt ? `\`[image: ${cleanAlt}]\`` : "`[image]`";
    })
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_m, label: string, url: string) => {
      const cleanLabel = label.trim();
      const cleanUrl = url.replace(/[`\r\n\s]/g, "");
      return `${cleanLabel} (\`${cleanUrl}\`)`;
    })
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export function sanitizeMarkdownProse(input: string): string {
  const secretSafe = sanitizeCommentText(input);
  const parts = secretSafe.split(/(```[\s\S]*?```|`[^`\r\n]*`)/g);
  return parts
    .map((part, idx) =>
      idx % 2 === 1 ? part : sanitizeMarkdownOutsideCodeSpans(part)
    )
    .join("");
}

export function formatInlineCommentBody(params: {
  finding: Finding;
  commentKey: string;
}): string {
  const { finding, commentKey } = params;
  const explanation = sanitizeMarkdownProse(
    finding.description?.trim() || finding.explanation.trim()
  );
  const recommendation = sanitizeMarkdownProse(
    finding.suggestedFix?.trim() || finding.suggestion.trim()
  );

  const safeCommentKey = sanitizeMarkerAttribute(commentKey);
  const safeRuleAttr = sanitizeMarkerAttribute(finding.ruleId);
  const safeRuleCode = sanitizeInlineCode(finding.ruleId);
  const safeTitle = sanitizeMarkdownProse(finding.title.trim());
  const lines = [
    `<!-- reviewpilot:inline key="${safeCommentKey}" rule="${safeRuleAttr}" -->`,
    `**[${finding.severity}] ${safeTitle}** (\`${safeRuleCode}\`)`,
    "",
    explanation,
    "",
    `**Recommendation:** ${recommendation}`
  ];

  return sanitizeCommentText(lines.join("\n"));
}

export function formatResolvedOrOutdatedCommentBody(params: {
  commentKey: string;
  headSha: string;
  status: "RESOLVED" | "OUTDATED";
  ruleId?: string | null | undefined;
  previousTitle?: string | undefined;
}): string {
  const shortSha = params.headSha.slice(0, 7);
  const stateLabel = params.status === "OUTDATED" ? "outdated" : "resolved";
  const heading =
    params.status === "OUTDATED"
      ? `ReviewPilot — Outdated in \`${shortSha}\``
      : `ReviewPilot — Resolved in \`${shortSha}\``;
  const detail =
    params.status === "OUTDATED"
      ? "This line/finding moved or is no longer present at this diff location in the latest commit."
      : "This finding was no longer detected in the latest commit.";

  const safeCommentKey = sanitizeMarkerAttribute(params.commentKey);
  const safeRule = params.ruleId
    ? sanitizeMarkerAttribute(params.ruleId)
    : "";
  const safeRulePart = safeRule ? ` rule="${safeRule}"` : "";
  const safePrevTitle = params.previousTitle
    ? sanitizeMarkdownProse(params.previousTitle)
    : undefined;
  return sanitizeCommentText(
    [
      `<!-- reviewpilot:inline key="${safeCommentKey}"${safeRulePart} state="${stateLabel}" -->`,
      `✅ **${heading}**`,
      "",
      ...(safePrevTitle ? [`*Previous finding:* ${safePrevTitle}`, ""] : []),
      detail
    ].join("\n")
  );
}

export function formatSummaryCommentBody(params: {
  review: RepositoryReviewResult;
  headSha: string;
  inlinePublishedCount: number;
  unmappedFindings: readonly Finding[];
  resolvedCount: number;
}): string {
  const { review, headSha, inlinePublishedCount, unmappedFindings, resolvedCount } =
    params;
  const shortSha = headSha.slice(0, 7);
  const allFindings = review.allFindings ?? review.findings;
  const counts = {
    critical: 0,
    high: 0,
    medium: 0,
    low: 0,
    info: 0
  };
  for (const f of allFindings) {
    if (f.severity === "Critical") counts.critical += 1;
    else if (f.severity === "High") counts.high += 1;
    else if (f.severity === "Medium") counts.medium += 1;
    else if (f.severity === "Low") counts.low += 1;
    else if (f.severity === "Info") counts.info += 1;
  }
  const totalCount = review.findingStats.totalCount;
  const topFindings = allFindings.slice(0, 8);

  const lines: string[] = [
    SUMMARY_MARKER,
    `### ReviewPilot Code Review (\`${shortSha}\`)`,
    "",
    `- **Risk Level:** \`${review.prRisk}\``,
    `- **Code Strength:** \`${Math.round(review.codeStrength.score)}/100\``,
    `- **AI Review:** \`${review.aiReviewStatus}\` — ${sanitizeMarkdownProse(review.aiReviewMessage)}`,
    `- **Findings:** ${totalCount} total (\`Critical\`: ${counts.critical}, \`High\`: ${counts.high}, \`Medium\`: ${counts.medium}, \`Low\`: ${counts.low}, \`Info\`: ${counts.info}) · ${inlinePublishedCount} active inline comment(s)`
  ];

  if (resolvedCount > 0) {
    lines.push(`- **Resolved / Outdated:** ${resolvedCount} previous comment(s) updated`);
  }

  if (topFindings.length > 0) {
    lines.push("", "#### Key Findings");
    for (const f of topFindings) {
      const loc = f.filePath
        ? `\`${sanitizeInlineCode(normalizeRepoPath(f.filePath))}:${f.inlineCommentLine ?? f.line}\``
        : "`general`";
      lines.push(
        `- **[${f.severity}]** ${loc} — ${sanitizeMarkdownProse(f.title)} (\`${sanitizeInlineCode(f.ruleId)}\`)`
      );
    }
    if (allFindings.length > topFindings.length) {
      lines.push(
        `- *...and ${allFindings.length - topFindings.length} additional finding(s).*`
      );
    }
  } else {
    lines.push("", "No actionable issues detected in the reviewed changes.");
  }

  if (unmappedFindings.length > 0) {
    lines.push("", "#### Summary-Only Findings (not mapped to PR diff lines)");
    for (const uf of unmappedFindings.slice(0, 5)) {
      const rec = sanitizeMarkdownProse((uf.suggestedFix ?? uf.suggestion).trim());
      lines.push(
        `- **[${uf.severity}]** ${sanitizeMarkdownProse(uf.title)} (\`${sanitizeInlineCode(uf.ruleId)}\`) — ${rec}`
      );
    }
    if (unmappedFindings.length > 5) {
      lines.push(
        `- *...and ${unmappedFindings.length - 5} more summary-only finding(s).*`
      );
    }
  }

  return sanitizeCommentText(lines.join("\n"));
}

function buildDiffLineLookup(diff: string): Map<
  string,
  {
    changeType: ChangedFile["changeType"];
    isBinary: boolean;
    addedLines: Set<number>;
    hunkNewLines: Set<number>;
  }
> {
  const lookup = new Map<
    string,
    {
      changeType: ChangedFile["changeType"];
      isBinary: boolean;
      addedLines: Set<number>;
      hunkNewLines: Set<number>;
    }
  >();

  if (!diff.trim()) {
    return lookup;
  }

  const parsed = parseUnifiedDiff(diff);
  for (const file of parsed.files) {
    const hunkNewLines = new Set<number>();
    for (const hunk of file.hunks) {
      for (const line of hunk.lines) {
        if (line.newLineNumber !== null) {
          hunkNewLines.add(line.newLineNumber);
        }
      }
    }
    const normalizedPath = normalizeRepoPath(file.path);
    lookup.set(normalizedPath, {
      changeType: file.changeType,
      isBinary: file.isBinary,
      addedLines: new Set(file.addedLines),
      hunkNewLines
    });
  }

  return lookup;
}

/**
 * Validate findings against the PR unified diff and map only findings anchored to
 * valid RIGHT-side diff lines (never deleted lines, binary files, or lines outside hunks).
 */
export function mapFindingsToGitHubInlineComments(params: {
  diff: string;
  findings: readonly Finding[];
  maxInlineComments?: number | undefined;
}): InlineCommentMappingResult {
  const maxInline = Math.max(
    1,
    Math.min(100, params.maxInlineComments ?? DEFAULT_MAX_INLINE_COMMENTS)
  );
  const diffLookup = buildDiffLineLookup(params.diff);
  const inlineComments: MappedInlineComment[] = [];
  const unmappedFindings: Finding[] = [];
  const seenKeyCounts = new Map<string, number>();
  let skippedInvalidCount = 0;

  for (const finding of params.findings) {
    if (!finding.filePath) {
      unmappedFindings.push(finding);
      skippedInvalidCount += 1;
      continue;
    }

    const normPath = normalizeRepoPath(finding.filePath);
    const diffFile = diffLookup.get(normPath);
    if (!diffFile || diffFile.changeType === "deleted" || diffFile.isBinary) {
      unmappedFindings.push(finding);
      skippedInvalidCount += 1;
      continue;
    }

    const candidateLine = finding.inlineCommentLine ?? finding.line;
    if (!Number.isInteger(candidateLine) || candidateLine <= 0) {
      unmappedFindings.push(finding);
      skippedInvalidCount += 1;
      continue;
    }

    const isCommentableLine =
      diffFile.addedLines.has(candidateLine) ||
      (!finding.preExisting && diffFile.hunkNewLines.has(candidateLine));

    if (!isCommentableLine) {
      unmappedFindings.push(finding);
      skippedInvalidCount += 1;
      continue;
    }

    if (inlineComments.length >= maxInline) {
      unmappedFindings.push(finding);
      continue;
    }

    const baseKey = buildPrInlineCommentKey(
      { ...finding, filePath: normPath, inlineCommentLine: candidateLine },
      0
    );
    const prevCount = seenKeyCounts.get(baseKey) ?? 0;
    seenKeyCounts.set(baseKey, prevCount + 1);
    const commentKey =
      prevCount === 0
        ? baseKey
        : buildPrInlineCommentKey(
            { ...finding, filePath: normPath, inlineCommentLine: candidateLine },
            prevCount
          );

    const body = formatInlineCommentBody({ finding, commentKey });
    inlineComments.push({
      commentKey,
      findingKey: commentKey,
      ruleId: finding.ruleId,
      severity: finding.severity,
      filePath: normPath,
      lineNumber: candidateLine,
      title: finding.title,
      body,
      bodyHash: hashBody(body)
    });
  }

  return {
    inlineComments,
    unmappedFindings,
    skippedInvalidCount
  };
}

function isNotFoundGitHubError(error: unknown): boolean {
  return error instanceof GitHubApiError && error.status === 404;
}

function isValidationGitHubError(error: unknown): boolean {
  return (
    error instanceof GitHubApiError &&
    (error.status === 422 || error.code === "VALIDATION_ERROR")
  );
}

/**
 * Publish PR summary and validated inline review comments to GitHub idempotently,
 * preventing duplicates via PostgreSQL leases + PullRequestComment tracking + HTML markers.
 */
export async function publishPullRequestReview(
  params: PublishPullRequestReviewParams
): Promise<PublishPullRequestReviewOutcome> {
  const now = params.now ?? (() => new Date());
  const leaseDurationMs =
    params.leaseDurationMs ?? DEFAULT_PUBLICATION_LEASE_MS;

  const lease = await params.persistence.prComments.acquirePublicationLease({
    reviewResultId: params.reviewResultId,
    jobId: params.jobId,
    installationId: params.installationId,
    repositoryId: params.repositoryId,
    pullRequestNumber: params.pullNumber,
    headSha: params.headSha,
    lockOwner: params.lockOwner,
    leaseDurationMs,
    now: now()
  });

  if (!lease.acquired) {
    return {
      published: false,
      skippedReason:
        lease.reason === "already_published"
          ? "already_published"
          : lease.reason === "lease_held"
            ? "lease_held"
            : "stale_head_sha",
      inlineCreatedCount: 0,
      inlineUpdatedCount: 0,
      inlineSkippedDuplicateCount: 0,
      inlineResolvedCount: 0,
      inlineFailedCount: 0,
      summaryAction: "none",
      summaryCommentId: null
    };
  }

  try {
    // Verify PR is still open and at expected headSha before posting any comments.
    const livePr = await params.githubClient.getPullRequestHeadSha(
      params.owner,
      params.repo,
      params.pullNumber
    );

    if (livePr.state === "closed") {
      await params.persistence.prComments.markPublicationFailed({
        reviewResultId: params.reviewResultId,
        lockOwner: params.lockOwner,
        errorCode: "PR_CLOSED",
        now: now()
      });
      return {
        published: false,
        skippedReason: "pr_closed",
        inlineCreatedCount: 0,
        inlineUpdatedCount: 0,
        inlineSkippedDuplicateCount: 0,
        inlineResolvedCount: 0,
        inlineFailedCount: 0,
        summaryAction: "none",
        summaryCommentId: null
      };
    }

    if (
      livePr.headSha.trim().toLowerCase() !==
      params.headSha.trim().toLowerCase()
    ) {
      await params.persistence.prComments.markPublicationFailed({
        reviewResultId: params.reviewResultId,
        lockOwner: params.lockOwner,
        errorCode: "STALE_HEAD_SHA",
        now: now()
      });
      return {
        published: false,
        skippedReason: "stale_head_sha",
        inlineCreatedCount: 0,
        inlineUpdatedCount: 0,
        inlineSkippedDuplicateCount: 0,
        inlineResolvedCount: 0,
        inlineFailedCount: 0,
        summaryAction: "none",
        summaryCommentId: null
      };
    }

    const mapped = mapFindingsToGitHubInlineComments({
      diff: params.diff,
      findings: params.review.findings,
      maxInlineComments: params.maxInlineComments
    });

    const [dbComments, liveInlineComments, liveIssueComments] =
      await Promise.all([
        params.persistence.prComments.listByPullRequest(
          params.repositoryId,
          params.pullNumber
        ),
        params.githubClient.listPullRequestReviewComments(
          params.owner,
          params.repo,
          params.pullNumber
        ),
        params.githubClient.listIssueComments(
          params.owner,
          params.repo,
          params.pullNumber
        )
      ]);

    const dbInlineByKey = new Map<string, PullRequestCommentRecord>();
    let dbSummary: PullRequestCommentRecord | undefined;
    for (const c of dbComments) {
      if (c.kind === "SUMMARY") {
        dbSummary = c;
      } else if (c.kind === "INLINE") {
        dbInlineByKey.set(c.commentKey, c);
      }
    }

    const liveInlineByKey = new Map<
      string,
      { id: string; body: string; ruleId: string | null; state: string | null }
    >();
    for (const lc of liveInlineComments) {
      const marker = extractInlineMarkerKey(lc.body);
      if (marker.key) {
        liveInlineByKey.set(marker.key, {
          id: lc.id,
          body: lc.body,
          ruleId: marker.ruleId,
          state: marker.state
        });
      }
    }

    let liveSummaryId: string | null = dbSummary?.githubCommentId ?? null;
    let liveSummaryBody: string | null = null;
    for (const ic of liveIssueComments) {
      if (hasSummaryMarker(ic.body)) {
        liveSummaryId = ic.id;
        liveSummaryBody = ic.body;
        break;
      }
    }

    const desiredByKey = new Map<string, MappedInlineComment>();
    for (const item of mapped.inlineComments) {
      desiredByKey.set(item.commentKey, item);
    }

    let inlineCreatedCount = 0;
    let inlineUpdatedCount = 0;
    let inlineSkippedDuplicateCount = 0;
    let inlineResolvedCount = 0;
    let inlineFailedCount = 0;

    const toCreate: MappedInlineComment[] = [];

    // 1. Reconcile desired inline comments (keep unchanged, update changed, queue new).
    for (const item of mapped.inlineComments) {
      const dbExisting = dbInlineByKey.get(item.commentKey);
      const liveExisting = liveInlineByKey.get(item.commentKey);
      const existingGithubId =
        liveExisting?.id ?? dbExisting?.githubCommentId ?? null;

      if (existingGithubId) {
        const liveBodyHash = liveExisting ? hashBody(liveExisting.body) : null;
        const isUnchanged =
          (dbExisting?.status === "ACTIVE" &&
            dbExisting.bodyHash === item.bodyHash &&
            liveExisting?.state !== "resolved" &&
            liveExisting?.state !== "outdated") ||
          (liveBodyHash !== null && liveBodyHash === item.bodyHash);

        if (isUnchanged) {
          inlineSkippedDuplicateCount += 1;
          await params.persistence.prComments.upsertComment({
            installationId: params.installationId,
            repositoryId: params.repositoryId,
            pullRequestNumber: params.pullNumber,
            kind: "INLINE",
            commentKey: item.commentKey,
            findingKey: item.findingKey,
            headSha: params.headSha,
            filePath: item.filePath,
            lineNumber: item.lineNumber,
            githubCommentId: existingGithubId,
            githubReviewId: dbExisting?.githubReviewId ?? null,
            bodyHash: item.bodyHash,
            status: "ACTIVE",
            reviewResultId: params.reviewResultId
          });
          continue;
        }

        try {
          await params.githubClient.updatePullRequestReviewComment(
            params.owner,
            params.repo,
            existingGithubId,
            item.body
          );
          inlineUpdatedCount += 1;
          await params.persistence.prComments.upsertComment({
            installationId: params.installationId,
            repositoryId: params.repositoryId,
            pullRequestNumber: params.pullNumber,
            kind: "INLINE",
            commentKey: item.commentKey,
            findingKey: item.findingKey,
            headSha: params.headSha,
            filePath: item.filePath,
            lineNumber: item.lineNumber,
            githubCommentId: existingGithubId,
            githubReviewId: dbExisting?.githubReviewId ?? null,
            bodyHash: item.bodyHash,
            status: "ACTIVE",
            reviewResultId: params.reviewResultId
          });
        } catch (error) {
          if (isNotFoundGitHubError(error)) {
            // Comment was deleted on GitHub; recreate cleanly.
            toCreate.push(item);
          } else {
            throw error;
          }
        }
      } else {
        toCreate.push(item);
      }
    }

    // 2. Mark disappeared or moved inline comments from prior commits as RESOLVED / OUTDATED.
    const activePriorKeys = new Set<string>();
    for (const [key, rec] of dbInlineByKey.entries()) {
      if (rec.status === "ACTIVE" && !desiredByKey.has(key)) {
        activePriorKeys.add(key);
      }
    }
    for (const [key, live] of liveInlineByKey.entries()) {
      if (
        !desiredByKey.has(key) &&
        live.state !== "resolved" &&
        live.state !== "outdated"
      ) {
        activePriorKeys.add(key);
      }
    }

    for (const priorKey of activePriorKeys) {
      const dbPrior = dbInlineByKey.get(priorKey);
      const livePrior = liveInlineByKey.get(priorKey);
      const githubId = livePrior?.id ?? dbPrior?.githubCommentId ?? null;

      // Classify as OUTDATED if a new finding for the same rule/file appeared at a different line.
      const priorRuleId = livePrior?.ruleId ?? null;
      const movedToNewLine =
        dbPrior?.filePath !== null &&
        dbPrior?.filePath !== undefined &&
        mapped.inlineComments.some(
          (c) =>
            c.filePath === dbPrior.filePath &&
            (priorRuleId === null || c.ruleId === priorRuleId)
        );
      const nextStatus: "RESOLVED" | "OUTDATED" = movedToNewLine
        ? "OUTDATED"
        : "RESOLVED";

      const updatedBody = formatResolvedOrOutdatedCommentBody({
        commentKey: priorKey,
        headSha: params.headSha,
        status: nextStatus,
        ruleId: priorRuleId
      });

      if (githubId) {
        try {
          await params.githubClient.updatePullRequestReviewComment(
            params.owner,
            params.repo,
            githubId,
            updatedBody
          );
        } catch (error) {
          if (!isNotFoundGitHubError(error)) {
            if (error instanceof GitHubApiError && (error.code === "RATE_LIMITED" || error.status >= 500 || error.code === "FORBIDDEN" || error.code === "UNAUTHORIZED")) {
              throw error;
            }
            params.logger?.warn?.(
              { commentKey: priorKey, githubId },
              "Failed to update outdated ReviewPilot comment; continuing."
            );
          }
        }
      }

      if (dbPrior) {
        await params.persistence.prComments.markCommentStatus({
          repositoryId: params.repositoryId,
          pullRequestNumber: params.pullNumber,
          kind: "INLINE",
          commentKey: priorKey,
          status: nextStatus,
          headSha: params.headSha,
          bodyHash: hashBody(updatedBody),
          reviewResultId: params.reviewResultId
        });
      } else if (githubId) {
        await params.persistence.prComments.upsertComment({
          installationId: params.installationId,
          repositoryId: params.repositoryId,
          pullRequestNumber: params.pullNumber,
          kind: "INLINE",
          commentKey: priorKey,
          headSha: params.headSha,
          githubCommentId: githubId,
          bodyHash: hashBody(updatedBody),
          status: nextStatus,
          reviewResultId: params.reviewResultId
        });
      }
      inlineResolvedCount += 1;
    }

    // 3. Publish new inline comments as a batched PR Review (with partial-failure individual fallback).
    if (toCreate.length > 0) {
      let createdReviewId: string | null = null;
      let batchSucceeded = false;

      try {
        const createdReview = await params.githubClient.createPullRequestReview(
          params.owner,
          params.repo,
          params.pullNumber,
          {
            commitId: params.headSha,
            body: `ReviewPilot automated inline review for \`${params.headSha.slice(0, 7)}\`.`,
            comments: toCreate.map((c) => ({
              path: c.filePath,
              line: c.lineNumber,
              side: "RIGHT",
              body: c.body
            }))
          }
        );
        createdReviewId = createdReview.id || null;
        batchSucceeded = true;
      } catch (error) {
        if (!isValidationGitHubError(error)) {
          throw error;
        }
        params.logger?.warn?.(
          {
            pullNumber: params.pullNumber,
            count: toCreate.length
          },
          "Batch PR review rejected by GitHub validation; falling back to per-comment publication."
        );
      }

      if (batchSucceeded) {
        const refreshedComments =
          await params.githubClient.listPullRequestReviewComments(
            params.owner,
            params.repo,
            params.pullNumber
          );
        const refreshedByKey = new Map<string, string>();
        for (const rc of refreshedComments) {
          const marker = extractInlineMarkerKey(rc.body);
          if (marker.key) {
            refreshedByKey.set(marker.key, rc.id);
          }
        }

        for (const item of toCreate) {
          const commentId = refreshedByKey.get(item.commentKey) ?? null;
          await params.persistence.prComments.upsertComment({
            installationId: params.installationId,
            repositoryId: params.repositoryId,
            pullRequestNumber: params.pullNumber,
            kind: "INLINE",
            commentKey: item.commentKey,
            findingKey: item.findingKey,
            headSha: params.headSha,
            filePath: item.filePath,
            lineNumber: item.lineNumber,
            githubCommentId: commentId,
            githubReviewId: createdReviewId,
            bodyHash: item.bodyHash,
            status: "ACTIVE",
            reviewResultId: params.reviewResultId
          });
          inlineCreatedCount += 1;
        }
      } else {
        for (const item of toCreate) {
          try {
            const created =
              await params.githubClient.createPullRequestReviewComment(
                params.owner,
                params.repo,
                params.pullNumber,
                {
                  commitId: params.headSha,
                  path: item.filePath,
                  line: item.lineNumber,
                  side: "RIGHT",
                  body: item.body
                }
              );
            await params.persistence.prComments.upsertComment({
              installationId: params.installationId,
              repositoryId: params.repositoryId,
              pullRequestNumber: params.pullNumber,
              kind: "INLINE",
              commentKey: item.commentKey,
              findingKey: item.findingKey,
              headSha: params.headSha,
              filePath: item.filePath,
              lineNumber: item.lineNumber,
              githubCommentId: created.id,
              githubReviewId: null,
              bodyHash: item.bodyHash,
              status: "ACTIVE",
              reviewResultId: params.reviewResultId
            });
            inlineCreatedCount += 1;
          } catch (singleErr) {
            if (!isValidationGitHubError(singleErr)) {
              throw singleErr;
            }
            inlineFailedCount += 1;
            params.logger?.warn?.(
              {
                pullNumber: params.pullNumber,
                filePath: item.filePath,
                lineNumber: item.lineNumber,
                commentKey: item.commentKey
              },
              "Skipped unpublishable inline comment position after GitHub 422 validation error."
            );
          }
        }
      }
    }

    // 4. Publish or update the single PR Summary comment.
    const activeInlineTotal =
      inlineCreatedCount + inlineUpdatedCount + inlineSkippedDuplicateCount;
    const summaryBody = formatSummaryCommentBody({
      review: params.review,
      headSha: params.headSha,
      inlinePublishedCount: activeInlineTotal,
      unmappedFindings: mapped.unmappedFindings,
      resolvedCount: inlineResolvedCount
    });
    const summaryHash = hashBody(summaryBody);

    let summaryAction: PublishPullRequestReviewOutcome["summaryAction"] =
      "created";
    let finalSummaryId: string | null = liveSummaryId;

    if (liveSummaryId) {
      const existingSummaryHash = liveSummaryBody
        ? hashBody(liveSummaryBody)
        : dbSummary?.bodyHash;
      if (existingSummaryHash === summaryHash) {
        summaryAction = "unchanged";
      } else {
        try {
          const updated = await params.githubClient.updateIssueComment(
            params.owner,
            params.repo,
            liveSummaryId,
            summaryBody
          );
          finalSummaryId = updated.id;
          summaryAction = "updated";
        } catch (error) {
          if (isNotFoundGitHubError(error)) {
            const created = await params.githubClient.createIssueComment(
              params.owner,
              params.repo,
              params.pullNumber,
              summaryBody
            );
            finalSummaryId = created.id;
            summaryAction = "created";
          } else {
            throw error;
          }
        }
      }
    } else {
      const created = await params.githubClient.createIssueComment(
        params.owner,
        params.repo,
        params.pullNumber,
        summaryBody
      );
      finalSummaryId = created.id;
      summaryAction = "created";
    }

    await params.persistence.prComments.upsertComment({
      installationId: params.installationId,
      repositoryId: params.repositoryId,
      pullRequestNumber: params.pullNumber,
      kind: "SUMMARY",
      commentKey: "summary",
      headSha: params.headSha,
      githubCommentId: finalSummaryId,
      bodyHash: summaryHash,
      status: "ACTIVE",
      reviewResultId: params.reviewResultId
    });

    const completed = await params.persistence.prComments.markPublicationCompleted({
      reviewResultId: params.reviewResultId,
      lockOwner: params.lockOwner,
      now: now()
    });

    if (!completed) {
      return {
        published: false,
        skippedReason: "lease_held",
        inlineCreatedCount,
        inlineUpdatedCount,
        inlineSkippedDuplicateCount,
        inlineResolvedCount,
        inlineFailedCount,
        summaryAction,
        summaryCommentId: finalSummaryId
      };
    }

    return {
      published: true,
      inlineCreatedCount,
      inlineUpdatedCount,
      inlineSkippedDuplicateCount,
      inlineResolvedCount,
      inlineFailedCount,
      summaryAction,
      summaryCommentId: finalSummaryId
    };
  } catch (error) {
    const code =
      error instanceof GitHubApiError
        ? `GITHUB_${error.code}`
        : "PUBLICATION_ERROR";
    await params.persistence.prComments
      .markPublicationFailed({
        reviewResultId: params.reviewResultId,
        lockOwner: params.lockOwner,
        errorCode: code,
        now: now()
      })
      .catch(() => undefined);
    throw error;
  }
}
