import { and, eq, ne } from "drizzle-orm";
import { headers } from "next/headers";
import { NextResponse } from "next/server";
import { requireDb, schema } from "@/db";
import { auth } from "@/lib/auth/server";
import { guarded } from "@/lib/auth/user";
import { CROSS_SITE, sameSiteJson } from "@/lib/copytrade/access";
import { rateLimit } from "@/lib/locks";
import { toDevices } from "@/lib/account/devices";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "private, no-store" };

/** This request's own session id (null in the development sign-in, which has none). */
async function currentSessionId(): Promise<string | null> {
  const s = await auth.api.getSession({ headers: await headers() }).catch(() => null);
  return s?.session.id ?? null;
}

/**
 * GET: where the account is signed in, as `{ devices }` (src/lib/account/devices.ts): what device, from what
 * address, since when, and which one is this. Never the session tokens.
 */
export async function GET() {
  return guarded(async (user) => {
    const t = schema.authSessions;
    const [rows, current] = await Promise.all([
      requireDb().select({ id: t.id, userAgent: t.userAgent, ipAddress: t.ipAddress, createdAt: t.createdAt, expiresAt: t.expiresAt }).from(t).where(eq(t.userId, user.id)).limit(200),
      currentSessionId(),
    ]);
    return NextResponse.json({ devices: toDevices(rows, current) }, { headers: NO_STORE });
  });
}

/**
 * POST { id } signs that device out; POST { others: true } signs out every device but this one. Only the
 * person's own sessions are touched, and this device's own session is never ended here (Sign out does that).
 * A page already open on a signed-out device keeps working until its cached session data lapses
 * (SESSION_DATA_TTL, 15 minutes by default; src/lib/auth/server.ts).
 */
export async function POST(req: Request) {
  if (!sameSiteJson(req)) return NextResponse.json(CROSS_SITE, { status: 403 });
  return guarded(async (user) => {
    await rateLimit(`account-sessions:${user.id}`, 30, 15 * 60_000, "That is many sign-outs at once. Wait a few minutes and try again.");
    const body = (await req.json().catch(() => ({}))) as { id?: unknown; others?: unknown };
    const current = await currentSessionId();
    const t = schema.authSessions;
    const db = requireDb();
    if (body.others === true) {
      const gone = await db.delete(t).where(current ? and(eq(t.userId, user.id), ne(t.id, current)) : eq(t.userId, user.id)).returning({ id: t.id });
      return NextResponse.json({ signedOut: gone.length }, { headers: NO_STORE });
    }
    if (typeof body.id !== "string" || !body.id || body.id.length > 200) return NextResponse.json({ error: "Choose a device to sign out." }, { status: 400 });
    if (body.id === current) return NextResponse.json({ error: "That is this device. Use Sign out in the account menu instead." }, { status: 400 });
    const gone = await db.delete(t).where(and(eq(t.userId, user.id), eq(t.id, body.id))).returning({ id: t.id });
    if (!gone.length) return NextResponse.json({ error: "That device is already signed out." }, { status: 404 });
    return NextResponse.json({ signedOut: 1 }, { headers: NO_STORE });
  });
}
