import { NextResponse } from "next/server";
import { guarded } from "@/lib/auth/user";
import { z } from "zod";
import { readBody, withinBytes } from "@/lib/api/body";
import { applyPatch, closeSession, COLLAB_PATCH_MAX, heartbeat, latestEventId, leave, presenceFor, requireSession, sessionFeed } from "@/lib/collab/db";
import { touch } from "@/lib/realtime/feed";

export const dynamic = "force-dynamic";

/** A change to the shared state is sent to everyone in the session, so one change is capped (a pasted CSV fits). */
const SessionAction = z.object({
  action: z.string().max(20).optional(),
  patch: z.record(z.string().max(100), z.unknown()).superRefine(withinBytes(COLLAB_PATCH_MAX, "That change")).nullable().optional(),
  field: z.unknown().optional(),
});

const parseId = (v: string) => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : null; };

/** The session, its shared state, who is here, and the event id to resume the stream from. */
export async function GET(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  return guarded(async (user) => {
    const id = parseId((await ctx.params).id);
    if (!id) return NextResponse.json({ error: "That link is not valid. Check it, or go back and open the item again." }, { status: 400 });
    // The cursor is read before the state, so an edit landing in between is replayed rather than lost.
    const lastEventId = await latestEventId(id);
    const session = await requireSession(user, id);
    const presence = await presenceFor(id);
    return NextResponse.json({ session, presence, lastEventId });
  });
}

/** action: patch | heartbeat | leave | close */
export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  return guarded(async (user) => {
    const id = parseId((await ctx.params).id);
    if (!id) return NextResponse.json({ error: "That link is not valid. Check it, or go back and open the item again." }, { status: 400 });
    const body = await readBody(req, SessionAction, { maxBytes: COLLAB_PATCH_MAX + 8_192 });

    if (body.action === "close") { await closeSession(user, id); return NextResponse.json({ ok: true }); }
    // Presence is open to anyone who may look; changing the shared state needs edit rights.
    await requireSession(user, id, body.patch && typeof body.patch === "object" ? "edit" : "view");

    // Presence changes wake this instance's followers, so a focus shows up at once for them.
    if (body.action === "leave") { await leave(id, user.id); touch(sessionFeed(id)); return NextResponse.json({ ok: true }); }
    if (body.action === "heartbeat") {
      const presence = await heartbeat(id, user, String(body.field ?? "").slice(0, 120));
      touch(sessionFeed(id));
      return NextResponse.json({ presence });
    }
    if (body.patch && typeof body.patch === "object") {
      const ev = await applyPatch(id, user, body.patch);
      return NextResponse.json({ eventId: ev.id });
    }
    return NextResponse.json({ error: "Nothing to do: send a patch, or an action of heartbeat, leave or close" }, { status: 400 });
  });
}
