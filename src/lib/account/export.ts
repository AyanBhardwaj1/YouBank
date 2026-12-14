/**
 * Settings → Data and privacy → Download my data: everything YouBank holds for the person, as one JSON file.
 * The same tables account deletion clears (every table with a user_id or owner_id column; src/lib/account/
 * delete.ts), plus the account itself, how it signs in and its recent sessions.
 *
 * Secrets never leave: passwords, OAuth and device tokens, two-factor secrets, encrypted credentials and
 * hashes are replaced by "[withheld]" wherever they appear, in a column or nested in a JSON value
 * (redactValue below). Counts and timestamps whose names mention tokens (input_tokens, token_expires_at)
 * are kept, as they are not secrets.
 *
 * Written as a stream, one table at a time, so a large account neither holds everything in memory nor runs
 * into the serverless response-size limit. Server only, except the pure helpers.
 */
import { sql } from "drizzle-orm";
import { requireDb } from "@/db";
import { accountFootprint } from "./delete";

export const WITHHELD = "[withheld]";
/** Rows per table at most; a table with more says so in `truncated`. */
export const EXPORT_ROW_CAP = 20_000;
const PAGE = 1_000;

const ident = (s: string) => `"${s.replace(/"/g, '""')}"`;
const lit = (s: string) => `'${s.replace(/'/g, "''")}'`;

/** camelCase or snake_case, as lowercase words: "refreshToken" → "refresh_token". Pure. */
const words = (key: string) => key.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();

// A key naming a secret. Matched against whole words, so "tokens" (a count) and "monkey" do not match.
const SECRET_WORDS = new Set(["password", "passwd", "secret", "token", "hash", "cipher", "ciphertext", "encrypted", "salt", "otp", "credential", "credentials", "private", "apikey", "pin", "iv", "nonce", "enc", "keys"]);
// Hashes that are public or of the person's own content, not of a secret.
const PUBLIC_KEYS = new Set(["tx_hash", "sha256", "content_hash", "file_hash", "dedupe_key"]);

/** Whether a column or JSON key names a secret. Pure. */
export function isSecretKey(key: string): boolean {
  const w = words(key);
  if (PUBLIC_KEYS.has(w)) return false;
  const parts = w.split(/[^a-z0-9]+/).filter(Boolean);
  // When something expires, or how many tokens a model used, is not the secret itself.
  if (["at", "expires", "expiry", "count", "tokens", "used", "length", "kind", "type", "provider"].includes(parts[parts.length - 1] ?? "")) return false;
  if (w.includes("api_key") || w.includes("access_key") || w.includes("private_key") || w.includes("backup_code")) return true;
  return parts.some((p) => SECRET_WORDS.has(p));
}

/**
 * A row or JSON value with every secret replaced by WITHHELD, at any depth. Empty values stay empty
 * (nothing to hide), binary becomes a note. Pure.
 */
export function redactValue(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (depth > 20) return WITHHELD;
  if (value instanceof Date) return value.toISOString();
  if (typeof Buffer !== "undefined" && Buffer.isBuffer(value)) return `[binary, ${value.length} bytes]`;
  if (Array.isArray(value)) return value.map((v) => redactValue(v, depth + 1));
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = isSecretKey(k) && v !== null && v !== "" && typeof v !== "boolean" && typeof v !== "number" ? WITHHELD : redactValue(v, depth + 1);
    }
    return out;
  }
  return value;
}

/** The download's file name for an account. Pure. */
export const exportFileName = (now = new Date()) => `youbank-data-${now.toISOString().slice(0, 10)}.json`;

async function rows(query: string): Promise<Record<string, unknown>[]> {
  return (await requireDb().execute<Record<string, unknown>>(sql.raw(query))).rows;
}

/**
 * The export as JSON text, piece by piece:
 * { exportedAt, account, signInMethods, sessions, tables: { name: { column, rows, truncated? } } }.
 */
export async function* accountExportChunks(userId: string, now = new Date()): AsyncGenerator<string> {
  const u = lit(userId);
  const [account] = await rows(`select id, name, email, email_verified, image, created_at, updated_at from auth_users where id = ${u}`);
  const methods = await rows(`select provider_id, account_id, scope, created_at, updated_at from auth_accounts where user_id = ${u} order by created_at`);
  const sessions = await rows(`select created_at, updated_at, expires_at, ip_address, user_agent from auth_sessions where user_id = ${u} order by created_at desc limit 50`).catch(() => []);
  yield `{"about":${JSON.stringify("Everything YouBank holds for your account. Passwords, tokens, keys and other secrets are shown as [withheld].")},`;
  yield `"exportedAt":${JSON.stringify(now.toISOString())},`;
  yield `"account":${JSON.stringify(redactValue(account ?? null))},`;
  yield `"signInMethods":${JSON.stringify(redactValue(methods))},`;
  yield `"sessions":${JSON.stringify(redactValue(sessions))},`;
  yield `"tables":{`;
  const footprint = await accountFootprint(userId);
  let first = true;
  for (const t of footprint) {
    yield `${first ? "" : ","}${JSON.stringify(t.table)}:{"column":${JSON.stringify(t.column)},"rows":[`;
    first = false;
    let sent = 0;
    for (let offset = 0; offset < Math.min(t.n, EXPORT_ROW_CAP); offset += PAGE) {
      const page = await rows(`select * from ${ident(t.table)} where ${ident(t.column)} = ${u} order by 1 limit ${Math.min(PAGE, EXPORT_ROW_CAP - offset)} offset ${offset}`);
      if (!page.length) break;
      yield page.map((r, i) => `${sent + i ? "," : ""}${JSON.stringify(redactValue(r))}`).join("");
      sent += page.length;
    }
    yield `]${t.n > EXPORT_ROW_CAP ? `,"truncated":${JSON.stringify(`The first ${EXPORT_ROW_CAP.toLocaleString("en-US")} of ${t.n.toLocaleString("en-US")} rows. Ask the founder for the rest.`)}` : ""}}`;
  }
  yield `}}`;
}
