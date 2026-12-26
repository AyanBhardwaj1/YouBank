/**
 * Request bodies with size limits and zod schemas (launch review C11, src/lib/api/body.ts), and the shared
 * session's size cap (src/lib/collab/db.ts applyPatch). The first part needs no database. With
 * DATABASE_URL set (a local or test database, never production) it also checks the cap against real
 * tables and removes what it made.
 *   DATABASE_URL=postgres://... pnpm exec tsx scripts/test-bodies.ts
 */
import { readFileSync } from "node:fs";
import { z } from "zod";
import { BodyError, jsonBytes, readBody, withinBytes } from "@/lib/api/body";

let pass = 0, fail = 0;
const ok = (label: string, cond: boolean, detail?: unknown) => { if (cond) { pass++; console.log(`  ok   ${label}`); } else { fail++; console.log(`  FAIL ${label}`, detail ?? ""); } };
const post = (body: string, headers: Record<string, string> = {}) => new Request("http://local/x", { method: "POST", headers: { "content-type": "application/json", ...headers }, body });
const refused = async (p: Promise<unknown>) => p.then(() => null, (e: unknown) => e as BodyError);

async function main() {
  console.log("readBody");
  const S = z.object({ name: z.string().max(10).optional(), blob: z.unknown().superRefine(withinBytes(100, "The blob")).optional() });
  ok("an empty body is {}", JSON.stringify(await readBody(post(""), S, { maxBytes: 1000 })) === "{}");
  ok("a body that fits comes back parsed", (await readBody(post('{"name":"abc"}'), S, { maxBytes: 1000 })).name === "abc");
  const bad = await refused(readBody(post("{not json"), S, { maxBytes: 1000 }));
  ok("JSON that does not parse: 400 in words", bad?.status === 400 && /incomplete/.test(bad.message), bad);
  const big = await refused(readBody(post(JSON.stringify({ name: "x".repeat(2000) })), S, { maxBytes: 1000 }));
  ok("past maxBytes: 413", big?.status === 413 && /at most 1 KB/.test(big.message), big);
  const declared = await refused(readBody(post("{}", { "content-length": "5000000" }), S, { maxBytes: 1000 }));
  ok("a declared Content-Length past the limit is refused before reading", declared?.status === 413, declared);
  const long = await refused(readBody(post('{"name":"abcdefghijklmnop"}'), S, { maxBytes: 1000, labels: { name: "Sheet name" } }));
  ok("a schema problem: 400 naming the field", long?.status === 400 && long.message === "Sheet name must be at most 10 characters.", long?.message);
  const blob = await refused(readBody(post(JSON.stringify({ blob: { a: "y".repeat(200) } })), S, { maxBytes: 1000 }));
  ok("a field over its byte limit: 413 naming it", blob?.status === 413 && /^The blob is too large/.test(blob.message), blob?.message);
  const wrongType = await refused(readBody(post('{"name":5}'), S, { maxBytes: 1000 }));
  ok("the wrong type: 400", wrongType?.status === 400 && /Name/.test(wrongType.message), wrongType?.message);
  ok("multi-byte text counts in bytes", jsonBytes("é") === 4 && jsonBytes(null) === 4 && jsonBytes(undefined) === 4);
  const emoji = await refused(readBody(post(JSON.stringify({ name: "😀".repeat(300) })), S, { maxBytes: 1000 }));
  ok("the byte limit counts UTF-8 bytes, not characters", emoji?.status === 413, emoji);

  console.log("routes");
  const src = (p: string) => readFileSync(p, "utf8");
  for (const [file, label] of [["src/app/api/collab/route.ts", "collab create"], ["src/app/api/collab/[id]/route.ts", "collab patch"], ["src/app/api/sheets/route.ts", "comps sheets"], ["src/app/api/profile/route.ts", "profile"]] as const) {
    const s = src(file);
    ok(`${label} reads its body through readBody, not req.json()`, /await readBody\(req, /.test(s) && !/req\.json\(/.test(s));
  }
  ok("collab state and patches are capped by size", /withinBytes\(COLLAB_STATE_MAX/.test(src("src/app/api/collab/route.ts")) && /withinBytes\(COLLAB_PATCH_MAX/.test(src("src/app/api/collab/[id]/route.ts")));
  ok("a sheet's members, exclusions and snapshot are capped", /\.max\(100\)/.test(src("src/app/api/sheets/route.ts")) && /\.max\(200\)/.test(src("src/app/api/sheets/route.ts")) && /withinBytes\(SHEET_SNAPSHOT_MAX/.test(src("src/app/api/sheets/route.ts")));
  ok("a role is checked against ROLES' own keys (not 'toString')", /Object\.hasOwn\(ROLES, v\)/.test(src("src/app/api/profile/route.ts")) && !/ in ROLES/.test(src("src/app/api/profile/route.ts")));
  ok("multiselect tool inputs are capped", /\.slice\(0, 200\)\)\.filter\(Boolean\)\.slice\(0, 50\)/.test(src("src/app/api/tools/run/route.ts")));

  const url = process.env.DATABASE_URL;
  if (!url) { console.log("\n(no DATABASE_URL: skipped the shared-session checks)"); return; }
  if (/neon\.tech|vercel|amazonaws/.test(url)) { console.log("\nDATABASE_URL looks like a hosted database: skipped the shared-session checks"); return; }
  const { requireDb, schema } = await import("@/db");
  const { eq } = await import("drizzle-orm");
  const collab = await import("@/lib/collab/db");
  const db = requireDb();
  const user = { id: `bodies-${Date.now().toString(36)}`, email: "bodies@example.com", name: "Bodies" };
  const s = await collab.createSession(user, { kind: "tool", refId: "test", title: "Size test", state: {} });
  try {
    console.log("shared session size");
    const chunk = "z".repeat(380_000);
    await collab.applyPatch(s.id, user, { a: chunk });
    await collab.applyPatch(s.id, user, { b: chunk });
    await collab.applyPatch(s.id, user, { c: chunk });
    ok("three 380 KB fields fit (about 1.1 MB)", true);
    let refusedAt = 0;
    for (let i = 0; i < 5 && !refusedAt; i++) {
      const e = await refused(collab.applyPatch(s.id, user, { [`more${i}`]: chunk }));
      if (e) refusedAt = i + 1;
      if (e) ok("past the cap: 413 with what to do", e.status === 413 && /full/.test(e.message), e);
    }
    ok("many large patches cannot grow a session without bound", refusedAt > 0 && refusedAt <= 2, refusedAt);
    const [row] = await db.select({ state: schema.collabSessions.state }).from(schema.collabSessions).where(eq(schema.collabSessions.id, s.id));
    ok("the refused patch changed nothing", !(`more${refusedAt - 1}` in (row?.state ?? {})), Object.keys(row?.state ?? {}));
    const shrink = await refused(collab.applyPatch(s.id, user, { a: "small" }));
    ok("replacing a large field with a small one still works when full", shrink === null, shrink);
    const events = await db.select().from(schema.collabEvents).where(eq(schema.collabEvents.sessionId, s.id));
    ok("no event was sent out for a refused patch", events.filter((e) => e.kind === "patch").length === 3 + (refusedAt - 1) + 1, events.length);
  } finally {
    await db.delete(schema.collabSessions).where(eq(schema.collabSessions.id, s.id));
  }
}

main()
  .catch((e) => { fail++; console.error(e); })
  .finally(() => { console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0); });
