/**
 * Pure helpers for the public Feedback & Roadmap portal and its two-way GitHub
 * Issues sync. Kept DOM-free so they are directly unit-tested in Node.
 */

export type FeedbackKind = "feature" | "bug" | "improvement";
export type FeedbackStatus = "under_review" | "planned" | "in_progress" | "shipped" | "declined";

export const KIND_LABELS: Record<FeedbackKind, string> = {
  feature: "Feature request",
  bug: "Bug report",
  improvement: "Improvement",
};

export const STATUS_LABELS: Record<FeedbackStatus, string> = {
  under_review: "Under review",
  planned: "Planned",
  in_progress: "In progress",
  shipped: "Shipped",
  declined: "Not planned",
};

/**
 * Map a GitHub Issue's state, state_reason, and label names to a portal
 * FeedbackStatus. Mirrors `.github/workflows/feedback-sync.yml`.
 */
export function mapGithubIssueToFeedbackStatus(
  state: string,
  stateReason: string | null | undefined,
  labels: readonly string[],
): FeedbackStatus {
  const lower = new Set(labels.map((l) => l.trim().toLowerCase()));
  if (state === "closed") {
    if (stateReason === "not_planned" || lower.has("wontfix") || lower.has("declined") || lower.has("invalid")) {
      return "declined";
    }
    return "shipped";
  }
  if (lower.has("in-progress") || lower.has("in progress")) return "in_progress";
  if (lower.has("planned") || lower.has("roadmap")) return "planned";
  return "under_review";
}

/** Build a pre-filled GitHub new-issue URL for 1-click admin escalation. */
export function buildGithubIssueUrl(
  repo: string,
  post: { id: string; kind: FeedbackKind; title: string; body: string; author_name: string; app_context?: string; vote_count?: number },
): string {
  const label = post.kind === "bug" ? "bug" : "enhancement";
  const lines = [
    post.body.trim() || "_No additional details provided._",
    "",
    "---",
    `- **Feedback portal ID:** \`${post.id}\``,
    `- **Submitted by:** ${post.author_name || "OsaBooks user"}`,
    ...(post.vote_count !== undefined ? [`- **Upvotes at sync:** ${post.vote_count}`] : []),
    ...(post.app_context ? [`- **App context:** ${post.app_context}`] : []),
  ];
  const params = new URLSearchParams({
    title: post.title,
    body: lines.join("\n"),
    labels: `from-portal,${label}`,
  });
  return `https://github.com/${repo}/issues/new?${params.toString()}`;
}

export function formatShortDate(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleDateString("en-NZ", { day: "numeric", month: "short", year: "numeric" });
}
