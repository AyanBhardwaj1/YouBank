import { guarded } from "@/lib/auth/user";
import { requireRecentTwoFactor, twoFactorEnabled } from "@/lib/auth/step-up";
import { sameSiteJson } from "@/lib/copytrade/access";
import { rateLimit } from "@/lib/locks";
import { logError } from "@/lib/errors";
import { accountExportChunks, exportFileName } from "@/lib/account/export";
import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * POST: the signed-in person's data as one JSON file (src/lib/account/export.ts), streamed. POST from the app
 * itself, so another site cannot start a download of someone's data; with two-factor on, a recent code is
 * asked for, as for any risky action. A few downloads an hour.
 */
export async function POST(req: Request) {
  if (!sameSiteJson(req)) return NextResponse.json({ error: "Download your data from YouBank itself." }, { status: 403 });
  return guarded(async (user) => {
    await rateLimit(`account-export:${user.id}`, 5, 60 * 60_000, "That is five downloads in an hour. Try again later.");
    if (await twoFactorEnabled(user.id)) await requireRecentTwoFactor(user);
    const chunks = accountExportChunks(user.id);
    const enc = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { value, done } = await chunks.next();
          if (done) controller.close(); else controller.enqueue(enc.encode(value));
        } catch (e) {
          logError(e, { where: "account-export" });
          controller.error(e);
        }
      },
      async cancel() { await chunks.return(undefined); },
    });
    return new Response(body, {
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Disposition": `attachment; filename="${exportFileName()}"`,
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  });
}
