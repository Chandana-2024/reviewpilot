import type { ReactNode } from "react";
import { AlertTriangle, CheckCircle2, Inbox } from "lucide-react";

export function formatPercent(value: number | null | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "N/A";
  return `${(value * 100).toFixed(1)}%`;
}

export function formatDurationMs(value: number | null | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "Unavailable";
  if (value < 1000) return `${Math.round(value)} ms`;
  return `${(value / 1000).toFixed(2)} s`;
}

export function formatNumberOrUnavailable(
  value: number | null | undefined
): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "Unavailable";
  return value.toLocaleString();
}

export function formatUsdOrUnavailable(
  value: number | null | undefined
): string {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return "Unavailable (no pricing configured)";
  }
  return `$${value.toFixed(value < 0.01 ? 6 : 4)}`;
}

export function SeverityBadge({ severity }: { severity: string }) {
  const norm = severity.toLowerCase();
  return <span className={`severity severity-${norm}`}>{severity}</span>;
}

export function RiskBadge({ risk }: { risk: string }) {
  const norm = risk.toLowerCase();
  return <span className={`risk-badge risk-${norm}`}>{risk}</span>;
}

export function StatusPill({ status }: { status: string }) {
  const norm = status.toLowerCase();
  const variant =
    norm === "completed" || norm === "reviewed" || norm === "verified" || norm === "accepted"
      ? "completed"
      : norm === "failed" || norm === "error" || norm === "unavailable" || norm === "false_positive"
        ? "unavailable"
        : "skipped";
  return <span className={`status-pill pill-${variant}`}>{status}</span>;
}

export function StatCard({
  label,
  value,
  sublabel
}: {
  label: string;
  value: string | number;
  sublabel?: string | undefined;
}) {
  return (
    <div className="panel stat-card">
      <div className="stat-label">{label}</div>
      <div className="stat-value">{value}</div>
      {sublabel && <div className="meta-sub">{sublabel}</div>}
    </div>
  );
}

export function EmptyState({
  title,
  description,
  action
}: {
  title: string;
  description: string;
  action?: ReactNode;
}) {
  return (
    <div className="panel empty-panel">
      <div className="empty-icon">
        <Inbox size={20} />
      </div>
      <h3>{title}</h3>
      <p>{description}</p>
      {action}
    </div>
  );
}

export function AlertBanner({
  kind,
  message
}: {
  kind: "error" | "success" | "warning";
  message: string;
}) {
  return (
    <div
      className={
        kind === "success"
          ? "dashboard-success"
          : kind === "warning"
            ? "dashboard-warning"
            : "dashboard-alert"
      }
      role={kind === "error" ? "alert" : "status"}
    >
      {kind === "success" ? (
        <CheckCircle2 size={14} style={{ flexShrink: 0 }} />
      ) : (
        <AlertTriangle size={14} style={{ flexShrink: 0 }} />
      )}
      <span>{message}</span>
    </div>
  );
}

export function HorizontalBarChart({
  title,
  items
}: {
  title: string;
  items: Array<{ label: string; value: number; tone?: "critical" | "high" | "medium" | "low" | "info" | "accent" }>;
}) {
  const max = Math.max(1, ...items.map((i) => i.value));
  return (
    <div className="panel section-card">
      <h3>{title}</h3>
      <div className="bar-chart" role="img" aria-label={title}>
        {items.map((item) => {
          const pct = Math.max(0, Math.min(100, Math.round((item.value / max) * 100)));
          return (
            <div className="bar-row" key={item.label}>
              <span className="bar-label">{item.label}</span>
              <div className="bar-track">
                <div
                  className={`bar-fill bar-${item.tone ?? "accent"}`}
                  style={{ width: `${item.value > 0 ? Math.max(4, pct) : 0}%` }}
                />
              </div>
              <span className="bar-value">{item.value}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}
