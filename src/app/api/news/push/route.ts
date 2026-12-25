import { NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import { requireDb, schema } from "@/db";
import { guarded } from "@/lib/auth/user";
import { assertPublicUrl } from "@/lib/net";
import { savePushSub } from "@/lib/news/push-subs";

export const dynamic = "force-dynamic";

type Sub = { endpoint?: string; keys?: { p256dh?: string; auth?: string } };

/** Register this browser for push ({ subscription }), or remove it ({ subscription, remove: true }). */
export async function POST(req: Request) {
  return guarded(async (user) => {
    const body = (await req.json().catch(() => ({}))) as { subscription?: Sub; remove?: boolean };
    const s = body.subscription;
    if (!s?.endpoint || !/^https:\/\//.test(s.endpoint)) return NextResponse.json({ error: "No push subscription" }, { status: 400 });
    const db = requireDb();
    if (body.remove) {
      await db.delete(schema.newsPushSubs).where(and(eq(schema.newsPushSubs.userId, user.id), eq(schema.newsPushSubs.endpoint, s.endpoint)));
      return NextResponse.json({ ok: true });
    }
    if (typeof s.keys?.p256dh !== "string" || typeof s.keys.auth !== "string" || !s.keys.p256dh || !s.keys.auth || s.keys.p256dh.length > 200 || s.keys.auth.length > 100) return NextResponse.json({ error: "Subscription keys missing" }, { status: 400 });
    // The server posts to this address on every alert: a public push service only, never our own network.
    if (!(await assertPublicUrl(s.endpoint).then(() => true, () => false))) return NextResponse.json({ error: "That push address cannot be used." }, { status: 400 });
    const keys = { p256dh: s.keys.p256dh, auth: s.keys.auth };
    if (!(await savePushSub(user.id, s.endpoint, keys, req.headers.get("user-agent") ?? ""))) {
      return NextResponse.json({ error: "That push address is registered to another account." }, { status: 409 });
    }
    return NextResponse.json({ ok: true });
  });
}

