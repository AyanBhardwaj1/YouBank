/**
 * Download my data against a real database: makes a throwaway account with rows holding secrets (OAuth
 * tokens, an app password, a nested push secret) and ordinary data, streams the export, and checks the file
 * is valid JSON with every row, nothing secret in it, and the person's own data kept. Then deletes the
 * account (src/lib/account/delete.ts) and checks nothing of it is left.
 *   DATABASE_URL=<a local or branch database, never production> pnpm exec tsx scripts/test-account-data.ts
 */
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { requireDb } from "@/db";
import { accountExportChunks, WITHHELD } from "@/lib/account/export";
import { accountFootprint, deleteAccount } from "@/lib/account/delete";

let pass = 0, fail = 0;
const check = (label: string, cond: boolean, detail?: unknown) => { if (cond) { pass++; console.log(`  ok   ${label}`); } else { fail++; console.log(`  FAIL ${label}`, detail ?? ""); } };

(async () => {
  if (/neon\.tech|prod/i.test(process.env.DATABASE_URL ?? "")) throw new Error("Run this against a local or branch database, not production.");
  const db = requireDb();
  const id = `test-${randomUUID()}`, email = `${id}@example.com`;
  await db.execute(sql`insert into auth_users (id, name, email) values (${id}, 'Data Test', ${email})`);
  await db.execute(sql`insert into auth_accounts (id, account_id, provider_id, user_id, password, access_token) values (${randomUUID()}, ${id}, 'credential', ${id}, 'scrypt$hash-of-password', 'ya29.account-token')`);
  await db.execute(sql`insert into calendar_accounts (user_id, provider, address, access_token, refresh_token, secret, settings) values (${id}, 'google', ${email}, 'ya29.calendar-access', '1//calendar-refresh', '', ${JSON.stringify({ push: { kind: "google", id: "chan-1", secret: "push-secret-xyz" }, color: "teal" })}::jsonb)`);
  await db.execute(sql`insert into email_accounts (user_id, address, access_token, secret) values (${id}, ${email}, 'mail-access-abc', 'imap-app-password')`);
  await db.execute(sql`insert into copy_brokers (user_id, snaptrade_user, secret_enc) values (${id}, 'snap-user-1', 'enc:broker-secret-blob')`);
  await db.execute(sql`insert into crm_lessons (user_id, rule) select ${id}, 'Lesson ' || g from generate_series(0, 1202) g`);

  let text = "";
  for await (const c of accountExportChunks(id, new Date("2026-12-13T00:00:00Z"))) text += c;
  let data: { account?: { email?: string }; signInMethods?: { provider_id: string }[]; tables?: Record<string, { rows: Record<string, unknown>[] }> } = {};
  try { data = JSON.parse(text); check("the export is valid JSON", true); } catch (e) { check("the export is valid JSON", false, (e as Error).message); }
  check("it has the account and how it signs in", data.account?.email === email && data.signInMethods?.[0]?.provider_id === "credential");
  const footprint = await accountFootprint(id);
  const expected = Object.fromEntries(footprint.map((f) => [f.table, f.n]));
  check("every table with the person's rows is in it, with every row", footprint.length >= 3 && footprint.every((f) => data.tables?.[f.table]?.rows.length === f.n), { expected, got: Object.fromEntries(Object.entries(data.tables ?? {}).map(([k, v]) => [k, v.rows.length])) });
  check("more than one page of rows comes through whole (1,203 lessons)", data.tables?.crm_lessons?.rows.length === 1203, data.tables?.crm_lessons?.rows.length);
  for (const s of ["scrypt$hash-of-password", "ya29.", "1//calendar-refresh", "push-secret-xyz", "mail-access-abc", "imap-app-password", "broker-secret-blob"]) check(`nothing secret leaks: ${s.slice(0, 12)}…`, !text.includes(s));
  const cal = data.tables?.calendar_accounts?.rows[0] as Record<string, unknown> | undefined;
  check("secret columns read [withheld]; the nested push secret too", cal?.access_token === WITHHELD && cal?.refresh_token === WITHHELD && (cal?.settings as { push?: { secret?: string } })?.push?.secret === WITHHELD);
  check("the person's own data is kept", cal?.address === email && (cal?.settings as { color?: string })?.color === "teal" && !!data.tables?.crm_lessons?.rows.some((r) => r.rule === "Lesson 42"));

  await deleteAccount(id);
  const left = await db.execute<{ n: number }>(sql`select count(*)::int as n from auth_users where id = ${id}`);
  check("then deleting the account leaves nothing", Number(left.rows[0]?.n) === 0 && (await accountFootprint(id)).length === 0);

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
