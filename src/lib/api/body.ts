import type { z } from "zod";
import { issueSentence, type FieldIssue } from "@/lib/error-text";

/**
 * Request bodies read with a size limit and checked with a zod schema (launch review C11). A route says
 * how big its body may be and what it must look like; anything else is refused before it reaches the
 * database, an AI prompt or another person's stream, with a sentence naming the field.
 */

/** A body that is too large (413) or not what the route takes (400). `guarded()` sends the message as written. */
export class BodyError extends Error {
  constructor(message: string, readonly status: 400 | 413) { super(message); this.name = "BodyError"; }
}

/** How many bytes `v` takes as JSON: what is stored, and what is re-sent to everyone watching. */
export const jsonBytes = (v: unknown): number => Buffer.byteLength(JSON.stringify(v ?? null) ?? "", "utf8");

const kb = (n: number) => (n >= 1_048_576 ? `${Math.round(n / 1_048_576)} MB` : `${Math.round(n / 1024)} KB`);

/** A zod refinement: the value's JSON is at most `max` bytes. */
export const withinBytes = (max: number, what: string) => (v: unknown, ctx: z.RefinementCtx) => {
  if (jsonBytes(v) > max) ctx.addIssue({ code: "custom", message: `${what} is too large (at most ${kb(max)}).` });
};

/**
 * Read and check `req`'s JSON body. An empty body counts as `{}`, so a schema whose fields are all
 * optional accepts it. Throws BodyError: 413 past `maxBytes`, 400 for JSON that does not parse or does not
 * fit the schema (the first problem, in words; `labels` names fields as the page shows them).
 */
export async function readBody<S extends z.ZodType>(req: Request, schema: S, opts: { maxBytes: number; labels?: Record<string, string> }): Promise<z.output<S>> {
  const tooLarge = () => new BodyError(`That is too much to save at once (at most ${kb(opts.maxBytes)}).`, 413);
  const declared = Number(req.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > opts.maxBytes) throw tooLarge();
  const text = await req.text();
  if (Buffer.byteLength(text, "utf8") > opts.maxBytes) throw tooLarge();
  let raw: unknown = {};
  if (text.trim()) {
    try { raw = JSON.parse(text); } catch { throw new BodyError("That request was incomplete. Reload the page and try again.", 400); }
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new BodyError(issue ? issueSentence(issue as unknown as FieldIssue, opts.labels) : "That request is not valid.", issue?.code === "custom" && /too large/.test(issue.message) ? 413 : 400);
  }
  return parsed.data;
}
