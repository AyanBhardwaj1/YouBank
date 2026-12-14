/**
 * Settings → Security → Change password: what is wrong with a proposed change, in plain words, before it is
 * sent. The same bounds as sign-up (src/lib/auth/server.ts: 10 to 128 characters). Pure, shared by the form
 * and the tests.
 */
export const PASSWORD_MIN = 10;
export const PASSWORD_MAX = 128;

/** The first problem with changing `current` to `next` (typed twice as `next` and `again`), or null. */
export function passwordChangeProblem(current: string, next: string, again: string): string | null {
  if (!current) return "Enter your current password.";
  if (next.length < PASSWORD_MIN) return `The new password needs at least ${PASSWORD_MIN} characters.`;
  if (next.length > PASSWORD_MAX) return `The new password can be at most ${PASSWORD_MAX} characters.`;
  if (next !== again) return "The two new passwords do not match.";
  if (next === current) return "The new password is the same as the current one.";
  return null;
}

/** What a refused change says, from Better Auth's error codes. Pure. */
export function passwordChangeFailure(e: { code?: string; status?: number; message?: string } | null | undefined): string {
  if (e?.code === "INVALID_PASSWORD") return "Your current password is not right.";
  if (e?.code === "PASSWORD_TOO_SHORT") return `The new password needs at least ${PASSWORD_MIN} characters.`;
  if (e?.code === "PASSWORD_TOO_LONG") return `The new password can be at most ${PASSWORD_MAX} characters.`;
  if (e?.code === "CREDENTIAL_ACCOUNT_NOT_FOUND") return "Your account signs in with Google, so it has no password to change.";
  if (e?.status === 429) return "Too many tries. Wait a few minutes and try again.";
  if (e?.status === 401) return "Your session has ended. Sign in again, then change your password.";
  return "The password could not be changed. Try again in a moment.";
}
