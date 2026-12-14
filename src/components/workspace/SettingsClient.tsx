"use client";

import { lazyPanel, useIdlePreload } from "@/components/ui/lazyPanel";
import Link from "next/link";
import { useState } from "react";
import { ThemePicker } from "@/components/theme/ThemePicker";
import { InterfacePicker } from "@/components/settings/InterfacePicker";
import { DeleteAccount } from "@/components/settings/DeleteAccount";
import { DownloadData } from "@/components/settings/DownloadData";
import { INTERFACE_META } from "@/lib/desk/interfaces";
import { ModelPicker, useAiSettings } from "@/components/ai/ModelPicker";
import { AiUsage } from "@/components/ai/AiUsage";
import { useWorkspace } from "./WorkspaceProvider";
import { ROLES } from "@/lib/roles";
import { type AiPrefs } from "@/lib/ai/models";
import { Icon } from "@/components/ui/Icon";
import { useSubNav, useViewInUrl } from "@/lib/subnav";

// Each tab's panel loads when the tab is opened; the page itself carries only the default (style) tab.
const TabLoading = () => <div className="mt-5 shimmer h-48 ctl" />;
const NewsSettings = lazyPanel(() => import("@/components/news/NewsSettings").then((m) => m.NewsSettings), TabLoading);
const CalendarSettings = lazyPanel(() => import("@/components/calendar/CalendarSettings").then((m) => m.CalendarSettings), TabLoading);
const PlanSettings = lazyPanel(() => import("@/components/billing/PlanSettings").then((m) => m.PlanSettings), TabLoading);
const DesktopSettings = lazyPanel(() => import("@/components/desktop/DesktopConnect").then((m) => m.DesktopSettings), TabLoading);
const EdgeUpgrades = lazyPanel(() => import("@/components/edge/Upgrades").then((m) => m.EdgeUpgrades));
const DataSourcesSettings = lazyPanel(() => import("@/components/settings/DataSourcesSettings").then((m) => m.DataSourcesSettings), TabLoading);
const SecuritySettings = lazyPanel(() => import("@/components/settings/SecuritySettings").then((m) => m.SecuritySettings), TabLoading);
const DeskSettings = lazyPanel(() => import("@/components/settings/DeskSettings").then((m) => m.DeskSettings), TabLoading);
const ConnectAISettings = lazyPanel(() => import("@/components/settings/ConnectAISettings").then((m) => m.ConnectAISettings), TabLoading);
const LedgerSettings = lazyPanel(() => import("@/components/settings/LedgerSettings").then((m) => m.LedgerSettings), TabLoading);
const LookSettings = lazyPanel(() => import("@/components/settings/LookSettings").then((m) => m.LookSettings), TabLoading);

const TABS = [
  { id: "style", label: "Style", icon: "Palette" },
  { id: "ai", label: "AI model", icon: "Cpu" },
  { id: "news", label: "News and alerts", icon: "Newspaper" },
  { id: "desk", label: "My desk", icon: "Layout" },
  { id: "calendar", label: "Calendar", icon: "Calendar" },
  { id: "plan", label: "Plan", icon: "CreditCard" },
  { id: "sources", label: "Data sources", icon: "Server" },
  { id: "security", label: "Security", icon: "Shield" },
  { id: "connect", label: "Connect AI apps", icon: "Bot" },
  { id: "ledger", label: "Research ledger", icon: "ScrollText" },
  { id: "data", label: "Data and privacy", icon: "Database" },
  { id: "labs", label: "Labs", icon: "FlaskConical" },
  { id: "desktop", label: "Desktop app", icon: "Download" },
] as const;
type Tab = (typeof TABS)[number]["id"];

export function SettingsClient({ email, prefs, initialTab }: { email: string; prefs: AiPrefs; initialTab?: string }) {
  useIdlePreload([NewsSettings, CalendarSettings, PlanSettings, DesktopSettings, EdgeUpgrades, DataSourcesSettings, SecuritySettings, DeskSettings, LookSettings, ConnectAISettings, LedgerSettings]);
  const [tab, setTab] = useState<Tab>(TABS.some((t) => t.id === initialTab) ? (initialTab as Tab) : "style");
  useSubNav("/app/settings", (v) => { const t = TABS.find((x) => x.id === v); if (t) setTab(t.id); });
  useViewInUrl("/app/settings", "tab", tab, "style");
  const [routing, setRouting] = useState(prefs.routing !== false);
  const { profile, config, tools, look } = useWorkspace();
  const { settings, setSettings, status, catalog } = useAiSettings();

  return (
    <div className="h-full overflow-auto">
      <div className="mx-auto max-w-[1100px] px-5 py-6">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h1 className="text-[20px] font-semibold tracking-tight">Settings</h1>
            <p className="mt-1 text-[12px] text-muted">{email} · {ROLES[profile.role].label}{profile.specialty ? ` · ${profile.specialty}` : ""}</p>
          </div>
          <Link href="/app" className="text-[11.5px] text-muted hover:text-fg">← Back to home</Link>
        </div>

        <div className="mt-5 flex flex-wrap gap-1.5 border-b border-line pb-3">
          {TABS.map((t) => (
            <button key={t.id} type="button" onClick={() => setTab(t.id)} className={`ctl flex items-center gap-1.5 px-3 py-1.5 text-[12px] transition ${tab === t.id ? "bg-accent-soft text-accent" : "text-muted hover:text-fg"}`}>
              <Icon name={t.icon} className="h-3.5 w-3.5" /> {t.label}
            </button>
          ))}
        </div>

        {tab === "style" && (
          <section className="mt-5 rise">
            <h2 className="text-[14px] font-semibold">Interface</h2>
            <p className="mt-1 max-w-[70ch] text-[12px] text-muted">The whole frame of the app: where the navigation lives, what a panel is, the type and the colours. Each is a different way of working, not a different paint job. It applies at once, only inside the app, and is saved to your account.</p>
            <InterfacePicker />
            <h2 className="mt-8 text-[14px] font-semibold">Colour style</h2>
            {look.ui === "classic"
              ? <p className="mt-1 max-w-[70ch] text-[12px] text-muted">Fourteen palettes for the Classic interface, each with its own density, corner radius and glass. Your choice is saved to your account and applies everywhere, including the signed-out pages on this browser.</p>
              : <p className="mt-1 max-w-[70ch] text-[12px] text-muted">The {INTERFACE_META[look.ui].name} interface brings its own colours inside the app, so these palettes apply to the signed-out pages and to Classic. Your accent colour below still applies everywhere.</p>}
            <div className="mt-4"><ThemePicker /></div>
            <LookSettings />
          </section>
        )}

        {tab === "news" && <NewsSettings />}

        {tab === "calendar" && <CalendarSettings />}

        {tab === "plan" && <PlanSettings />}
        {tab === "desktop" && <DesktopSettings />}
        {tab === "sources" && <DataSourcesSettings />}
        {tab === "security" && <SecuritySettings />}
        {tab === "connect" && <ConnectAISettings />}
        {tab === "ledger" && <LedgerSettings />}

        {tab === "ai" && (
          <section className="mt-5 rise">
            <h2 className="text-[14px] font-semibold">Model and reasoning depth</h2>
            <p className="mt-1 max-w-[70ch] text-[12px] text-muted">
              Applies to the assistant and every AI workflow, and can be overridden per run. Deeper reasoning is slower and costs more per answer; use it for models, memos and audits and leave lookups on the quicker setting.
            </p>
            {status && (
              <div className="mt-3 ctl border border-line bg-elevated/60 px-3 py-2 text-[11.5px]">
                <span className={status.configured ? "text-pos" : "text-neg"}>{status.configured ? "Connected" : "Not configured"}</span>
                {status.configured && <span className="num text-muted"> · {status.provider} · {status.model} · {status.effort} reasoning</span>}
                {!status.configured && <span className="text-muted"> · {status.reason ?? "AI is not set up yet."} Your choices below are kept and apply once it is.</span>}
                {catalog?.providers?.length ? <span className="text-muted"> · providers available: {catalog.providers.join(", ")}</span> : null}
              </div>
            )}
            <div className="mt-4"><ModelPicker value={{ model: settings.model ?? prefs.model, effort: settings.effort ?? prefs.effort }} onChange={setSettings} /></div>
            <AiUsage routing={routing} onRouting={(v) => { setRouting(v); void fetch("/api/prefs", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ai: { routing: v } }) }).catch(() => undefined); }} />
          </section>
        )}

        {tab === "desk" && (
          <section className="mt-5 rise space-y-4">
            <div>
              <h2 className="text-[14px] font-semibold">Your desk</h2>
              <p className="mt-1 text-[12px] text-muted">Set up for you from your survey. Change any of it here; nothing is locked.</p>
            </div>
            <DeskSettings />
            <dl className="grid gap-3 sm:grid-cols-2">
              {[
                ["Role", ROLES[profile.role].label], ["Specialty", profile.specialty || "—"], ["Level", profile.seniority || "—"], ["Firm type", profile.firmType || "—"],
                ["Firm or school", profile.firmName || "—"], ["Own ticker", profile.firmTicker || "—"], ["Sectors", profile.sectors.join(", ") || "—"], ["Workspace", config.title],
              ].map(([k, v]) => (
                <div key={k} className="panel px-3 py-2"><dt className="text-[10.5px] uppercase tracking-wider text-muted">{k}</dt><dd className="mt-0.5 text-[12.5px]">{v}</dd></div>
              ))}
            </dl>
            <div className="panel p-3">
              <div className="text-[11px] uppercase tracking-wider text-muted">Watchlist</div>
              <div className="mt-2 flex flex-wrap gap-1.5">{config.watchlist.map((t) => <Link key={t} href={`/app/terminal?ticker=${t}`} className="num ctl border border-line px-2 py-0.5 text-[11.5px] hover:border-accent/50 hover:text-accent">{t}</Link>)}</div>
              <div className="mt-3 text-[11px] uppercase tracking-wider text-muted">Tools wired to this desk</div>
              <div className="mt-1 text-[12px] text-muted">{tools.length} total. <Link href="/app/tools" className="text-accent hover:underline">Open the gallery</Link>. Your goals note is passed to the assistant: {profile.goals ? <span className="text-fg">“{profile.goals.slice(0, 200)}”</span> : "not set"}.</div>
            </div>
            <div className="flex gap-2">
              <Link href="/app/profile" className="ctl bg-accent px-3 py-1.5 text-[12.5px] font-semibold text-accent-fg">Retake the survey</Link>
              <Link href="/app/library" className="ctl border border-line px-3 py-1.5 text-[12.5px] text-muted hover:border-accent/50 hover:text-fg">See saved work</Link>
            </div>
          </section>
        )}

        {tab === "labs" && (
          <section className="mt-5 rise space-y-4">
            <div>
              <h2 className="text-[14px] font-semibold">Labs</h2>
              <p className="mt-1 max-w-[70ch] text-[12px] text-muted">Features in beta. They are free while in beta and may change as we learn from how they are used.</p>
            </div>
            <div className="panel flex flex-wrap items-start justify-between gap-4 p-4">
              <div className="min-w-0 max-w-[62ch]">
                <div className="flex items-center gap-2 text-[13.5px] font-semibold">Edge <span className="rounded-full border border-accent/40 bg-accent-soft px-1.5 py-px text-[9.5px] font-semibold uppercase tracking-wider text-accent">Beta</span><span className="text-[11px] font-normal text-pos">On for everyone</span></div>
                <p className="mt-1 text-[12px] leading-relaxed text-muted">An alternative-data tab: satellite change and flaring at the plants and pipelines you watch, deal what-ifs drawn on the map with the counties a regulator would look at, cited answers across filings, calls and data rooms, the relationship graph with likely buyers and targets, and labeled synthetic scenarios, all in one feed of what changed, each finding with its sources and an audit trail. Up to five watches each; its AI use counts toward your plan&apos;s AI allowance.</p>
                <Link href="/app/edge" className="mt-2 inline-block text-[12px] text-accent hover:underline">Open Edge</Link>
              </div>
            </div>
            <EdgeUpgrades />
          </section>
        )}

        {tab === "data" && (
          <section className="mt-5 rise space-y-3 text-[12.5px] leading-relaxed">
            <h2 className="text-[14px] font-semibold">Data and privacy</h2>
            <p className="max-w-[80ch] text-muted">What YouBank stores for you, and where the numbers come from.</p>
            <dl className="space-y-3">
              {[
                ["Stored on your account", "Survey answers, peer groups, comps sheets, manual estimates, saved workflow runs with their inputs and sources, and your style and model preferences."],
                ["Sent to the model", "Your question, the workspace context (active ticker, open panels, your role persona), and the data the tools return. Anything you paste into a workflow field is sent with that run."],
                ["Public data", "SEC EDGAR filings and XBRL facts, SEC Form D, and public startup directories. Cached to keep the SEC rate limit happy: fundamentals for six hours, filing text for thirty days."],
                ["Market data", "Prices, market caps and 52-week ranges from Financial Modeling Prep. Consensus estimates are not licensed, so next-twelve-month figures are yours to enter and are labelled as manual."],
                ["Not advice", "Everything here is derived from public filings and may be restated by the filer. Check anything that goes into a client deliverable."],
              ].map(([k, v]) => (
                <div key={k} className="border-t border-line pt-3"><dt className="font-semibold">{k}</dt><dd className="mt-1 text-muted">{v}</dd></div>
              ))}
            </dl>
            <DownloadData />
            <DeleteAccount email={email} />
          </section>
        )}
      </div>
    </div>
  );
}
