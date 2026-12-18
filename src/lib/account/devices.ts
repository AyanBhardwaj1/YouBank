/**
 * Settings → Security → Signed-in devices: where the account is signed in, in words a person recognises
 * ("Chrome on macOS"), from each session's user agent. Pure; the route is src/app/api/account/sessions.
 */

export type Device = { id: string; device: string; kind: "desktop" | "phone" | "tablet" | "app" | "unknown"; ip: string | null; signedInAt: string; expiresAt: string; current: boolean };

const BROWSERS: [RegExp, string][] = [
  [/\bEdg(?:e|A|iOS)?\//, "Edge"],
  [/\bOPR\/|\bOpera\b/, "Opera"],
  [/\bSamsungBrowser\//, "Samsung Internet"],
  [/\bFirefox\/|\bFxiOS\//, "Firefox"],
  [/\bCriOS\/|\bChrome\/|\bChromium\//, "Chrome"],
  [/\bVersion\/[\d.]+.*\bSafari\/|\bAppleWebKit\/.*\(KHTML, like Gecko\) Mobile\//, "Safari"],
];
const SYSTEMS: [RegExp, string, Device["kind"]][] = [
  [/\biPad\b/, "iPad", "tablet"],
  [/\biPhone\b/, "iPhone", "phone"],
  [/\bAndroid\b.*\bMobile\b/, "Android", "phone"],
  [/\bAndroid\b/, "Android tablet", "tablet"],
  [/\bCrOS\b/, "ChromeOS", "desktop"],
  [/\bMac OS X\b|\bMacintosh\b/, "macOS", "desktop"],
  [/\bWindows\b/, "Windows", "desktop"],
  [/\bLinux\b/, "Linux", "desktop"],
];

/** "Chrome on macOS", "Safari on iPhone", "YouBank for Excel"… and what kind of device. Pure. */
export function describeDevice(ua: string | null | undefined): { device: string; kind: Device["kind"] } {
  const s = (ua ?? "").trim();
  if (!s) return { device: "Unknown device", kind: "unknown" };
  if (/\bYouBank(?:Desktop|-desktop)\b|\bElectron\//.test(s)) return { device: "YouBank desktop app", kind: "app" };
  if (/\bYouBank(?:Office|-office)\b/.test(s)) return { device: "YouBank for Excel and PowerPoint", kind: "app" };
  if (/^(curl|python-requests|node-fetch|undici|axios|Go-http-client)\b/i.test(s) || /\bnode\b/i.test(s) && !/Mozilla/.test(s)) return { device: "A script or API client", kind: "app" };
  const browser = BROWSERS.find(([re]) => re.test(s))?.[1];
  const sys = SYSTEMS.find(([re]) => re.test(s));
  if (browser && sys) return { device: `${browser} on ${sys[1]}`, kind: sys[2] };
  if (browser) return { device: browser, kind: "unknown" };
  if (sys) return { device: `A browser on ${sys[1]}`, kind: sys[2] };
  return { device: "Unknown device", kind: "unknown" };
}

/** The session rows as the page shows them: this device first, then the most recent sign-in. Pure. */
export function toDevices(rows: { id: string; userAgent: string | null; ipAddress: string | null; createdAt: Date | string; expiresAt: Date | string }[], currentId: string | null, now = new Date()): Device[] {
  return rows
    .filter((r) => new Date(r.expiresAt).getTime() > now.getTime())
    .map((r) => ({ id: r.id, ...describeDevice(r.userAgent), ip: r.ipAddress || null, signedInAt: new Date(r.createdAt).toISOString(), expiresAt: new Date(r.expiresAt).toISOString(), current: r.id === currentId }))
    .sort((a, b) => Number(b.current) - Number(a.current) || b.signedInAt.localeCompare(a.signedInAt));
}
