/**
 * Checks for running in production: the mail server guard, the outbound HTTP helper (timeouts, the retry policy, Retry-After,
 * never repeating a POST), the database's transient-error rules, the environment and feature checks,
 * the health verdict, sign-in origins, security headers and the browser's request helper. No network,
 * no database.
 *   pnpm exec tsx scripts/test-prod.ts
 */
import { isPlainRead, isTransientDbError, mayRetry, neverSent } from "@/db/transient";
import { checkAuthUrl, checkDatabaseUrl, checkEnv, checkJobs, featureStatus, FEATURES, moneySwitches } from "@/lib/env";
import { healthVerdict } from "@/lib/health";
import { aiVerdict, readProbe } from "@/lib/health-ai";
import { baseFor, cacheTtl, DIRECT, failover, gatewayBase, gatewayFailed, gatewayHeaders, gatewayStatus } from "@/lib/ai/gateway";
import { cfOn, workerConfig } from "@/lib/cloudflare/worker";
import { cacheableImage, edgeImageSrc } from "@/lib/edge/imgsrc";
import { archiveKey } from "@/lib/edgar/client";
import { expectedRelations, MIGRATIONS, summarize } from "@/lib/setup";
import { authBaseUrl, authTrustedOrigins } from "@/lib/auth/origins";
import { ACCOUNT_RULE, AUTH_RATE_RULES, secondsLeft } from "@/lib/auth/rate-limit";
import { BOT_REFUSED, botCheck, honeypotTripped, turnstileOn, verifyTurnstile } from "@/lib/auth/bot";
import { blockerMessage } from "@/lib/account/delete";
import { WITHHELD, exportFileName, isSecretKey, redactValue } from "@/lib/account/export";
import { passwordChangeFailure, passwordChangeProblem } from "@/lib/account/password";
import nextConfig, { contentSecurityPolicy, permissionsPolicy } from "../next.config";
import { clientFetch, retryAfterMs, retryPlan, signInHref, watchesSession } from "@/lib/client/net";
import { safeNext } from "@/lib/safe-next";
import proxy, { config as proxyConfig } from "../src/proxy";
import { NextRequest } from "next/server";
import { errorMessage, fetchJson } from "@/lib/client/errors";
import { StreamDropped, readSse } from "@/lib/client/sse";
import { backoffDelay, fetchRetry, fetchWithTimeout, isIdempotentMethod, isNetworkError, isRetryableStatus, parseRetryAfter, retryServerErrors, safePublicFetch, withTimeout } from "@/lib/net";
import { requestVia, resolvePublicHost } from "@/lib/calendar/net";
import { imapClient, mailEndpoint, MAIL_PORTS } from "@/lib/crm/imap";
import { lookup as dnsLookup } from "node:dns";
import { readdirSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";

let pass = 0, fail = 0;
const check = (label: string, cond: boolean, detail?: unknown) => {
  if (cond) { pass++; console.log(`  ok   ${label}`); }
  else { fail++; console.log(`  FAIL ${label}${detail !== undefined ? `  -> ${JSON.stringify(detail)}` : ""}`); }
};

/** A scripted upstream: each call takes the next step (a status, optionally with headers, or a thrown error). */
type Step = number | { status: number; headers?: Record<string, string> } | Error | "hang";
function upstream(steps: Step[]) {
  const calls: { url: string; init: RequestInit }[] = [];
  const f = async (url: string, init: RequestInit): Promise<Response> => {
    calls.push({ url, init });
    const step = steps[Math.min(calls.length - 1, steps.length - 1)];
    if (step === "hang") {
      return new Promise((_, reject) => {
        const s = init.signal;
        if (s?.aborted) return reject(s.reason);
        s?.addEventListener("abort", () => reject(s.reason), { once: true });
      });
    }
    if (step instanceof Error) throw step;
    const { status, headers } = typeof step === "number" ? { status: step, headers: {} } : step;
    return new Response(status === 204 ? null : JSON.stringify({ status }), { status, headers });
  };
  return { f, calls };
}
const netError = () => Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }) });
const noSleep = { sleep: async () => undefined, random: () => 0.5 };

async function testNet() {
  console.log("network helper: policy");
  check("GET, HEAD and OPTIONS are idempotent", ["GET", "head", "OPTIONS", undefined].every((m) => isIdempotentMethod(m)));
  check("POST, PUT, PATCH and DELETE are not repeated by default", ["POST", "PUT", "PATCH", "DELETE"].every((m) => !isIdempotentMethod(m)));
  check("429 and 5xx are retryable", [408, 425, 429, 500, 502, 503, 504].every(isRetryableStatus));
  check("4xx refusals and 501 are not", [400, 401, 403, 404, 409, 422, 501].every((s) => !isRetryableStatus(s)));
  check("quota upstreams retry server errors only", retryServerErrors(503) && !retryServerErrors(429) && !retryServerErrors(501));
  check("undici's fetch failed is a network error", isNetworkError(netError()));
  check("a timeout is not a network error", !isNetworkError(Object.assign(new Error("t"), { name: "TimeoutError" })));
  check("Retry-After in seconds", parseRetryAfter("3") === 3000);
  check("Retry-After as an HTTP date", parseRetryAfter(new Date(10_000 + 5_000).toUTCString(), 10_000) === 5000, parseRetryAfter(new Date(15_000).toUTCString(), 10_000));
  check("Retry-After in the past is zero", parseRetryAfter(new Date(0).toUTCString(), 10_000) === 0);
  check("a missing or garbled Retry-After is null", parseRetryAfter(null) === null && parseRetryAfter("soon") === null);
  check("back-off doubles and is capped", backoffDelay(1, 300, 4000, () => 1) === 300 && backoffDelay(3, 300, 4000, () => 1) === 1200 && backoffDelay(10, 300, 4000, () => 1) === 4000);
  check("back-off has full jitter", backoffDelay(3, 300, 4000, () => 0) === 0 && backoffDelay(3, 300, 4000, () => 0.5) === 600);

  console.log("network helper: timeouts");
  {
    const u = upstream(["hang"]);
    const t0 = Date.now();
    const e = await fetchWithTimeout("https://x.test/a", { fetch: u.f, timeoutMs: 50 }).then(() => null, (x: unknown) => x as Error);
    check("a hung upstream times out", e?.name === "TimeoutError", e?.name);
    check("…promptly", Date.now() - t0 < 1_000, Date.now() - t0);
  }
  {
    const ctrl = new AbortController();
    const s = withTimeout(ctrl.signal, 60_000);
    ctrl.abort();
    check("the caller's own cancel still works under a timeout", s.aborted);
  }
  {
    const u = upstream(["hang", 200]);
    const e = await fetchRetry("https://x.test/a", { fetch: u.f, timeoutMs: 30, ...noSleep }).then(() => null, (x: unknown) => x as Error);
    check("a timed-out GET is not retried by default", e?.name === "TimeoutError" && u.calls.length === 1, u.calls.length);
  }
  {
    const u = upstream(["hang", 200]);
    const r = await fetchRetry("https://x.test/a", { fetch: u.f, timeoutMs: 30, retryOnTimeout: true, ...noSleep });
    check("…unless asked", r.status === 200 && u.calls.length === 2, u.calls.length);
  }

  console.log("network helper: retries");
  {
    const u = upstream([503, 200]);
    const r = await fetchRetry("https://x.test/a", { fetch: u.f, ...noSleep });
    check("a GET that got 503 is retried once and succeeds", r.status === 200 && u.calls.length === 2);
  }
  {
    const u = upstream([503, 503, 503]);
    const r = await fetchRetry("https://x.test/a", { fetch: u.f, ...noSleep });
    check("retries are bounded (one by default) and the last answer is returned as is", r.status === 503 && u.calls.length === 2, u.calls.length);
  }
  {
    const u = upstream([502, 502, 502, 200]);
    const r = await fetchRetry("https://x.test/a", { fetch: u.f, retries: 3, ...noSleep });
    check("more retries when asked", r.status === 200 && u.calls.length === 4);
  }
  {
    const u = upstream([netError(), 200]);
    const r = await fetchRetry("https://x.test/a", { fetch: u.f, ...noSleep });
    check("a network failure on a GET is retried", r.status === 200 && u.calls.length === 2);
  }
  {
    const u = upstream([404, 200]);
    const r = await fetchRetry("https://x.test/a", { fetch: u.f, ...noSleep });
    check("a 404 is not retried", r.status === 404 && u.calls.length === 1);
  }
  {
    const u = upstream([new Error("bad certificate"), 200]);
    const e = await fetchRetry("https://x.test/a", { fetch: u.f, ...noSleep }).then(() => null, (x: unknown) => x as Error);
    check("an error that is not a network failure is thrown at once", e?.message === "bad certificate" && u.calls.length === 1);
  }
  {
    const u = upstream([503, 200]);
    const r = await fetchRetry("https://x.test/order", { fetch: u.f, method: "POST", body: "{}", ...noSleep });
    check("a POST is never repeated (an order goes out once)", r.status === 503 && u.calls.length === 1);
  }
  {
    const u = upstream([netError(), 200]);
    const e = await fetchRetry("https://x.test/order", { fetch: u.f, method: "POST", body: "{}", ...noSleep }).then(() => null, (x: unknown) => x as Error);
    check("…not even after a network failure", !!e && u.calls.length === 1);
  }
  {
    const u = upstream([503, 200]);
    await fetchRetry("https://x.test/o/1", { fetch: u.f, method: "DELETE", ...noSleep });
    check("a DELETE (an order cancel) is not repeated", u.calls.length === 1);
  }
  {
    const u = upstream([503, 200]);
    const r = await fetchRetry("https://x.test/search", { fetch: u.f, method: "POST", body: "{}", idempotent: true, ...noSleep });
    check("a read-only POST marked idempotent is retried", r.status === 200 && u.calls.length === 2);
  }
  {
    const u = upstream([503, 200]);
    const body = new ReadableStream({ start(c) { c.close(); } });
    await fetchRetry("https://x.test/up", { fetch: u.f, method: "PUT", body, idempotent: true, ...noSleep });
    check("a streamed body is never sent twice", u.calls.length === 1);
  }
  {
    const u = upstream([429, 200]);
    const r = await fetchRetry("https://x.test/q", { fetch: u.f, retryOn: retryServerErrors, ...noSleep });
    check("a quota upstream's 429 is returned, not retried", r.status === 429 && u.calls.length === 1);
  }
  {
    const waits: number[] = [];
    const u = upstream([{ status: 429, headers: { "retry-after": "2" } }, 200]);
    const r = await fetchRetry("https://x.test/a", { fetch: u.f, sleep: async (ms) => { waits.push(ms); }, random: () => 0.5 });
    check("Retry-After is honoured", r.status === 200 && waits[0] === 2000, waits);
  }
  {
    const u = upstream([{ status: 503, headers: { "retry-after": "120" } }, 200]);
    const r = await fetchRetry("https://x.test/a", { fetch: u.f, ...noSleep });
    check("a Retry-After longer than we may wait is returned to the caller", r.status === 503 && u.calls.length === 1);
  }
  {
    const waits: number[] = [];
    const u = upstream([500, 200]);
    await fetchRetry("https://x.test/a", { fetch: u.f, sleep: async (ms) => { waits.push(ms); }, random: () => 0.5, baseDelayMs: 400 });
    check("without Retry-After, a jittered back-off", waits[0] === 200, waits);
  }
  {
    const u = upstream([503, 200]);
    const r = await fetchRetry("https://x.test/a", { fetch: u.f, timeoutMs: 10_000, deadlineMs: 5_000, ...noSleep });
    check("no retry that could not finish within the deadline", r.status === 503 && u.calls.length === 1);
  }
  {
    const ctrl = new AbortController();
    const u = upstream([netError(), 200]);
    ctrl.abort();
    const e = await fetchRetry("https://x.test/a", { fetch: async (url, init) => { if (init.signal?.aborted) throw init.signal.reason; return u.f(url, init); }, signal: ctrl.signal, ...noSleep }).then(() => null, (x: unknown) => x as Error);
    check("a request the caller cancelled is not retried", !!e && u.calls.length === 0);
  }
  {
    const seen: string[] = [];
    const u = upstream([503, 200]);
    await fetchRetry("https://x.test/a", { fetch: u.f, headers: { "X-Key": "k" }, ...noSleep, onRetry: ({ status }) => seen.push(String(status)) });
    check("each attempt carries the same request", u.calls.every((c) => new Headers(c.init.headers).get("x-key") === "k") && seen[0] === "503");
  }
}

function testDb() {
  console.log("database: transient failures");
  const pg = (code: string) => Object.assign(new Error(code), { code });
  check("a connect timeout never reached the server", neverSent(pg("CONNECT_TIMEOUT")));
  check("a waking compute (57P03) never ran the query", neverSent(pg("57P03")));
  check("a dropped connection is transient but may have run", isTransientDbError(pg("CONNECTION_CLOSED")) && !neverSent(pg("CONNECTION_CLOSED")));
  check("Neon scaling to zero (57P01) is transient", isTransientDbError(pg("57P01")));
  check("a constraint or syntax error is not", !isTransientDbError(pg("23505")) && !isTransientDbError(pg("42601")));
  check("a statement timeout is not retried", !isTransientDbError(pg("57014")));
  check("a code on the cause counts (Drizzle wraps the driver's error)", isTransientDbError(Object.assign(new Error("Failed query"), { cause: pg("ECONNRESET") })));
  check("a plain select is a read", isPlainRead('select "id", "updated_at" from "profiles" where "user_id" = $1'));
  check("a select with a comment first is a read", isPlainRead("-- hi\n select 1"));
  check("select … for update is not", !isPlainRead('select * from "kv_cache" for update'));
  check("a sequence or advisory lock is not", !isPlainRead("select nextval('x')") && !isPlainRead("select pg_advisory_lock(1)") && !isPlainRead("select pg_try_advisory_lock(1)"));
  check("insert … returning is not", !isPlainRead('insert into "kv_cache" ("key") values ($1) returning "value"'));
  check("a CTE is not assumed safe", !isPlainRead("with x as (delete from t returning *) select * from x"));
  check("a write is retried only when it never left", mayRetry("insert into t values (1)", pg("ECONNREFUSED")) && !mayRetry("insert into t values (1)", pg("ECONNRESET")));
  check("a read is retried after a dropped connection", mayRetry("select 1", pg("ECONNRESET")));

  console.log("database: migrations");
  check("migrations 0015 to 0027 are all checked", ["0015", "0016", "0017", "0018", "0019", "0020", "0021", "0022", "0023", "0024", "0025", "0026", "0027"].every((n) => MIGRATIONS.some(([m]) => m.startsWith(n))));
  const files = readdirSync("drizzle").filter((n) => /^\d{4}_.*\.sql$/.test(n)).map((n) => n.replace(/\.sql$/, "")).sort();
  check("every migration file is listed", files.length === MIGRATIONS.length && files.every((f, i) => MIGRATIONS[i][0] === f), { files: files.length, listed: MIGRATIONS.length });
  check("no relation is checked twice", new Set(expectedRelations()).size === expectedRelations().length);
  const s1 = summarize(["algo_orders", "quant_events_issuer_idx"], ["crm_messages.topics"]);
  check("missing objects are grouped by migration", s1.migrations.map((m) => m.name).join() === "0010_contact_knowledge,0025_algo,0026_quant", s1);
  check("a complete schema has nothing missing", !summarize([]).core.length && !summarize([]).migrations.length);
  check("a missing core table is core", summarize(["profiles"]).core[0] === "profiles");
}

async function testEnvAndHealth() {
  console.log("environment");
  const full = { DATABASE_URL: "postgres://u:p@ep-x-pooler.us-east-2.aws.neon.tech/db", BETTER_AUTH_SECRET: "x".repeat(40), OPENAI_API_KEY: "k" };
  check("the minimum runs", checkEnv(full, false).missing.length === 0);
  check("Neon's direct address is flagged for the app", checkDatabaseUrl({ DATABASE_URL: "postgres://u:p@ep-x.us-east-2.aws.neon.tech/db" }).length === 1);
  check("the pooled address is fine", checkDatabaseUrl(full).length === 0);
  check("a garbled DATABASE_URL is named, without its value", /not a postgres/.test(checkDatabaseUrl({ DATABASE_URL: "npg_secret" })[0] ?? "") && !(checkDatabaseUrl({ DATABASE_URL: "npg_secret" })[0] ?? "").includes("npg_secret"));
  check("BETTER_AUTH_URL on another domain than the site is flagged in production", checkAuthUrl({ VERCEL_ENV: "production", BETTER_AUTH_URL: "https://youbank-nu.vercel.app", NEXT_PUBLIC_SITE_URL: "https://youbank.com" }, true).length === 1);
  check("BETTER_AUTH_URL equal to the site is fine", checkAuthUrl({ VERCEL_ENV: "production", BETTER_AUTH_URL: "https://youbank.com/", NEXT_PUBLIC_SITE_URL: "https://youbank.com" }, true).length === 0);
  check("BETTER_AUTH_URL on a preview is not compared", checkAuthUrl({ VERCEL_ENV: "preview", BETTER_AUTH_URL: "https://youbank-nu.vercel.app", NEXT_PUBLIC_SITE_URL: "https://youbank.com" }, true).length === 0);
  check("plain http for sign-in is flagged in production", checkAuthUrl({ BETTER_AUTH_URL: "http://youbank.com" }, true).length === 1);
  check("INNGEST_DEV on a deployment is flagged", checkJobs({ VERCEL: "1", INNGEST_DEV: "1" }, true).length === 1 && checkJobs({ INNGEST_DEV: "1" }, false).length === 0);
  const fs = featureStatus({ OPENAI_API_KEY: "k", R2_ACCOUNT_ID: "a" });
  check("a feature with one of its options set is on", fs.find((f) => f.id === "ai")?.on === true);
  check("a half-set feature is off and names what is missing", fs.find((f) => f.id === "storage")?.on === false && (fs.find((f) => f.id === "storage")?.missing ?? []).includes("R2_BUCKET"));
  check("every feature says what people see while it is off", FEATURES.every((f) => f.off.length > 10));
  check("real-money switches default off", Object.values(moneySwitches({})).every((v) => v === false));
  check("only exactly 1 turns one on", moneySwitches({ COPYTRADE_TRADING_ENABLED: "true", ALGO_LIVE_ENABLED: "1" }).copyTrading === false && moneySwitches({ ALGO_LIVE_ENABLED: "1" }).algoLive === true);

  console.log("health verdict");
  const okDb = { ok: true, ms: 12, schema: { core: [], migrations: [] } };
  const env0 = { missing: [], invalid: [], fatal: [] };
  check("all good is ok (200)", healthVerdict({ db: okDb, env: env0, jobs: { on: true }, operator: false }).httpStatus === 200 && healthVerdict({ db: okDb, env: env0, jobs: { on: true }, operator: false }).status === "ok");
  check("no database is down (503)", healthVerdict({ db: { ok: false, ms: 0, reason: "not configured" }, env: env0, jobs: { on: true }, operator: false }).httpStatus === 503);
  check("a missing required setting is down", healthVerdict({ db: okDb, env: { missing: ["BETTER_AUTH_SECRET"], invalid: [], fatal: ["BETTER_AUTH_SECRET"] }, jobs: { on: true }, operator: false }).status === "down");
  check("missing core tables are down", healthVerdict({ db: { ...okDb, schema: { core: ["profiles"], migrations: [] } }, env: env0, jobs: { on: true }, operator: false }).status === "down");
  const mig = healthVerdict({ db: { ...okDb, schema: { core: [], migrations: [{ name: "0025_algo", missing: ["algo_orders"] }] } }, env: env0, jobs: { on: true }, operator: true });
  check("a missing migration is degraded (200)", mig.status === "degraded" && mig.httpStatus === 200);
  check("operators see which migration and how to fix it", JSON.stringify(mig.checks).includes("0025_algo") && JSON.stringify(mig.checks).includes("db-setup.mts finish"));
  const pub = healthVerdict({ db: { ...okDb, schema: { core: [], migrations: [{ name: "0025_algo", missing: ["algo_orders"] }] } }, env: { missing: ["CRON_SECRET"], invalid: [], fatal: [] }, jobs: { on: false }, operator: false });
  check("visitors see counts, not names", !JSON.stringify(pub).includes("algo") && !JSON.stringify(pub).includes("CRON_SECRET") && JSON.stringify(pub).includes("problems"));
  check("a missing optional setting is degraded, not down", pub.status === "degraded");

  console.log("AI health and key checks");
  const today = new Date().toISOString().slice(0, 10);
  const spend = { todayUsd: 12, days: [{ day: "2026-11-10", usd: 20 }, { day: "2026-11-11", usd: 40 }, { day: today, usd: 12 }], topFeatures: [{ feature: "chat", usd: 9.123, calls: 40 }] };
  const good = aiVerdict({ providers: ["openai"], disabled: false, spend, capUsd: 200 });
  check("a key, spend under the cap: ok", good.ok && good.status === "ok" && good.notes.length === 0);
  check("burn is the average of full days, and projects a month", good.spend?.burnPerDayUsd === 30 && good.spend?.projectedMonthUsd === 900);
  check("today's share of the cap is reported", good.spend?.capUsedPct === 6);
  check("money is rounded to cents", good.spend?.topFeatures[0].usd === 9.12);
  check("no key: off, with the fix", (() => { const v = aiVerdict({ providers: [], disabled: false, spend, capUsd: 200 }); return v.status === "off" && !v.ok && v.notes.some((n) => n.includes("No OpenAI or Anthropic key")); })());
  check("paused: off", aiVerdict({ providers: ["openai"], disabled: true, spend, capUsd: 200 }).status === "off");
  check("near the cap: warn, still ok", (() => { const v = aiVerdict({ providers: ["openai"], disabled: false, spend: { ...spend, todayUsd: 170 }, capUsd: 200 }); return v.status === "warn" && v.ok && v.notes.some((n) => n.includes("85%")); })());
  check("at the cap: not ok", !aiVerdict({ providers: ["openai"], disabled: false, spend: { ...spend, todayUsd: 200 }, capUsd: 200 }).ok);
  check("a rejected key: warn with what to do", (() => { const v = aiVerdict({ providers: ["openai"], disabled: false, spend, capUsd: 200, keys: [{ service: "OpenAI", ok: false, status: "rejected" }] }); return !v.ok && v.status === "warn" && v.notes.some((n) => n.includes("OpenAI rejected its key")); })());
  check("unreadable spend tables do not fail AI", aiVerdict({ providers: ["anthropic"], disabled: false, spend: null, capUsd: 200 }).ok);
  check("probe statuses: 2xx accepted, 401/403 rejected, the rest unreachable", [readProbe(200), readProbe(401), readProbe(403), readProbe(429), readProbe(500), readProbe(null)].join() === "accepted,rejected,rejected,unreachable,unreachable,unreachable");
  console.log("Cloudflare AI Gateway");
  const gw = { CF_AI_GATEWAY_URL: "https://gateway.ai.cloudflare.com/v1/acct123/youbank" };
  check("off without settings: the providers directly", gatewayBase({}) === null && baseFor("openai", {}) === DIRECT.openai && baseFor("anthropic", {}) === DIRECT.anthropic && Object.keys(gatewayHeaders({ feature: "chat" }, {})).length === 0);
  check("on: each provider's gateway endpoint", baseFor("openai", gw) === "https://gateway.ai.cloudflare.com/v1/acct123/youbank/openai" && baseFor("anthropic", gw) === "https://gateway.ai.cloudflare.com/v1/acct123/youbank/anthropic");
  check("built from an account and gateway id too", gatewayBase({ CF_ACCOUNT_ID: "acct123", CF_AI_GATEWAY_ID: "youbank" }) === "https://gateway.ai.cloudflare.com/v1/acct123/youbank");
  check("a URL that is not Cloudflare's gateway is ignored, and reported as misconfigured", gatewayBase({ CF_AI_GATEWAY_URL: "https://evil.example/v1/a/b" }) === null && gatewayStatus({ CF_AI_GATEWAY_URL: "https://evil.example/v1/a/b" }).misconfigured);
  check("every request names its feature (cleaned) for per-feature cost", JSON.parse(gatewayHeaders({ feature: "edge thesis/plan" }, gw)["cf-aig-metadata"]).feature === "edge_thesis_plan");
  check("caching only when the call asks and a TTL is set, capped at 30 days", !gatewayHeaders({ feature: "x", cache: true }, gw)["cf-aig-cache-ttl"] && gatewayHeaders({ feature: "x", cache: true }, { ...gw, CF_AI_GATEWAY_CACHE_TTL: "3600" })["cf-aig-cache-ttl"] === "3600" && !gatewayHeaders({ feature: "x" }, { ...gw, CF_AI_GATEWAY_CACHE_TTL: "3600" })["cf-aig-cache-ttl"] && cacheTtl(true, { CF_AI_GATEWAY_CACHE_TTL: "99999999" }) === 2_592_000);
  check("an authenticated gateway gets its token", gatewayHeaders({ feature: "x" }, { ...gw, CF_AI_GATEWAY_TOKEN: "tok" })["cf-aig-authorization"] === "Bearer tok");
  check("gateway failures are 502, 504 and 520-527; provider answers are not", [502, 504, 520, 527].every(gatewayFailed) && ![200, 400, 401, 429, 500, 503].some(gatewayFailed));
  {
    const seen: { url: string; headers: Headers }[] = [];
    const fake = (status: number | "throw") => (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input); seen.push({ url, headers: new Headers(init?.headers) });
      if (url.startsWith("https://gateway") && status === "throw") throw new TypeError("fetch failed");
      return new Response("{}", { status: url.startsWith("https://gateway") && typeof status === "number" ? status : 200 });
    }) as typeof fetch;
    const body = JSON.stringify({ model: "m" });
    const hdrs = { "cf-aig-metadata": "{}", authorization: "Bearer k" };
    let res = await failover("openai", gw, fake("throw"))("https://gateway.ai.cloudflare.com/v1/acct123/youbank/openai/responses", { method: "POST", body, headers: hdrs });
    check("gateway unreachable: the same request goes straight to OpenAI", res.status === 200 && seen[1]?.url === "https://api.openai.com/v1/responses");
    check("…without the gateway's headers, with the provider key", !seen[1]?.headers.has("cf-aig-metadata") && seen[1]?.headers.get("authorization") === "Bearer k");
    seen.length = 0;
    res = await failover("anthropic", gw, fake(502))("https://gateway.ai.cloudflare.com/v1/acct123/youbank/anthropic/v1/messages", { method: "POST", body });
    check("gateway 502: retried at Anthropic directly", res.status === 200 && seen[1]?.url === "https://api.anthropic.com/v1/messages");
    seen.length = 0;
    res = await failover("openai", gw, fake(429))("https://gateway.ai.cloudflare.com/v1/acct123/youbank/openai/responses", { method: "POST", body });
    check("a provider's own answer (429) is passed back, not retried", res.status === 429 && seen.length === 1);
    seen.length = 0;
    const stream = new ReadableStream({ start(c) { c.close(); } });
    let threw = false;
    try { await failover("openai", gw, fake("throw"))("https://gateway.ai.cloudflare.com/v1/acct123/youbank/openai/files", { method: "POST", body: stream, duplex: "half" } as RequestInit); } catch { threw = true; }
    check("a streamed upload is never sent twice", threw && seen.length === 1);
  }

  console.log("Cloudflare Worker, R2 pictures and filings");
  const secret = "x".repeat(40);
  check("the Worker is off without an https address and a long secret", !workerConfig({}) && !workerConfig({ CF_WORKER_URL: "https://w.example", CF_WORKER_SECRET: "short" }) && !workerConfig({ CF_WORKER_URL: "http://w.example", CF_WORKER_SECRET: secret, NODE_ENV: "production" }) && !!workerConfig({ CF_WORKER_URL: "https://w.example/", CF_WORKER_SECRET: secret }));
  check("local wrangler dev is allowed outside production only", !!workerConfig({ CF_WORKER_URL: "http://localhost:8787", CF_WORKER_SECRET: secret, NODE_ENV: "development" }) && !workerConfig({ CF_WORKER_URL: "http://localhost:8787", CF_WORKER_SECRET: secret, NODE_ENV: "production" }));
  check("each part can be switched off on its own", cfOn("ledger", { CF_WORKER_URL: "https://w.example", CF_WORKER_SECRET: secret }) && !cfOn("ledger", { CF_WORKER_URL: "https://w.example", CF_WORKER_SECRET: secret, CF_DISABLE: "thesis, ledger" }) && cfOn("thesis", { CF_WORKER_URL: "https://w.example", CF_WORKER_SECRET: secret, CF_DISABLE: "ledger" }) && !cfOn("mcp", { CF_WORKER_URL: "https://w.example", CF_WORKER_SECRET: secret, CF_DISABLE: "all" }));
  check("only Planetary Computer data pictures go through the image cache", cacheableImage("https://planetarycomputer.microsoft.com/api/data/v1/item/crop.png?collection=sentinel-2-l2a") && !cacheableImage("https://evil.example/api/data/x.png") && !cacheableImage("http://planetarycomputer.microsoft.com/api/data/x") && !cacheableImage("https://planetarycomputer.microsoft.com/api/stac/v1/search"));
  check("other pictures keep their address", edgeImageSrc("https://example.com/a.png") === "https://example.com/a.png" && edgeImageSrc(null) === "" && edgeImageSrc("https://planetarycomputer.microsoft.com/api/data/v1/x.png").startsWith("/api/edge/img?u=https%3A%2F%2F"));
  check("filed documents map to R2 keys; anything else is not archived", archiveKey("https://www.sec.gov/Archives/edgar/data/0000320193/000032019325000079/aapl-20250628.htm") === "filings/320193/000032019325000079/aapl-20250628.htm" && archiveKey("https://www.sec.gov/cgi-bin/browse-edgar?x") === null && archiveKey("https://www.sec.gov/Archives/edgar/data/320193/000032019325000079/../../x") === null);
  check("a key check never carries the key", !JSON.stringify(aiVerdict({ providers: ["openai"], disabled: false, spend, capUsd: 200, keys: [{ service: "OpenAI", ok: true, status: "accepted" }] })).includes("sk-"));
}

async function testAuthAndHeaders() {
  console.log("sign-in origins");
  const prod = { VERCEL_ENV: "production", NEXT_PUBLIC_SITE_URL: "https://youbank.com", VERCEL_PROJECT_PRODUCTION_URL: "youbank.com", VERCEL_URL: "youbank-abc123.vercel.app" };
  check("production signs in on the site's address", authBaseUrl(prod) === "https://youbank.com");
  check("BETTER_AUTH_URL wins in production", authBaseUrl({ ...prod, BETTER_AUTH_URL: "https://auth.youbank.com" }) === "https://auth.youbank.com");
  check("the vercel.app address keeps working after the custom domain", authTrustedOrigins(prod).includes("https://youbank-nu.vercel.app") && authTrustedOrigins(prod).includes("https://youbank.com") && authTrustedOrigins(prod).includes("https://youbank.dev"));
  const pv = { VERCEL_ENV: "preview", NEXT_PUBLIC_SITE_URL: "https://youbank.com", VERCEL_PROJECT_PRODUCTION_URL: "youbank.com", VERCEL_URL: "youbank-git-x-me.vercel.app", VERCEL_BRANCH_URL: "youbank-git-feature-me.vercel.app" };
  check("a preview signs in on its own address", authBaseUrl(pv) === "https://youbank-git-feature-me.vercel.app", authBaseUrl(pv));
  check("a production BETTER_AUTH_URL copied to previews is ignored there", authBaseUrl({ ...pv, BETTER_AUTH_URL: "https://youbank.com" }) === "https://youbank-git-feature-me.vercel.app");
  check("a preview's own fixed BETTER_AUTH_URL is kept", authBaseUrl({ ...pv, BETTER_AUTH_URL: "https://staging.youbank.com" }) === "https://staging.youbank.com");
  check("both preview addresses may post to sign-in", authTrustedOrigins(pv).includes("https://youbank-git-x-me.vercel.app") && authTrustedOrigins(pv).includes("https://youbank-git-feature-me.vercel.app"));
  check("a wildcard origin is never trusted", !authTrustedOrigins({ ...prod, AUTH_TRUSTED_ORIGINS: "https://*.vercel.app,*.vercel.app, https://ok.example.com" }).some((o) => o.includes("*")) && authTrustedOrigins({ ...prod, AUTH_TRUSTED_ORIGINS: "https://*.vercel.app, https://ok.example.com" }).includes("https://ok.example.com"));
  check("extra origins can be added", authTrustedOrigins({ ...prod, AUTH_TRUSTED_ORIGINS: "app.youbank.com, https://www.youbank.com" }).includes("https://www.youbank.com"));
  check("no stray origins are trusted in production", !authTrustedOrigins({ ...prod, NODE_ENV: "production" }).some((o) => o.includes("localhost")));
  console.log("bots and account deletion");
  {
    const env = { TURNSTILE_SECRET_KEY: "secret" };
    const seen: string[] = [];
    const cf = (ok: boolean, status = 200) => (async (_u: RequestInfo | URL, init?: RequestInit) => { seen.push(String(init?.body)); return new Response(JSON.stringify({ success: ok }), { status }); }) as typeof fetch;
    const h = (o: Record<string, string>) => new Headers(o);
    check("Turnstile is off until its secret is set", !turnstileOn({}) && turnstileOn(env));
    check("off: sign-up goes through with no token", (await botCheck("/sign-up/email", h({}), {}, cf(false))) === null);
    check("the honeypot is checked even without Turnstile", (await botCheck("/sign-up/email", h({ "x-yb-hp": "http://spam.example" }), {}, cf(true))) === BOT_REFUSED && honeypotTripped("x") && !honeypotTripped("  ") && !honeypotTripped(null));
    check("on: no token, no account", (await botCheck("/sign-up/email", h({}), env, cf(true))) === BOT_REFUSED);
    check("on: a token Cloudflare accepts goes through, with the caller's address", (await botCheck("/sign-up/email", h({ "x-turnstile-token": "tok", "x-real-ip": "203.0.113.9" }), env, cf(true))) === null && seen.at(-1)!.includes("remoteip=203.0.113.9") && seen.at(-1)!.includes("response=tok"));
    check("on: a token Cloudflare refuses is refused", (await botCheck("/sign-up/email", h({ "x-turnstile-token": "tok" }), env, cf(false))) === BOT_REFUSED);
    check("on: Cloudflare down or erroring counts as no (fails closed)", !(await verifyTurnstile("tok", null, env, (async () => { throw new TypeError("fetch failed"); }) as typeof fetch)) && !(await verifyTurnstile("tok", null, env, cf(true, 500))));
    check("the reset-link request is guarded too; sign-in and other paths are not", (await botCheck("/request-password-reset", h({}), env, cf(true))) === BOT_REFUSED && (await botCheck("/sign-in/email", h({}), env, cf(false))) === null);
    check("the page may load Turnstile (script and frame), nothing wider", contentSecurityPolicy({}).includes("script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' https://challenges.cloudflare.com") && contentSecurityPolicy({}).includes("frame-src 'self' https://challenges.cloudflare.com"));
    check("deletion waits on a team with others in it and a renewing plan, in plain words", blockerMessage([{ kind: "team", team: "Arb desk" }, { kind: "plan", plan: "pro" }]) === "Before your account can be deleted, make someone else an owner of the team “Arb desk” (Team page), and cancel your Pro plan in Settings → Plan, so you are not charged again." && blockerMessage([]) === "");
  }
  check("a room of 100 on one wifi can all sign in and sign up within the per-address limits", (AUTH_RATE_RULES["/sign-in/email"] as { max: number }).max >= 100 && (AUTH_RATE_RULES["/sign-up/email"] as { max: number }).max >= 100);
  check("password guessing is stopped per account: at most 10 tries in 15 minutes", ACCOUNT_RULE.max <= 10 && ACCOUNT_RULE.window >= 900);
  check("changing a password while signed in is limited: at most 10 tries in 15 minutes", (AUTH_RATE_RULES["/change-password"] as { max: number; window: number }).max <= 10 && (AUTH_RATE_RULES["/change-password"] as { window: number }).window >= 900);
  {
    const ok = "an-old-password-1", nw = "a-new-password-22";
    check("password change: the current password is needed", passwordChangeProblem("", nw, nw) === "Enter your current password.");
    check("password change: at least 10 characters, at most 128", /at least 10/.test(passwordChangeProblem(ok, "short-9ch", "short-9ch") ?? "") && /at most 128/.test(passwordChangeProblem(ok, "x".repeat(129), "x".repeat(129)) ?? "") && passwordChangeProblem(ok, "x".repeat(10), "x".repeat(10)) === null);
    check("password change: the two new ones must match, and differ from the current one", passwordChangeProblem(ok, nw, nw + "x") === "The two new passwords do not match." && /same as the current/.test(passwordChangeProblem(ok, ok, ok) ?? ""));
    check("password change: a sound change has no problem", passwordChangeProblem(ok, nw, nw) === null);
    check("password change: refusals are plain words, never the raw code", passwordChangeFailure({ code: "INVALID_PASSWORD" }) === "Your current password is not right." && /Google/.test(passwordChangeFailure({ code: "CREDENTIAL_ACCOUNT_NOT_FOUND" })) && /Too many/.test(passwordChangeFailure({ status: 429 })) && !/[A-Z]{3,}_/.test(passwordChangeFailure({ code: "SOMETHING_ELSE", message: "SOMETHING_ELSE" })));
  }
  {
    const secrets = ["password", "access_token", "refreshToken", "id_token", "secret", "secret_enc", "keys_enc", "key_hash", "token_hash", "poll_hash", "token", "backupCodes", "api_key", "apiKey", "private_key", "keys", "iv", "salt", "otp_secret"];
    const kept = ["input_tokens", "cachedTokens", "token_expires_at", "accessTokenExpiresAt", "tx_hash", "sha256", "dedupe_key", "name", "email", "ticker", "monkey", "notes", "key_meta", "token_count", "secret_kind", "signature", "provider"];
    check("export: every secret column or key is withheld", secrets.every(isSecretKey), secrets.filter((k) => !isSecretKey(k)));
    check("export: counts, expiry times, public hashes and ordinary fields are kept", kept.every((k) => !isSecretKey(k)), kept.filter(isSecretKey));
    const row = { id: 7, user_id: "u1", access_token: "ya29.secret", refresh_token: "", input_tokens: 1200, created_at: new Date("2026-01-02T03:04:05Z"), settings: { push: { kind: "google", secret: "s3cr3t", id: "ch1" }, list: [{ token: "t", label: "x" }] }, blob: Buffer.from("abc"), two_factor: true };
    const r = redactValue(row) as Record<string, unknown>;
    check("export: a secret value is replaced, an empty one stays empty", r.access_token === WITHHELD && r.refresh_token === "");
    check("export: secrets nested in JSON values, in objects and arrays, are withheld", JSON.stringify(r.settings) === JSON.stringify({ push: { kind: "google", secret: WITHHELD, id: "ch1" }, list: [{ token: WITHHELD, label: "x" }] }), r.settings);
    check("export: numbers, booleans and dates are kept (dates as ISO), binary becomes a note", r.input_tokens === 1200 && r.two_factor === true && r.created_at === "2026-01-02T03:04:05.000Z" && r.blob === "[binary, 3 bytes]");
    check("export: nothing secret survives anywhere in the file", !JSON.stringify(r).includes("ya29") && !JSON.stringify(r).includes("s3cr3t"));
    check("export: the file is named for the day", exportFileName(new Date("2026-12-13T23:00:00Z")) === "youbank-data-2026-12-13.json");
  }
  check("sign-in limits: session reads are not counted, password sign-in has a long window", AUTH_RATE_RULES["/get-session"] === false && (AUTH_RATE_RULES["/sign-in/email"] as { window: number }).window >= 60);
  check("a refused sign-in says when to try again", secondsLeft(60, 30_500) === 30 && secondsLeft(60, 59_999) === 1);

  console.log("security headers");
  const csp = contentSecurityPolicy({ https: true });
  const has = (d: string) => csp.split("; ").some((x) => x === d || x.startsWith(`${d} `));
  check("framing is refused", csp.includes("frame-ancestors 'none'"));
  check("plugins and <base> hijacks are refused", has("object-src 'none'") && has("base-uri 'self'"));
  // One outside script source, on purpose: Cloudflare Turnstile on sign-up (src/lib/auth/bot.ts).
  check("scripts load only from YouBank and Cloudflare Turnstile", /script-src 'self'/.test(csp) && (csp.match(/script-src[^;]*/)?.[0].match(/https:\/\/[^\s;]+/g) ?? []).every((u) => u === "https://challenges.cloudflare.com"));
  check("no eval in production", !csp.includes("'unsafe-eval'") && contentSecurityPolicy({ dev: true }).includes("'unsafe-eval'"));
  check("map and PDF workers may start from blobs", has("worker-src 'self' blob:"));
  check("WebAssembly may compile", csp.includes("'wasm-unsafe-eval'"));
  check("map tiles, logos and stored files load over https", has("img-src 'self' data: blob: https:") && /connect-src 'self' https:/.test(csp));
  check("http subresources are upgraded on deployments only", csp.includes("upgrade-insecure-requests") && !contentSecurityPolicy({}).includes("upgrade-insecure-requests"));
  check("the desktop app's IPC is allowed", /connect-src [^;]*\bipc: http:\/\/ipc\.localhost/.test(csp));
  check("previews allow Vercel's toolbar", contentSecurityPolicy({ preview: true }).includes("https://vercel.live") && !csp.includes("vercel.live"));
  check("the microphone only where asked", permissionsPolicy(true).includes("microphone=(self)") && permissionsPolicy(false).includes("microphone=()"));
  const rules = await nextConfig.headers!();
  const forPath = (p: string, key: string) => {
    let v: string | undefined;
    for (const r of rules) if (new RegExp(`^${r.source.replace("/:path*", "(/.*)?").replace(/^\/\(\(\?!/, "/((?!")}$`).test(p)) for (const h of r.headers) if (h.key === key) v = h.value;
    return v;
  };
  check("every page gets HSTS", !!forPath("/pricing", "Strict-Transport-Security"));
  // Client navigation keeps the first page's policy: a tab that began on /onboarding or /pricing must still
  // reach the Voice Analyst's microphone in the workspace.
  check("the microphone is YouBank's own on every page", ["/onboarding", "/pricing", "/app/terminal", "/app/edge"].every((p) => forPath(p, "Permissions-Policy")?.includes("microphone=(self)") === true));
  check("camera, geolocation and payment are off everywhere", ["/pricing", "/app/edge"].every((p) => /camera=\(\).*geolocation=\(\).*payment=\(\)/.test(forPath(p, "Permissions-Policy") ?? "")));
  check("pages get the CSP", !!forPath("/app/news", "Content-Security-Policy"));
  check("the Office add-in pages are not framed-blocked", forPath("/office/taskpane", "X-Frame-Options") === undefined && forPath("/office/taskpane", "Content-Security-Policy") === undefined);
}

async function testClient() {
  console.log("browser requests");
  check("a GET is retried once after a network failure", retryPlan("GET", { network: true }, 0) !== null && retryPlan("GET", { network: true }, 1) === null);
  check("a POST is never retried", retryPlan("POST", { network: true }, 0) === null && retryPlan("POST", { status: 503 }, 0) === null);
  check("a 503 GET is retried once", retryPlan("GET", { status: 503 }, 0) !== null);
  check("a 429 with a short Retry-After is waited out", retryPlan("GET", { status: 429, retryAfter: 2000 }, 0) === 2000);
  check("a 429 with a long one is handed to the caller", retryPlan("GET", { status: 429, retryAfter: 60_000 }, 0) === null && retryPlan("GET", { status: 429 }, 0) === null);
  check("a 401, 402 or 404 is not retried", [401, 402, 404].every((s) => retryPlan("GET", { status: s }, 0) === null));
  check("Better Auth's X-Retry-After is read", retryAfterMs(new Headers({ "x-retry-after": "7" })) === 7000);
  check("sign-in brings the person back to the page", signInHref("/app/news?x=1") === "/sign-in?next=%2Fapp%2Fnews%3Fx%3D1");
  check("sign-in never sends anyone off the app", signInHref("https://evil.example/") === "/sign-in?next=%2Fapp");
  check("sign-in's own 401 (a wrong password) is not a lost session", !watchesSession("/api/auth/sign-in/email") && watchesSession("/api/news/feed"));

  console.log("where sign-in lands (next)");
  check("a page inside the app, with its query, is kept", safeNext("/app/news?tab=x&y=1") === "/app/news?tab=x&y=1" && safeNext("/app") === "/app");
  const offsite = ["https://evil.example/app", "//evil.example", "/\\evil.example", "/app/\\evil.example", "javascript:alert(1)", "JaVaScRiPt:alert(1)", "%2F%2Fevil.example", "/%2F%2Fevil.example", "\t//evil.example", "/apple", "/api/auth/sign-out", "/sign-in?next=/app", "", 42, null, ["/app/news"]];
  check("anything off the app or outside /app is the app's home", offsite.every((v) => safeNext(v) === "/app"), offsite.filter((v) => safeNext(v) !== "/app"));
  const climbs = ["/app/../api/auth/sign-out", "/app/%2e%2e/sign-in", "/app/%2E%2E/api/crm/deals", "/app/.%2e/api", "/app%2f..%2f..%2fapi", "/app/%0d%0aSet-Cookie:x=1"];
  check("dot segments, plain or encoded, cannot climb out to /api, auth or sign-in (no loop)", climbs.every((v) => safeNext(v) === "/app"), climbs.map((v) => [v, safeNext(v)]));
  check("an OAuth consent link survives sign-in, its query intact", safeNext("/app/connect/authorize?client_id=ybc_x&redirect_uri=https%3A%2F%2Fclaude.ai%2Fcb&state=a+b:c~d,e") === "/app/connect/authorize?client_id=ybc_x&redirect_uri=https%3A%2F%2Fclaude.ai%2Fcb&state=a+b:c~d,e");
  check("a path inside the app is returned resolved", safeNext("/app/a/../news") === "/app/news" && safeNext("/app//evil.example").startsWith("/app/"));

  console.log("the proxy");
  const at = (path: string, cookie?: string) => proxy(new NextRequest(`http://localhost:3000${path}`, cookie ? { headers: { cookie } } : undefined));
  const loc = (path: string) => at(path).headers.get("location");
  check("a signed-out deep link goes to sign-in carrying the page", loc("/app/news?tab=deals") === "http://localhost:3000/sign-in?next=%2Fapp%2Fnews%3Ftab%3Ddeals", loc("/app/news?tab=deals"));
  check("onboarding passes on the next it was given", loc("/onboarding?next=%2Fapp%2Fteam%2Fjoin%3Ftoken%3Dabc") === "http://localhost:3000/sign-in?next=%2Fapp%2Fteam%2Fjoin%3Ftoken%3Dabc", loc("/onboarding?next=%2Fapp%2Fteam%2Fjoin%3Ftoken%3Dabc"));
  check("the app's home goes to sign-in with next=/app (which sign-in reads as home)", safeNext(new URL(loc("/app") ?? "", "http://x").searchParams.get("next")) === "/app");
  check("a session cookie passes through", at("/app/news", "better-auth.session_token=abc.def").headers.get("x-middleware-next") === "1" && !at("/app/news", "better-auth.session_token=abc.def").headers.get("location"));
  check("the matcher covers the app and onboarding only (no API, health, static or Office pages)", JSON.stringify(proxyConfig.matcher) === JSON.stringify(["/app/:path*", "/onboarding/:path*"]));

  const scripted = (steps: (number | Error)[]) => {
    let n = 0;
    const f = async () => {
      const s = steps[Math.min(n++, steps.length - 1)];
      if (s instanceof Error) throw s;
      return new Response(JSON.stringify({ ok: s < 400, error: s >= 400 ? "Nope." : undefined }), { status: s, headers: { "content-type": "application/json" } });
    };
    return { f, calls: () => n };
  };
  {
    const u = scripted([new TypeError("Failed to fetch"), 200]);
    const r = await clientFetch("/api/x", {}, u.f);
    check("clientFetch: a dropped GET gets through on the second try", r.status === 200 && u.calls() === 2);
  }
  {
    const u = scripted([new TypeError("Failed to fetch"), 200]);
    const e = await clientFetch("/api/order", { method: "POST", body: "{}" }, u.f).then(() => null, (x: unknown) => x);
    check("clientFetch: a dropped POST is not resent", !!e && u.calls() === 1);
  }
  {
    let n = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const f = async () => { n++; await gate; return new Response("{\"ok\":true}", { status: 200 }); };
    const a = clientFetch("/api/send", { method: "POST", body: "{\"id\":1}" }, f);
    const b = clientFetch("/api/send", { method: "POST", body: "{\"id\":1}" }, f);
    release();
    const [ra, rb] = await Promise.all([a, b]);
    check("clientFetch: a double click sends once and both get the answer", n === 1 && (await ra.json()).ok && (await rb.json()).ok);
  }
  {
    const u = scripted([200]);
    await clientFetch("/api/send", { method: "POST", body: "{\"id\":2}" }, u.f);
    await clientFetch("/api/send", { method: "POST", body: "{\"id\":2}" }, u.f);
    check("clientFetch: the same write sent again later goes out again", u.calls() === 2);
  }
  {
    const f = (_u: string, i?: RequestInit) => new Promise<Response>((_, reject) => i?.signal?.addEventListener("abort", () => reject(i.signal!.reason), { once: true }));
    const e = await clientFetch("/api/slow", { timeoutMs: 30 }, f).then(() => null, (x: unknown) => x);
    check("clientFetch: a request that never answers times out", (e as { name?: string })?.name === "TimeoutError" && /too long|longer|slow/i.test(errorMessage(e)), errorMessage(e));
  }
  {
    // Headers arrive, then the caller cancels (a newer search replaced this one): the body must not
    // arrive afterwards as if it were current.
    const f = async (_u: string, i?: RequestInit) => {
      const body = new ReadableStream<Uint8Array>({ start(c) { i?.signal?.addEventListener("abort", () => c.error(i.signal!.reason), { once: true }); } });
      return new Response(body, { status: 200 });
    };
    const ctrl = new AbortController();
    const r = await clientFetch("/api/search?q=a", { signal: ctrl.signal }, f);
    ctrl.abort(Object.assign(new Error("replaced"), { name: "AbortError" }));
    const e = await Promise.race([r.text().then(() => null, (x: unknown) => x), new Promise((res) => setTimeout(() => res("still waiting"), 1_000))]);
    check("clientFetch: cancelling after the headers stops the body", (e as { name?: string } | null)?.name === "AbortError", e);
  }
  {
    const realFetch = globalThis.fetch;
    let n = 0;
    globalThis.fetch = (async () => { n++; return new Response(JSON.stringify({ error: "This needs Pro." }), { status: 402 }); }) as typeof fetch;
    const e = await fetchJson("/api/premium").then(() => null, (x: unknown) => x);
    globalThis.fetch = realFetch;
    check("fetchJson: a 402 keeps its friendly message and is not retried", errorMessage(e) === "This needs Pro." && n === 1);
  }
  {
    const enc = new TextEncoder();
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({ pull(c) { if (pulled++ === 0) c.enqueue(enc.encode("data: {\"type\":\"text\",\"text\":\"hi\"}\n\n")); else c.error(new TypeError("network error")); } });
    const seen: string[] = [];
    const e = await readSse(new Response(body), (ev) => seen.push(ev.type)).then(() => null, (x: unknown) => x);
    check("a stream that drops mid-answer keeps what arrived and says it dropped", seen[0] === "text" && e instanceof StreamDropped && /dropped/.test(errorMessage(e)), errorMessage(e));
  }
}

/** safePublicFetch: links people paste never reach our own network. */
async function testSafeFetch() {
  const hops = (steps: (number | { status: number; location: string })[]) => {
    const urls: string[] = [];
    const hop = async (url: string) => {
      const st = steps[Math.min(urls.length, steps.length - 1)];
      urls.push(url);
      return typeof st === "number" ? new Response("ok", { status: st }) : new Response(null, { status: st.status, headers: { location: st.location } });
    };
    return { hop, urls };
  };
  const refused = async (url: string) => {
    const h = hops([200]);
    const e = await safePublicFetch(url, { hop: h.hop }).then(() => null, (x: unknown) => x);
    return (e as { code?: string; status?: number } | null)?.code === "UNSAFE_URL" && (e as { status?: number }).status === 400 && h.urls.length === 0;
  };
  const bad = ["ftp://example.com/a.mp3", "file:///etc/passwd", "http://localhost/x", "http://127.0.0.1:8080/", "http://169.254.169.254/latest/meta-data/", "http://[fd00::1]/", "http://[::1]/", "http://[::ffff:169.254.169.254]/", "http://[::ffff:a9fe:a9fe]/", "http://10.1.2.3/", "http://192.168.0.1/", "http://172.16.0.1/", "http://100.64.0.1/", "http://0.0.0.0/", "http://[fe80::1]/", "http://metadata.google.internal/", "http://printer.local/", "http://2130706433/"];
  const results = await Promise.all(bad.map(refused));
  check("safePublicFetch: private, loopback, link-local, metadata and non-web links are refused before any request", results.every(Boolean), bad.filter((_, i) => !results[i]));
  {
    const h = hops([200]);
    const r = await safePublicFetch("https://93.184.215.14/a.mp3", { hop: h.hop });
    check("safePublicFetch: a public address is fetched", r.status === 200 && h.urls.length === 1);
  }
  {
    const h = hops([{ status: 302, location: "http://169.254.169.254/latest/meta-data/" }]);
    const e = await safePublicFetch("https://93.184.215.14/a.mp3", { hop: h.hop }).then(() => null, (x: unknown) => x);
    check("safePublicFetch: a redirect to a private address is refused", (e as { code?: string } | null)?.code === "UNSAFE_URL" && h.urls.length === 1);
  }
  {
    const h = hops([{ status: 301, location: "/b" }, { status: 302, location: "https://8.8.8.8/c" }, { status: 307, location: "/d" }, 200]);
    const r = await safePublicFetch("https://93.184.215.14/a", { hop: h.hop });
    check("safePublicFetch: up to three redirects are followed, relative ones resolved", r.status === 200 && h.urls.join(" ") === "https://93.184.215.14/a https://93.184.215.14/b https://8.8.8.8/c https://8.8.8.8/d", h.urls);
  }
  {
    const h = hops([{ status: 302, location: "/again" }]);
    const e = await safePublicFetch("https://93.184.215.14/a", { hop: h.hop }).then(() => null, (x: unknown) => x);
    check("safePublicFetch: a fourth redirect is refused", (e as { code?: string } | null)?.code === "UNSAFE_URL" && /too many/.test((e as Error).message) && h.urls.length === 4);
  }
  {
    const hop = (_u: string, i: RequestInit) => new Promise<Response>((_, reject) => i.signal?.addEventListener("abort", () => reject(i.signal!.reason), { once: true }));
    const t0 = Date.now();
    const e = await safePublicFetch("https://93.184.215.14/slow", { hop, timeoutMs: 40 }).then(() => null, (x: unknown) => x);
    check("safePublicFetch: the time is capped", (e as { name?: string } | null)?.name === "TimeoutError" && Date.now() - t0 < 2_000);
  }
  {
    // The size cap of the pinned request safePublicFetch uses, against a local server (its lookup allows loopback here).
    const server = http.createServer((_req, res) => { res.writeHead(200, { "content-type": "audio/mpeg" }); res.end(Buffer.alloc(64 * 1024)); });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as AddressInfo).port;
    const res = await requestVia(dnsLookup, 1024, `http://127.0.0.1:${port}/big.mp3`);
    const e = await res.arrayBuffer().then(() => null, (x: unknown) => x);
    const ok = await requestVia(dnsLookup, 1024 * 1024, `http://127.0.0.1:${port}/big.mp3`).then((r) => r.arrayBuffer());
    server.close();
    check("safePublicFetch: the body is cut off past its size cap", e instanceof Error && /more than/.test(e.message) && ok.byteLength === 64 * 1024);
  }
}

/** Mail servers people type in: public addresses on mail ports only, connected to by the checked address. */
async function testMailHosts() {
  const code = async (p: Promise<unknown>) => p.then(() => null, (x: unknown) => (x as { code?: string; status?: number }));
  const privateHosts = ["127.0.0.1", "10.0.0.5", "192.168.1.10", "172.16.0.1", "100.64.0.1", "169.254.169.254", "0.0.0.0", "::1", "[::1]", "fd00::1", "::ffff:127.0.0.1", "localhost", "mail.internal", "printer.local"];
  const results = await Promise.all(privateHosts.map(async (h) => (await code(mailEndpoint("IMAP", h, 993)))?.code === "UNSAFE_URL"));
  check("mail: private, loopback, link-local, metadata and local names are refused", results.every(Boolean), privateHosts.filter((_, i) => !results[i]));
  const e = await code(mailEndpoint("SMTP", "10.0.0.5", 465));
  check("mail: a refusal is a plain 400", e?.status === 400);
  const ports = await Promise.all([22, 80, 443, 3306, 5432, 6379, 0].map(async (p) => (await code(mailEndpoint("IMAP", "93.184.215.14", p)))?.code === "UNSAFE_URL"));
  check("mail: ports other than mail ports are refused", ports.every(Boolean));
  const smtpOnImap = await code(mailEndpoint("IMAP", "93.184.215.14", 587));
  check("mail: IMAP and SMTP each keep to their own ports", smtpOnImap?.code === "UNSAFE_URL" && MAIL_PORTS.SMTP.includes(587));
  const lit = await mailEndpoint("IMAP", "93.184.215.14", 993);
  check("mail: a public IP is connected to as given, with no SNI name", lit.address === "93.184.215.14" && lit.servername === undefined);
  const named = await mailEndpoint("SMTP", "Smtp.Example.com.", 587, async (h) => (h === "smtp.example.com" ? "93.184.215.14" : "127.0.0.1"));
  check("mail: a name is connected to by its checked address and kept for TLS", named.address === "93.184.215.14" && named.servername === "smtp.example.com", named);
  const v6 = await mailEndpoint("IMAP", "[2606:2800:220:1:248:1893:25c8:1946]", 993);
  check("mail: a bracketed public IPv6 address is connected to without an SNI name", v6.address === "2606:2800:220:1:248:1893:25c8:1946" && v6.servername === undefined, v6);
  const rebound = await code(mailEndpoint("IMAP", "evil.example", 993, async () => { throw new Error("That address points at a private network."); }));
  check("mail: a name that resolves to a private address is refused", rebound?.code === "UNSAFE_URL");
  const viaLookup = await code(resolvePublicHost("127.0.0.1").then(() => "ok"));
  check("resolvePublicHost refuses a private literal", viaLookup !== null);
  const blocked = await code(imapClient({ imapHost: "169.254.169.254", imapPort: 993, imapSecure: true, smtpHost: "", smtpPort: 465, smtpSecure: true, username: "a@b.co" }, "x"));
  check("mail: the IMAP client is never built for a private host", blocked?.code === "UNSAFE_URL");
  const client = await imapClient({ imapHost: "93.184.215.14", imapPort: 993, imapSecure: true, smtpHost: "", smtpPort: 465, smtpSecure: true, username: "a@b.co" }, "x");
  check("mail: the IMAP client connects to the checked address", (client as unknown as { host?: string }).host === "93.184.215.14");
}

async function main() {
  // AbortSignal.timeout's timer does not keep Node alive; a server always has something else that does.
  const alive = setInterval(() => undefined, 1_000);
  await testNet();
  clearInterval(alive);
  testDb();
  await testEnvAndHealth();
  await testAuthAndHeaders();
  const alive2 = setInterval(() => undefined, 1_000);
  await testClient();
  await testSafeFetch();
  await testMailHosts();
  clearInterval(alive2);
  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail) process.exit(1);
}

main().catch((e) => { console.error(e); process.exit(1); });
