import { NextResponse } from "next/server";
import { z } from "zod";
import { guarded } from "@/lib/auth/user";
import { readBody, withinBytes } from "@/lib/api/body";
import { COLLAB_STATE_MAX, createSession, listSessions } from "@/lib/collab/db";

export const dynamic = "force-dynamic";

/** What starting a shared session takes: the state is stored and sent to everyone who joins, so it is capped. */
const NewSession = z.object({
  kind: z.string().max(40).nullable().optional(),
  refId: z.string().max(200).nullable().optional(),
  title: z.string().max(500).nullable().optional(),
  teamId: z.number().int().positive().nullable().optional(),
  state: z.record(z.string().max(100), z.unknown()).superRefine(withinBytes(COLLAB_STATE_MAX, "The shared state")).nullable().optional(),
});

export async function GET() {
  return guarded(async (user) => NextResponse.json(await listSessions(user)));
}

export async function POST(req: Request) {
  return guarded(async (user) => {
    const body = await readBody(req, NewSession, { maxBytes: COLLAB_STATE_MAX + 16_384, labels: { refId: "The tool", teamId: "The team" } });
    const session = await createSession(user, {
      kind: body.kind ?? undefined, refId: body.refId ?? undefined, title: body.title ?? undefined,
      teamId: body.teamId ?? null, state: body.state ?? {},
    });
    return NextResponse.json(session, { status: 201 });
  });
}
