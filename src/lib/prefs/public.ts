/**
 * profiles.extra as it may leave the server. The bag also holds things only the server uses: the encrypted
 * Slack webhook (news.slack) and the hashes of the person's MCP keys (apiKeys). Responses that return the
 * bag (GET and POST /api/prefs, /api/profile) send this instead, so neither reaches a browser, an extension
 * or a log. Settings reads Slack as connected or not (slackConnected) and the keys from /api/mcp/keys.
 */
export function publicExtra(extra: unknown): Record<string, unknown> {
  if (!extra || typeof extra !== "object" || Array.isArray(extra)) return {};
  const out: Record<string, unknown> = { ...(extra as Record<string, unknown>) };
  if (out.news && typeof out.news === "object" && !Array.isArray(out.news)) {
    const { slack, ...news } = out.news as Record<string, unknown>;
    out.news = { ...news, slackConnected: typeof slack === "string" && slack.length > 0 };
  }
  delete out.apiKeys;
  return out;
}

/** A profiles row with its extra made public. */
export function publicProfile<T extends { extra?: unknown }>(row: T | null | undefined): (Omit<T, "extra"> & { extra: Record<string, unknown> }) | null {
  if (!row) return null;
  return { ...row, extra: publicExtra(row.extra) };
}
