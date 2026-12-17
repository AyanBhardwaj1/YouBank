/**
 * The uptime check (scripts/uptime.mjs, run by .github/workflows/uptime.yml): what each answer means, when the
 * site counts as down, and when the issue is opened, commented on and closed. No network.
 *   pnpm exec tsx scripts/test-uptime.ts
 */
// A plain .mjs script (it runs in Actions with no install step), so its functions are typed here.
import * as U from "./uptime.mjs";
import { createServer, type Server } from "node:http";
import { spawn } from "node:child_process";
import { join } from "node:path";

type Probe = { state: "up" | "degraded" | "down"; reason: string };
type Verdict = { state: Probe["state"]; reasons: string[]; recovered?: boolean };
const { classifyProbe, verdict, issueAction, issueBody, recordedReasons, failedChecks, check, checkOnce } = U as unknown as {
  classifyProbe: (path: string, res: { status: number; body: string; headers?: Record<string, string> } | null, error?: unknown) => Probe;
  verdict: (r: Probe[]) => Verdict;
  issueAction: (state: string, open: unknown, last: string, reasons: string[]) => string;
  issueBody: (base: string, reasons: string[], now?: Date) => string;
  recordedReasons: (t: string) => string;
  failedChecks: (h: unknown) => string;
  check: (base: string, f: typeof fetch, waitMs: number, sleep: (ms: number) => Promise<void>) => Promise<Verdict>;
  checkOnce: (base: string, f: typeof fetch) => Promise<Verdict>;
};

let pass = 0, fail = 0;
const ok = (label: string, cond: boolean, detail?: unknown) => { if (cond) { pass++; console.log(`  ok   ${label}`); } else { fail++; console.log(`  FAIL ${label}`, detail ?? ""); } };

const health = (status: string, checks: Record<string, { ok: boolean }> = {}) => JSON.stringify({ status, checks });
const vercel402 = "Payment required\n\nDEPLOYMENT_DISABLED\n\ncle1::t2tjx-1797538455249-a25e82173005\n";

(async () => {
  console.log("what an answer means");
  const disabled = classifyProbe("/", { status: 402, body: vercel402 });
  ok("Vercel's 402 DEPLOYMENT_DISABLED is down, and says to check billing", disabled.state === "down" && /Billing/.test(disabled.reason) && /DEPLOYMENT_DISABLED/.test(disabled.reason), disabled);
  ok("the same from Vercel's header alone", classifyProbe("/", { status: 402, body: "", headers: { "x-vercel-error": "DEPLOYMENT_DISABLED" } }).state === "down");
  ok("no live deployment is down, and says to redeploy", /redeploy/.test(classifyProbe("/", { status: 404, body: "The deployment could not be found.\nDEPLOYMENT_NOT_FOUND" }).reason));
  ok("health ok is up", classifyProbe("/api/health", { status: 200, body: health("ok") }).state === "up");
  const deg = classifyProbe("/api/health", { status: 200, body: health("degraded", { env: { ok: false }, database: { ok: true } }) });
  ok("health degraded is degraded (not down), naming the failing check", deg.state === "degraded" && deg.reason.includes("env") && !deg.reason.includes("database"), deg);
  const down = classifyProbe("/api/health", { status: 503, body: health("down", { database: { ok: false } }) });
  ok("health down is down, naming the failing check", down.state === "down" && down.reason.includes("database"), down);
  ok("a 500 is down", classifyProbe("/", { status: 500, body: "Internal Server Error" }).state === "down");
  ok("a 200 page is up; capital words in the page are not taken for a Vercel error", classifyProbe("/", { status: 200, body: "<h1>YOUBANK TERMINAL</h1>" }).state === "up");
  const timeout = classifyProbe("/", null, Object.assign(new Error("t"), { name: "TimeoutError" }));
  ok("no answer in time is down", timeout.state === "down" && /20 seconds/.test(timeout.reason));
  ok("a domain that does not resolve says DNS", /DNS/.test(classifyProbe("/", null, Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } })).reason));
  ok("a bad certificate says so", /certificate/.test(classifyProbe("/", null, Object.assign(new TypeError("fetch failed"), { cause: { code: "CERT_HAS_EXPIRED" } })).reason));
  ok("failed checks are listed by name", failedChecks({ checks: { a: { ok: false }, b: { ok: true }, c: { ok: false } } }) === "a, c" && failedChecks({}) === "");

  console.log("the site's state");
  const v = verdict([disabled, classifyProbe("/api/health", { status: 402, body: vercel402 }), classifyProbe("/sign-in", { status: 402, body: vercel402 })]);
  ok("the worst probe decides, and one trouble on three pages is said once", v.state === "down" && v.reasons.length === 1 && /^\/, \/api\/health and \/sign-in answer 402/.test(v.reasons[0]), v);
  ok("all up is up with no reasons", JSON.stringify(verdict([{ state: "up", reason: "x" }])) === JSON.stringify({ state: "up", reasons: [] }));
  ok("degraded and up is degraded", verdict([deg, { state: "up", reason: "/ answers 200." }]).state === "degraded");

  console.log("checked twice before it counts");
  const answers = (seq: number[]): typeof fetch => {
    let round = 0, n = 0;
    return (async () => { const status = seq[Math.min(round, seq.length - 1)]; if (++n % 3 === 0) round++; return new Response(status === 200 ? health("ok") : vercel402, { status }); }) as unknown as typeof fetch;
  };
  let slept = 0;
  const sleep = async (ms: number) => { slept += ms; };
  ok("one round of probes", (await checkOnce("https://x.test", answers([200]))).state === "up");
  const blip = await check("https://x.test", answers([402, 200]), 60_000, sleep);
  ok("a down round followed by an up one is not down (no issue for a blip)", blip.state === "up" && slept === 60_000, blip);
  slept = 0;
  const steady = await check("https://x.test", answers([402, 402]), 60_000, sleep);
  ok("down twice, a minute apart, is down", steady.state === "down" && slept === 60_000);
  slept = 0;
  await check("https://x.test", answers([200]), 60_000, sleep);
  ok("an up site is checked once, with no wait", slept === 0);

  console.log("the issue");
  const r1 = ["/ answers 402 DEPLOYMENT_DISABLED: …"], r2 = ["/ answers 500."];
  ok("down with no issue open: open one", issueAction("down", null, "", r1) === "open");
  ok("still down for the same reason: nothing (no comment every ten minutes)", issueAction("down", { number: 1 }, r1.join("\n"), r1) === "none");
  ok("still down for a new reason: comment", issueAction("down", { number: 1 }, r1.join("\n"), r2) === "comment");
  ok("up again with the issue open: close it", issueAction("up", { number: 1 }, "", []) === "close" && issueAction("degraded", { number: 1 }, "", []) === "close");
  ok("up with nothing open: nothing", issueAction("up", null, "", []) === "none" && issueAction("degraded", null, "", []) === "none");
  const body = issueBody("https://youbank.dev", r1, new Date("2026-12-17T20:15:00Z"));
  ok("the issue says when and why, in plain words", body.includes("2026-12-17 20:15 UTC") && body.includes("- / answers 402") && body.includes("closes itself"));
  ok("and records its reasons, read back to tell a new reason from the same one", recordedReasons(body) === r1.join("\n") && recordedReasons("no record here") === "");


  console.log("end to end: the script against a stand-in site and GitHub");
  let siteStatus = 402;
  const issues: { number: number; state: string; title: string; body: string; labels: string[]; comments: string[] }[] = [];
  const listen = (handler: Parameters<typeof createServer>[1]) => new Promise<[Server, string]>((res) => { const s = createServer(handler).listen(0, "127.0.0.1", () => res([s, `http://127.0.0.1:${(s.address() as { port: number }).port}`])); });
  const [site, siteUrl] = await listen((req, res) => { res.statusCode = siteStatus; res.setHeader("content-type", siteStatus === 200 ? "application/json" : "text/plain"); res.end(siteStatus === 200 ? health("ok") : vercel402); });
  const [api, apiUrl] = await listen(async (req, res) => {
    let raw = ""; for await (const c of req) raw += c;
    const body = raw ? JSON.parse(raw) : {};
    const url = new URL(req.url ?? "/", "http://x");
    const send = (code: number, data: unknown) => { res.statusCode = code; res.setHeader("content-type", "application/json"); res.end(JSON.stringify(data)); };
    if (req.headers.authorization !== "Bearer test-token") return send(401, { message: "Bad credentials" });
    const m = /^\/repos\/o\/r\/issues(?:\/(\d+))?(\/comments)?$/.exec(url.pathname);
    if (url.pathname === "/repos/o/r/labels") return send(201, {});
    if (!m) return send(404, {});
    const issue = m[1] ? issues.find((i) => i.number === Number(m[1])) : undefined;
    if (m[2] && req.method === "GET") return send(200, issue!.comments.map((b) => ({ body: b })));
    if (m[2]) { issue!.comments.push(body.body); return send(201, {}); }
    if (m[1] && req.method === "PATCH") { Object.assign(issue!, body); return send(200, issue); }
    if (req.method === "POST") { const i = { number: issues.length + 1, state: "open", comments: [], ...body }; issues.push(i); return send(201, i); }
    return send(200, issues.filter((i) => i.state === url.searchParams.get("state") && i.labels.includes(url.searchParams.get("labels") ?? "")));
  });
  // Async: the stand-in servers run in this process, so a blocking spawn would never let them answer.
  const exec = (args: string[], extra: Record<string, string>) => new Promise<{ status: number | null; stdout: string; stderr: string }>((res) => {
    const p = spawn(process.execPath, [join(process.cwd(), "scripts/uptime.mjs"), ...args], { env: { ...process.env, UPTIME_BASE: siteUrl, UPTIME_RETRY_MS: "10", NODE_USE_ENV_PROXY: "", HTTPS_PROXY: "", HTTP_PROXY: "", https_proxy: "", http_proxy: "", ...extra } });
    let stdout = "", stderr = "";
    p.stdout.on("data", (d) => (stdout += d)); p.stderr.on("data", (d) => (stderr += d));
    p.on("close", (status) => res({ status, stdout, stderr }));
  });
  const run = () => exec(["--issue"], { GITHUB_API_URL: apiUrl, GITHUB_REPOSITORY: "o/r", GITHUB_TOKEN: "test-token" });
  const first = await run();
  ok("the site down: one issue is opened, labelled uptime, saying what to do", first.status === 0 && issues.length === 1 && issues[0].title === "youbank.dev is down" && issues[0].labels.includes("uptime") && /Billing/.test(issues[0].body), first.stdout + first.stderr);
  const second = await run();
  ok("ten minutes later, same reason: no second issue and no comment", second.status === 0 && issues.length === 1 && issues[0].comments.length === 0, second.stdout + second.stderr);
  siteStatus = 500;
  await run();
  ok("a new reason: one comment on the same issue", issues.length === 1 && issues[0].comments.length === 1 && /different reason/.test(issues[0].comments[0]) && /500/.test(issues[0].comments[0]));
  await run();
  ok("and not again while that reason holds", issues[0].comments.length === 1);
  siteStatus = 200;
  const back = await run();
  ok("the site back: a note, and the issue closes itself", back.status === 0 && issues[0].state === "closed" && /answers again/.test(issues[0].comments.at(-1) ?? ""), back.stdout + back.stderr);
  await run();
  ok("up with nothing open: nothing happens", issues.length === 1 && issues[0].comments.length === 2);
  const plain = await exec([], {});
  ok("a plain check prints the verdict and exits 0 when up", plain.status === 0 && plain.stdout.includes(": up"), plain.stdout + plain.stderr);
  site.close(); api.close();
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
