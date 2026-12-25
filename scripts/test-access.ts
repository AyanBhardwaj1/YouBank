/**
 * Access fixes from the launch review's P2 list (docs/launch-readiness.md):
 *   A7  a removed team member's unused invitations stop working;
 *   A8  an invitation is redeemed once, by its own address (two accepts at once: one wins);
 *   A9  a push address moves to another account only with the same browser's keys;
 *   A12 /api/ai/status needs sign-in, and prefs and profile responses carry no secrets from profiles.extra.
 * The first part needs no database. With DATABASE_URL set (a local or test database, never production)
 * it also runs the team and push checks against real tables, and removes what it made.
 *   DATABASE_URL=postgres://... pnpm exec tsx scripts/test-access.ts
 */
import { readFileSync } from "node:fs";
import { publicExtra, publicProfile } from "@/lib/prefs/public";

let pass = 0, fail = 0;
const ok = (label: string, cond: boolean, detail?: unknown) => { if (cond) { pass++; console.log(`  ok   ${label}`); } else { fail++; console.log(`  FAIL ${label}`, detail ?? ""); } };
const src = (p: string) => readFileSync(p, "utf8");

async function main() {
  console.log("profiles.extra as it leaves the server");
  const stored = {
    theme: "classic", look: { scale: 1 }, activeTeamId: 4,
    news: { desk: "tmt", channels: ["email", "slack"], slack: "v1:iv:ciphertext-of-the-webhook" },
    apiKeys: [{ id: "abcdef123456", name: "Claude", hint: "yb_…", hash: "a".repeat(64), createdAt: "2026-12-01" }],
  };
  const pub = publicExtra(stored);
  const text = JSON.stringify(pub);
  ok("the encrypted Slack webhook is not sent", !text.includes("ciphertext-of-the-webhook") && !("slack" in (pub.news as object)), pub.news);
  ok("whether Slack is connected still is", (pub.news as { slackConnected?: boolean }).slackConnected === true);
  ok("the other news settings stay", (pub.news as { desk?: string }).desk === "tmt" && JSON.stringify((pub.news as { channels?: string[] }).channels) === '["email","slack"]');
  ok("the MCP key hashes are not sent", !("apiKeys" in pub) && !text.includes("a".repeat(64)), pub);
  ok("theme, look and the active team stay as stored", pub.theme === "classic" && JSON.stringify(pub.look) === '{"scale":1}' && pub.activeTeamId === 4);
  ok("the stored object is not changed", typeof stored.news.slack === "string" && Array.isArray(stored.apiKeys));
  ok("no Slack set: slackConnected is false", (publicExtra({ news: { desk: "x" } }).news as { slackConnected?: boolean }).slackConnected === false);
  ok("an empty, missing or odd extra becomes {}", JSON.stringify([publicExtra(null), publicExtra(undefined), publicExtra("x"), publicExtra([1])]) === "[{},{},{},{}]");
  const prof = publicProfile({ userId: "u", role: "banker", extra: stored });
  ok("a profile row keeps its fields and loses the secrets", prof?.role === "banker" && prof.userId === "u" && !JSON.stringify(prof).includes("ciphertext") && !JSON.stringify(prof).includes("a".repeat(64)));
  ok("no profile row stays null", publicProfile(null) === null);

  console.log("routes");
  const prefsRoute = src("src/app/api/prefs/route.ts"), profileRoute = src("src/app/api/profile/route.ts"), statusRoute = src("src/app/api/ai/status/route.ts");
  ok("every /api/prefs response goes through publicExtra", (prefsRoute.match(/NextResponse\.json\(publicExtra\(/g) ?? []).length === 3 && !/NextResponse\.json\((saved|extra|row\?\.extra)/.test(prefsRoute));
  ok("every /api/profile response goes through publicProfile or publicExtra", !/NextResponse\.json\(row(\)| \?\?)/.test(profileRoute) && /publicProfile\(row\)/.test(profileRoute) && /extra: publicExtra\(next\)/.test(profileRoute));
  ok("/api/ai/status is behind guarded() (sign-in needed)", /return guarded\(/.test(statusRoute) && !/currentUser/.test(statusRoute));

  const url = process.env.DATABASE_URL;
  if (!url) { console.log("\n(no DATABASE_URL: skipped the team and push checks)"); return; }
  if (/neon\.tech|vercel|amazonaws/.test(url)) { console.log("\nDATABASE_URL looks like a hosted database: skipped the team and push checks"); return; }
  const { requireDb, schema } = await import("@/db");
  const { eq, inArray, like, sql } = await import("drizzle-orm");
  const teams = await import("@/lib/teams/db");
  const { savePushSub } = await import("@/lib/news/push-subs");
  const db = requireDb();
  const run = `t${Date.now().toString(36)}`;
  const owner = { id: `${run}-owner`, email: `${run}-owner@example.com`, name: "Owner" };
  const admin = { id: `${run}-admin`, email: `${run}-admin@example.com`, name: "Admin" };
  const guest = { id: `${run}-guest`, email: `${run}-guest@example.com`, name: "Guest" };
  const other = { id: `${run}-other`, email: `${run}-other@example.com`, name: "Other" };
  const team = await teams.createTeam(owner, `Access test ${run}`);
  try {
    console.log("A8 redeeming an invitation");
    const inv = await teams.inviteMember(team.id, guest.email, "member", owner.email);
    // Open the pool's connections first, so the five accepts below really run side by side instead of
    // waiting in turn for a connection (which would hide the race this checks).
    await Promise.all(Array.from({ length: 10 }, () => db.execute(sql`select pg_sleep(0.05)`)));
    const results = await Promise.allSettled(Array.from({ length: 5 }, () => teams.acceptInvite(inv.token, guest)));
    ok("five accepts at once: exactly one succeeds", results.filter((r) => r.status === "fulfilled").length === 1, results.map((r) => r.status));
    ok("the others are told it was already used", results.filter((r) => r.status === "rejected").every((r) => /already been used/.test(String((r as PromiseRejectedResult).reason?.message))));
    const members = await db.select().from(schema.teamMembers).where(eq(schema.teamMembers.teamId, team.id));
    ok("the guest is on the team once", members.filter((m) => m.userId === guest.id).length === 1);
    const replay = await teams.acceptInvite(inv.token, guest).then(() => "accepted", (e: Error) => e.message);
    ok("using the link again later is refused", /already been used/.test(replay), replay);

    const inv2 = await teams.inviteMember(team.id, other.email, "member", owner.email);
    const noEmail = await teams.acceptInvite(inv2.token, { ...other, email: "" }).then(() => "accepted", (e: Error & { status?: number }) => `${e.status} ${e.message}`);
    ok("an account without an email cannot redeem it", /^403 /.test(noEmail) && /Sign in with that email/.test(noEmail), noEmail);
    const wrong = await teams.acceptInvite(inv2.token, { ...guest, id: `${run}-x` }).then(() => "accepted", (e: Error) => e.message);
    ok("another address cannot redeem it", /was sent to/.test(wrong), wrong);
    const [still] = await db.select().from(schema.teamInvites).where(eq(schema.teamInvites.token, inv2.token));
    ok("refused attempts leave the invitation unused", still && still.acceptedAt === null);
    const later = await teams.acceptInvite(inv2.token, { ...other, email: other.email.toUpperCase() });
    ok("its own address (any case) then redeems it", later.id === team.id && later.role === "member");

    await db.update(schema.teamInvites).set({ acceptedAt: null, expiresAt: new Date(Date.now() - 1000) }).where(eq(schema.teamInvites.token, inv2.token));
    const expired = await teams.acceptInvite(inv2.token, other).then(() => "accepted", (e: Error) => e.message);
    ok("an expired invitation is refused", /expired/.test(expired), expired);

    console.log("A7 a removed member's invitations");
    const promoted = await teams.inviteMember(team.id, admin.email, "admin", owner.email);
    await teams.acceptInvite(promoted.token, admin);
    const fromAdmin = await teams.inviteMember(team.id, `${run}-friend@example.com`, "member", admin.email);
    const fromOwner = await teams.inviteMember(team.id, `${run}-colleague@example.com`, "member", owner.email);
    const ownerM = await teams.membership(team.id, owner.id);
    await teams.removeMember(team.id, ownerM!, admin.id);
    const left = await db.select({ token: schema.teamInvites.token }).from(schema.teamInvites).where(inArray(schema.teamInvites.token, [fromAdmin.token, fromOwner.token, promoted.token]));
    const tokens = new Set(left.map((r) => r.token));
    ok("the invitation the removed admin sent is gone", !tokens.has(fromAdmin.token));
    ok("the owner's invitation is still there", tokens.has(fromOwner.token));
    ok("the used invitation that brought the admin in is kept (history)", tokens.has(promoted.token));
    const afterRemoval = await teams.acceptInvite(fromAdmin.token, { id: `${run}-friend`, email: `${run}-friend@example.com`, name: "Friend" }).then(() => "accepted", (e: Error) => e.message);
    ok("the removed admin's link no longer lets anyone in", /not valid/.test(afterRemoval), afterRemoval);

    console.log("A9 push addresses");
    const endpoint = `https://push.example.com/send/${run}`;
    const keysA = { p256dh: `A-${run}`, auth: `a-${run}` }, keysB = { p256dh: `B-${run}`, auth: `b-${run}` };
    ok("a new address registers", await savePushSub(owner.id, endpoint, keysA, "test"));
    const owned = async () => (await db.select().from(schema.newsPushSubs).where(eq(schema.newsPushSubs.endpoint, endpoint)))[0];
    ok("another account with other keys cannot take it", !(await savePushSub(guest.id, endpoint, keysB, "test")));
    ok("…and the row is unchanged", (await owned())?.userId === owner.id && (await owned())?.keys.auth === keysA.auth);
    ok("the owner can renew its keys", await savePushSub(owner.id, endpoint, keysB, "test") && (await owned())?.keys.auth === keysB.auth);
    ok("someone signing in on the same browser (same keys) takes it over", await savePushSub(guest.id, endpoint, keysB, "test") && (await owned())?.userId === guest.id);
    ok("one row for the address throughout", (await db.select().from(schema.newsPushSubs).where(eq(schema.newsPushSubs.endpoint, endpoint))).length === 1);
  } finally {
    await db.delete(schema.teams).where(eq(schema.teams.id, team.id));
    await db.delete(schema.newsPushSubs).where(like(schema.newsPushSubs.endpoint, `%${run}`));
  }
}

main()
  .catch((e) => { fail++; console.error(e); })
  .finally(() => { console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0); });
