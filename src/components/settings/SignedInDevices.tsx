"use client";

/**
 * Settings → Security → Signed-in devices: every place the account is signed in (what device, from what
 * address, since when; this device marked), with Sign out for each and for all the others at once. A device
 * you do not recognise is the moment to sign it out and change your password. The server side is
 * src/app/api/account/sessions; nothing here sees a session token.
 */
import { useCallback, useEffect, useState } from "react";
import { errorMessage, fetchJson } from "@/lib/client/errors";
import type { Device } from "@/lib/account/devices";
import { Icon } from "@/components/ui/Icon";

const ICON: Record<Device["kind"], string> = { desktop: "Monitor", phone: "Smartphone", tablet: "Tablet", app: "AppWindow", unknown: "Globe" };
const ghost = "ctl border border-line px-2.5 py-1 text-[12px] text-muted hover:border-neg/50 hover:text-neg disabled:opacity-60";

const when = (iso: string) => new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit" }).format(new Date(iso));

export function SignedInDevices() {
  const [devices, setDevices] = useState<Device[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(() => fetchJson<{ devices: Device[] }>("/api/account/sessions", { cache: "no-store" }).then((r) => setDevices(r.devices), (e) => setError(errorMessage(e))), []);
  useEffect(() => { void load(); }, [load]);

  const signOut = async (body: { id: string } | { others: true }, key: string) => {
    setBusy(key); setError(null); setNote(null);
    try {
      const r = await fetchJson<{ signedOut: number }>("/api/account/sessions", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      setNote("others" in body ? (r.signedOut ? `Signed out ${r.signedOut === 1 ? "1 other device" : `${r.signedOut} other devices`}. A page already open there stops working within 15 minutes.` : "No other device was signed in.") : "Signed out. A page already open there stops working within 15 minutes.");
      await load();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  };

  const others = (devices ?? []).filter((d) => !d.current).length;
  return (
    <section className="panel p-4" aria-labelledby="devices-title">
      <div className="flex flex-wrap items-center gap-2">
        <Icon name="Monitor" className="h-4 w-4 text-muted" />
        <h3 id="devices-title" className="text-[13px] font-semibold">Signed-in devices</h3>
        {devices && <span className="text-[11.5px] text-muted">{devices.length === 1 ? "1 device" : `${devices.length} devices`}</span>}
        {others > 0 && (
          <button type="button" onClick={() => signOut({ others: true }, "others")} disabled={!!busy} className={`${ghost} ml-auto`}>
            {busy === "others" ? "Signing out…" : "Sign out all other devices"}
          </button>
        )}
      </div>
      <p className="mt-1 text-[12px] text-muted">Everywhere your account is signed in right now. If you do not recognise one, sign it out and change your password.</p>
      {error && <p role="alert" className="mt-2 text-[12px] text-neg">{error}</p>}
      {note && <p role="status" className="mt-2 text-[12px] text-pos">{note}</p>}
      {!devices && !error && <div className="shimmer mt-3 h-16 ctl" aria-busy="true" />}
      {devices && (
        <ul className="mt-3 divide-y divide-line border-y border-line" aria-label="Signed-in devices">
          {devices.map((d) => (
            <li key={d.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2.5">
              <Icon name={ICON[d.kind]} className="h-4 w-4 shrink-0 text-muted" />
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2 text-[12.5px] text-fg">
                  <span className="font-medium">{d.device}</span>
                  {d.current && <span className="rounded-full border border-pos/40 bg-pos/10 px-2 py-0.5 text-[10.5px] text-pos">This device</span>}
                </div>
                <div className="num text-[11.5px] text-muted">Signed in {when(d.signedInAt)}{d.ip ? ` · ${d.ip}` : ""}</div>
              </div>
              {!d.current && (
                <button type="button" onClick={() => signOut({ id: d.id }, d.id)} disabled={!!busy} className={ghost} aria-label={`Sign out ${d.device}, signed in ${when(d.signedInAt)}`}>
                  {busy === d.id ? "Signing out…" : "Sign out"}
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
