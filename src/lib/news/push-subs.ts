import { and, eq, or, sql } from "drizzle-orm";
import { requireDb, schema } from "@/db";

export type PushKeys = { p256dh: string; auth: string };

/**
 * Register a browser's push subscription for `userId`. Resolves to false, changing nothing, when the
 * address is registered to another account and the keys sent are not that browser's.
 *
 * An address already registered is updated only for its owner, or moved to this account when the request
 * carries the same keys: only the browser that made the subscription has them (someone else signing in on
 * it). Knowing a person's push address alone moves nothing.
 */
export async function savePushSub(userId: string, endpoint: string, keys: PushKeys, userAgent: string): Promise<boolean> {
  const saved = await requireDb().insert(schema.newsPushSubs).values({ userId, endpoint, keys, userAgent: userAgent.slice(0, 200) })
    .onConflictDoUpdate({
      target: schema.newsPushSubs.endpoint,
      set: { userId, keys },
      setWhere: or(
        eq(schema.newsPushSubs.userId, userId),
        and(sql`${schema.newsPushSubs.keys}->>'p256dh' = ${keys.p256dh}`, sql`${schema.newsPushSubs.keys}->>'auth' = ${keys.auth}`),
      ),
    })
    .returning({ id: schema.newsPushSubs.id });
  return saved.length > 0;
}
