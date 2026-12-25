import { NextResponse } from "next/server";
import { aiStatus } from "@/lib/ai/config";
import { guarded } from "@/lib/auth/user";
import { loadUserContext } from "@/lib/ai/persona";

export const dynamic = "force-dynamic";

/** Effective AI configuration for the signed-in caller (account preference over environment default). */
export async function GET() {
  return guarded(async (user) => {
    const prefs = (await loadUserContext(user.id)).prefs;
    return NextResponse.json({ ...aiStatus(prefs), prefs: prefs ?? {} });
  });
}
