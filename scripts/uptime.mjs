/**
 * Is youbank.dev up? Run every ten minutes by .github/workflows/uptime.yml, from outside Vercel, so it still
 * answers when Vercel itself has stopped serving the site (on Dec 17, 2026 the site answered every page with
 * "402 Payment required, DEPLOYMENT_DISABLED" and nothing noticed).
 *
 * Probes /api/health, the home page and the sign-in page. One failing round is not enough: it waits and
 * tries again, so a single slow answer opens nothing. When the site is down it opens one GitHub issue
 * labelled "uptime" (GitHub emails the repository's owner), adds a comment if the reason changes, and
 * closes it with a note once the site answers again.
 *
 *   node scripts/uptime.mjs                      (check only: prints the verdict, exits 1 when down)
 *   GITHUB_TOKEN=… GITHUB_REPOSITORY=owner/repo node scripts/uptime.mjs --issue
 *
 * No dependencies and no secrets beyond the workflow's own token. The pure parts are tested in
 * scripts/test-uptime.ts.
 */

import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const DEFAULT_BASE = "https://youbank.dev";
export const PATHS = ["/api/health", "/", "/sign-in"];
export const LABEL = "uptime";
export const TITLE = "youbank.dev is down";
const VERCEL_ERROR = /\b((?:DEPLOYMENT|FUNCTION|EDGE_FUNCTION|MIDDLEWARE|ROUTER|DNS|INTERNAL)_[A-Z_]+|NOT_FOUND)\b/;

/**
 * One probe's answer, in words. `res` is { status, body, headers } or null when the request failed;
 * `error` is the failure. Pure.
 * Returns { state: "up" | "degraded" | "down", reason }.
 */
export function classifyProbe(path, res, error) {
  if (!res) {
    const code = error?.cause?.code ?? error?.code ?? "";
    if (error?.name === "TimeoutError" || error?.name === "AbortError") return { state: "down", reason: `${path} did not answer within 20 seconds.` };
    if (code === "ENOTFOUND" || code === "EAI_AGAIN") return { state: "down", reason: `${path}: the domain does not resolve (DNS). Check the domain's DNS records and that youbank.dev is still registered.` };
    if (/CERT|SSL|TLS/i.test(code) || /certificate/i.test(String(error?.cause?.message ?? error?.message ?? ""))) return { state: "down", reason: `${path}: the HTTPS certificate is not valid. Check the domain in Vercel → Settings → Domains.` };
    return { state: "down", reason: `${path} could not be reached (${code || error?.name || "network error"}).` };
  }
  const body = typeof res.body === "string" ? res.body : "";
  // Vercel names its own refusals in a header and on its plain error page ("Payment required DEPLOYMENT_DISABLED").
  const vercelError = res.headers?.["x-vercel-error"] || (VERCEL_ERROR.exec(body)?.[1] ?? "");
  if (res.status === 402 || vercelError === "DEPLOYMENT_DISABLED") {
    return { state: "down", reason: `${path} answers ${res.status} ${vercelError || "Payment required"}: Vercel has turned the site off, usually for an unpaid invoice or a card that was declined. Open vercel.com → Settings → Billing, settle it, then redeploy main.` };
  }
  if (vercelError === "DEPLOYMENT_NOT_FOUND" || vercelError === "DEPLOYMENT_PAUSED") {
    return { state: "down", reason: `${path} answers ${res.status} ${vercelError}: the project has no live deployment (paused or removed). Check the project in Vercel and redeploy main.` };
  }
  if (path === "/api/health") {
    let h = null;
    try { h = JSON.parse(body); } catch { /* not JSON: judged by status below */ }
    if (h && typeof h.status === "string") {
      if (h.status === "down") return { state: "down", reason: `/api/health says down: ${failedChecks(h) || "see the health page"}.` };
      if (res.status >= 500) return { state: "down", reason: `/api/health answers ${res.status}.` };
      if (h.status === "degraded") return { state: "degraded", reason: `/api/health says degraded: ${failedChecks(h) || "a check is not passing"}.` };
      if (res.status === 200) return { state: "up", reason: "/api/health is ok." };
    }
  }
  if (res.status >= 500) return { state: "down", reason: `${path} answers ${res.status}${vercelError ? ` ${vercelError}` : ""}.` };
  if (res.status >= 400) return { state: "down", reason: `${path} answers ${res.status}${vercelError ? ` ${vercelError}` : ""}.` };
  return { state: "up", reason: `${path} answers ${res.status}.` };
}

/** The names of the health checks that are not passing ("database, env"). Pure. */
export function failedChecks(h) {
  return Object.entries(h?.checks ?? {}).filter(([, c]) => c && typeof c === "object" && c.ok === false).map(([k]) => k).join(", ");
}

/** The site's state from one round of probes: the worst of them, with every reason that is not "up". Pure. */
export function verdict(results) {
  const rank = { up: 0, degraded: 1, down: 2 };
  const state = results.reduce((s, r) => (rank[r.state] > rank[s] ? r.state : s), "up");
  // The same trouble on several pages is said once, naming them: "/api/health, / and /sign-in answer 402 …".
  const groups = new Map();
  for (const r of results.filter((x) => x.state !== "up")) {
    const m = /^(\/\S*?):? (.*)$/s.exec(r.reason);
    const [path, rest] = m ? [m[1], m[2]] : ["", r.reason];
    groups.set(rest, [...(groups.get(rest) ?? []), path]);
  }
  const reasons = [...groups].map(([rest, paths]) => {
    const named = paths.filter(Boolean);
    if (!named.length) return rest;
    const list = named.length === 1 ? named[0] : `${named.slice(0, -1).join(", ")} and ${named.at(-1)}`;
    return `${list} ${named.length > 1 ? rest.replace(/^answers\b/, "answer").replace(/^does not\b/, "do not").replace(/^says\b/, "say") : rest}`;
  });
  return { state, reasons };
}

/** What to do about the issue: "open", "comment", "close" or "none". Pure. */
export function issueAction(state, openIssue, lastReasons, reasons) {
  if (state === "down") {
    if (!openIssue) return "open";
    return lastReasons === reasons.join("\n") ? "none" : "comment";
  }
  return openIssue ? "close" : "none";
}

/** The issue's body (and a comment's): what is wrong and what to do, in plain words. Pure. */
export function issueBody(base, reasons, now = new Date()) {
  return [
    `**${base} stopped answering** at ${now.toISOString().replace("T", " ").slice(0, 16)} UTC (checked twice, a minute apart).`,
    "",
    ...reasons.map((r) => `- ${r}`),
    "",
    "This issue closes itself when the site answers again. Checked every ten minutes by `.github/workflows/uptime.yml`.",
    "",
    "<!-- uptime-reasons",
    reasons.join("\n"),
    "-->",
  ].join("\n");
}

/** The reasons an earlier body or comment recorded (to tell a new reason from the same one). Pure. */
export function recordedReasons(text) {
  return /<!-- uptime-reasons\n([\s\S]*?)\n-->/.exec(text ?? "")?.[1] ?? "";
}

async function probe(base, path, fetcher) {
  try {
    const r = await fetcher(base + path, { redirect: "follow", signal: AbortSignal.timeout(20_000), headers: { "user-agent": "youbank-uptime/1" } });
    const body = (await r.text()).slice(0, 4000);
    return classifyProbe(path, { status: r.status, body, headers: { "x-vercel-error": r.headers.get("x-vercel-error") ?? "" } }, null);
  } catch (e) {
    return classifyProbe(path, null, e);
  }
}

/** One round of probes against `base`. */
export async function checkOnce(base = DEFAULT_BASE, fetcher = fetch) {
  return verdict(await Promise.all(PATHS.map((p) => probe(base, p, fetcher))));
}

/** The site's state: a down round is checked again after `waitMs` and counts only if it is still down. */
export async function check(base = DEFAULT_BASE, fetcher = fetch, waitMs = 60_000, sleep = (ms) => new Promise((r) => setTimeout(r, ms))) {
  const first = await checkOnce(base, fetcher);
  if (first.state !== "down") return first;
  await sleep(waitMs);
  const second = await checkOnce(base, fetcher);
  return second.state === "down" ? second : { state: second.state, reasons: second.reasons, recovered: true };
}

async function gh(path, init = {}) {
  const r = await fetch(`${process.env.GITHUB_API_URL || "https://api.github.com"}/repos/${process.env.GITHUB_REPOSITORY}${path}`, {
    ...init,
    headers: { authorization: `Bearer ${process.env.GITHUB_TOKEN}`, accept: "application/vnd.github+json", "content-type": "application/json", "x-github-api-version": "2022-11-28" },
  });
  if (!r.ok) throw new Error(`GitHub ${init.method ?? "GET"} ${path}: ${r.status} ${(await r.text()).slice(0, 200)}`);
  return r.status === 204 ? null : r.json();
}

async function syncIssue(base, v) {
  const open = (await gh(`/issues?state=open&labels=${LABEL}&per_page=10`)).filter((i) => !i.pull_request)[0] ?? null;
  let last = "";
  if (open) {
    const comments = await gh(`/issues/${open.number}/comments?per_page=100`);
    last = recordedReasons([open.body, ...comments.map((c) => c.body)].reverse().find((t) => recordedReasons(t)) ?? "");
  }
  const action = issueAction(v.state, open, last, v.reasons);
  if (action === "open") {
    await gh(`/labels`, { method: "POST", body: JSON.stringify({ name: LABEL, color: "d73a4a", description: "Opened and closed by the uptime check" }) }).catch(() => undefined);
    const i = await gh(`/issues`, { method: "POST", body: JSON.stringify({ title: TITLE, body: issueBody(base, v.reasons), labels: [LABEL] }) });
    console.log(`opened issue #${i.number}`);
  } else if (action === "comment") {
    await gh(`/issues/${open.number}/comments`, { method: "POST", body: JSON.stringify({ body: `Still down, for a different reason now:\n\n${issueBody(base, v.reasons)}` }) });
    console.log(`commented on issue #${open.number}`);
  } else if (action === "close") {
    await gh(`/issues/${open.number}/comments`, { method: "POST", body: JSON.stringify({ body: `${base} answers again (${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC)${v.state === "degraded" ? `, though degraded: ${v.reasons.join(" ")}` : "."}` }) });
    await gh(`/issues/${open.number}`, { method: "PATCH", body: JSON.stringify({ state: "closed", state_reason: "completed" }) });
    console.log(`closed issue #${open.number}`);
  }
}

const isMain = !!process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  (async () => {
    const base = (process.env.UPTIME_BASE || DEFAULT_BASE).replace(/\/$/, "");
    const v = await check(base, fetch, Number(process.env.UPTIME_RETRY_MS) || 60_000);
    console.log(`${base}: ${v.state}${v.reasons.length ? `\n  ${v.reasons.join("\n  ")}` : ""}`);
    // With --issue the issue is the alert, so the run itself stays green (a red run every ten minutes would
    // only add an email each time); a plain check exits 1 when the site is down.
    if (process.argv.includes("--issue")) { await syncIssue(base, v); process.exit(0); }
    process.exit(v.state === "down" ? 1 : 0);
  })().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
}
