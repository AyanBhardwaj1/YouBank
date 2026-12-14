"use client";

/**
 * Settings → Data and privacy → Download my data: everything YouBank holds for the account as one JSON file
 * (src/lib/account/export.ts), with secrets withheld. With two-factor on, a code is asked for first, as for
 * any risky action.
 */
import { useState } from "react";
import { ApiError, errorMessage } from "@/lib/client/errors";
import { retryAfterStepUp } from "@/lib/client/step-up";
import { Icon } from "@/components/ui/Icon";

export function DownloadData() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  const download = async (): Promise<void> => {
    setBusy(true); setError(null); setDone(false);
    try {
      const res = await fetch("/api/account/export", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
        throw new ApiError(typeof body.error === "string" ? body.error : "Your data could not be prepared. Try again in a moment.", res.status, typeof body.ref === "string" ? body.ref : undefined, body);
      }
      const blob = await res.blob();
      const name = /filename="([^"]+)"/.exec(res.headers.get("content-disposition") ?? "")?.[1] ?? "youbank-data.json";
      const url = URL.createObjectURL(blob);
      const a = Object.assign(document.createElement("a"), { href: url, download: name });
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
      setDone(true);
    } catch (e) {
      if (await retryAfterStepUp(e)) return download();
      setError(e instanceof TypeError ? "The download was cut off. Check your connection and try again." : errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mt-6 rounded-[var(--radius)] border border-line p-4">
      <h3 className="text-[13.5px] font-semibold">Download my data</h3>
      <p className="mt-1 max-w-[80ch] text-[12px] text-muted">One JSON file with everything stored on your account: your profile, how you sign in, recent sessions, and every saved item (watches, sheets, notes, runs, settings). Passwords, tokens, keys and other secrets are shown as [withheld].</p>
      {error && <p role="alert" className="mt-2 text-[12px] text-neg">{error}</p>}
      {done && <p role="status" className="mt-2 text-[12px] text-pos">Downloaded. Check your downloads folder.</p>}
      <button type="button" onClick={download} disabled={busy} className="mt-3 ctl inline-flex items-center gap-1.5 border border-line px-3 py-1.5 text-[12px] font-medium text-fg hover:border-accent/60 disabled:opacity-60">
        <Icon name="Download" className="h-3.5 w-3.5" />{busy ? "Preparing…" : "Download my data"}
      </button>
    </div>
  );
}
