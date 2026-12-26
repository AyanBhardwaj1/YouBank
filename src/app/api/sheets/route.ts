import { NextResponse } from "next/server";
import { and, desc, eq } from "drizzle-orm";
import { guarded } from "@/lib/auth/user";
import { requireDb, schema } from "@/db";
import type { MemberJson } from "@/db/schema";
import { errorResponse } from "@/lib/errors";
import { z } from "zod";
import { readBody, withinBytes } from "@/lib/api/body";

export const dynamic = "force-dynamic";

export async function GET() {
  return guarded(async (user) => {
    const rows = await requireDb().select({ id: schema.compsSheets.id, name: schema.compsSheets.name, targetTicker: schema.compsSheets.targetTicker, createdBy: schema.compsSheets.createdBy, updatedAt: schema.compsSheets.updatedAt })
      .from(schema.compsSheets).where(eq(schema.compsSheets.userId, user.id)).orderBy(desc(schema.compsSheets.updatedAt));
    return NextResponse.json(rows);
  });
}

/** A saved comps sheet. Its snapshot (the figures as they were) is the large part, and is capped. */
const SHEET_SNAPSHOT_MAX = 1_048_576;
const Sheet = z.object({
  id: z.number().int().positive().nullable().optional(),
  name: z.string().trim().min(1, "Give the sheet a name.").max(120),
  targetTicker: z.string().trim().min(1, "Give the sheet a target ticker.").max(12).transform((t) => t.toUpperCase()),
  members: z.array(z.object({
    ticker: z.string().trim().min(1).max(12).transform((t) => t.toUpperCase()),
    tier: z.enum(["core", "adjacent"]).catch("core"),
    rationale: z.string().catch("").transform((r) => r.slice(0, 2_000)),
  })).max(100),
  excluded: z.array(z.string().max(12)).max(200).nullable().optional(),
  columnSet: z.string().max(40).nullable().optional(),
  sort: z.object({ key: z.string().max(80), dir: z.union([z.literal(1), z.literal(-1)]) }).nullable().optional(),
  snapshot: z.unknown().superRefine(withinBytes(SHEET_SNAPSHOT_MAX, "The sheet's figures")).optional(),
});

export async function POST(req: Request) {
  return guarded(async (user) => {
  const body = await readBody(req, Sheet, { maxBytes: SHEET_SNAPSHOT_MAX + 262_144, labels: { members: "Comparable companies", targetTicker: "Target ticker", excluded: "Excluded companies", ticker: "Ticker" } });
  const values = { name: body.name, targetTicker: body.targetTicker, members: body.members as MemberJson[], excluded: body.excluded ?? [], columnSet: body.columnSet ?? "all", sort: body.sort ?? null, snapshot: body.snapshot ?? null, updatedAt: new Date() };
  try {
    const db = requireDb();
    if (body.id) {
      const [row] = await db.update(schema.compsSheets).set(values).where(and(eq(schema.compsSheets.id, body.id), eq(schema.compsSheets.userId, user.id))).returning();
      if (!row) return NextResponse.json({ error: "We could not find that. It may have been moved or deleted." }, { status: 404 });
      return NextResponse.json(row);
    }
    const [row] = await db.insert(schema.compsSheets).values({ ...values, createdBy: user.name || user.email || "analyst", userId: user.id }).returning();
    return NextResponse.json(row);
  } catch (e) { return errorResponse(e); }
  });
}
