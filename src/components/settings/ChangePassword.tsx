"use client";

/**
 * Settings → Security → Password: change it while signed in, with the current one. Signs out every other
 * device by default (a password changed because it leaked should lock out whoever has it); this device
 * stays signed in. Their sessions are revoked at once; a page already open there keeps working until its
 * cached session data expires (SESSION_DATA_TTL, 15 minutes by default; src/lib/auth/server.ts). Only for accounts with a password; a Google-only account has none.
 * The rules are src/lib/account/password.ts; Better Auth checks the current password and the bounds again.
 */
import { useState } from "react";
import { getAuthClient } from "@/lib/auth/client";
import { passwordChangeFailure, passwordChangeProblem, PASSWORD_MIN } from "@/lib/account/password";
import { Icon } from "@/components/ui/Icon";

const input = "ctl w-full border border-line bg-panel px-2.5 py-2 text-[13px] text-fg outline-none focus:border-accent";
const primary = "ctl bg-accent px-3 py-2 text-[12.5px] font-semibold text-accent-fg disabled:opacity-60";

export function ChangePassword() {
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [again, setAgain] = useState("");
  const [others, setOthers] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setDone(null);
    const problem = passwordChangeProblem(current, next, again);
    if (problem) { setError(problem); return; }
    setBusy(true); setError(null);
    try {
      const client = await getAuthClient();
      const res = await client.changePassword({ currentPassword: current, newPassword: next, revokeOtherSessions: others });
      if (res.error) { setError(passwordChangeFailure(res.error)); return; }
      setCurrent(""); setNext(""); setAgain("");
      setDone(others ? "Your password is changed. Every other device is signed out (any page already open there stops working within 15 minutes)." : "Your password is changed.");
    } catch {
      setError(passwordChangeFailure(null));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={submit} className="panel p-4" aria-labelledby="pw-title" noValidate>
      <div className="flex items-center gap-2">
        <Icon name="Lock" className="h-4 w-4 text-muted" />
        <h3 id="pw-title" className="text-[13px] font-semibold">Password</h3>
      </div>
      <p className="mt-1 text-[12px] text-muted">Change the password you sign in with. You need the current one; if you have forgotten it, sign out and use “Forgot your password?” with your recovery key.</p>
      <div className="mt-3 grid max-w-md gap-2.5">
        <label className="block">
          <span className="text-[11.5px] text-muted">Current password</span>
          <input className={`${input} mt-1`} type="password" name="current-password" autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} />
        </label>
        <label className="block">
          <span className="text-[11.5px] text-muted">New password (at least {PASSWORD_MIN} characters)</span>
          <input className={`${input} mt-1`} type="password" name="new-password" autoComplete="new-password" value={next} onChange={(e) => setNext(e.target.value)} />
        </label>
        <label className="block">
          <span className="text-[11.5px] text-muted">The new password again</span>
          <input className={`${input} mt-1`} type="password" name="new-password-again" autoComplete="new-password" value={again} onChange={(e) => setAgain(e.target.value)} />
        </label>
        <label className="flex items-start gap-2 text-[12px] text-fg/90">
          <input type="checkbox" className="mt-0.5" checked={others} onChange={(e) => setOthers(e.target.checked)} />
          <span>Sign out every other device and browser</span>
        </label>
      </div>
      {error && <p role="alert" className="mt-3 text-[12px] text-neg">{error}</p>}
      {done && <p role="status" className="mt-3 text-[12px] text-pos">{done}</p>}
      <button type="submit" disabled={busy} className={`${primary} mt-3`}>{busy ? "Changing…" : "Change password"}</button>
    </form>
  );
}
