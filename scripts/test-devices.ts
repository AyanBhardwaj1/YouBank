/**
 * Settings → Security → Signed-in devices (src/lib/account/devices.ts): user agents in words, and the list's
 * order. No network, no database.
 *   pnpm exec tsx scripts/test-devices.ts
 */
import { describeDevice, toDevices } from "@/lib/account/devices";

let pass = 0, fail = 0;
const ok = (label: string, cond: boolean, detail?: unknown) => { if (cond) { pass++; console.log(`  ok   ${label}`); } else { fail++; console.log(`  FAIL ${label}`, detail ?? ""); } };

const UA = {
  chromeMac: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  safariMac: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15",
  safariIphone: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1",
  chromeIphone: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1",
  ipad: "Mozilla/5.0 (iPad; CPU OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1",
  edgeWin: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.2903.70",
  firefoxLinux: "Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0",
  androidPhone: "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
  androidTablet: "Mozilla/5.0 (Linux; Android 14; SM-X710) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  samsung: "Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/26.0 Chrome/122.0.0.0 Mobile Safari/537.36",
  opera: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 OPR/115.0.0.0",
  chromebook: "Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  electron: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) YouBankDesktop/1.2.0 Chrome/130.0.0.0 Electron/33.0.0 Safari/537.36",
  curl: "curl/8.5.0",
  node: "node",
};

const d = (ua: string | null) => describeDevice(ua).device;
ok("Chrome on macOS", d(UA.chromeMac) === "Chrome on macOS" && describeDevice(UA.chromeMac).kind === "desktop", d(UA.chromeMac));
ok("Safari on macOS (Chrome's 'Safari' token does not fool it)", d(UA.safariMac) === "Safari on macOS", d(UA.safariMac));
ok("Safari on iPhone, a phone", d(UA.safariIphone) === "Safari on iPhone" && describeDevice(UA.safariIphone).kind === "phone", d(UA.safariIphone));
ok("Chrome on iPhone (CriOS)", d(UA.chromeIphone) === "Chrome on iPhone", d(UA.chromeIphone));
ok("an iPad is a tablet, not a Mac", d(UA.ipad) === "Safari on iPad" && describeDevice(UA.ipad).kind === "tablet", d(UA.ipad));
ok("Edge on Windows (not Chrome)", d(UA.edgeWin) === "Edge on Windows", d(UA.edgeWin));
ok("Opera on Windows (not Chrome)", d(UA.opera) === "Opera on Windows", d(UA.opera));
ok("Firefox on Linux", d(UA.firefoxLinux) === "Firefox on Linux", d(UA.firefoxLinux));
ok("an Android phone and an Android tablet", d(UA.androidPhone) === "Chrome on Android" && describeDevice(UA.androidPhone).kind === "phone" && d(UA.androidTablet) === "Chrome on Android tablet" && describeDevice(UA.androidTablet).kind === "tablet");
ok("Samsung Internet (not Chrome)", d(UA.samsung) === "Samsung Internet on Android", d(UA.samsung));
ok("a Chromebook is ChromeOS, not Linux", d(UA.chromebook) === "Chrome on ChromeOS", d(UA.chromebook));
ok("the desktop app is named as such", d(UA.electron) === "YouBank desktop app" && describeDevice(UA.electron).kind === "app");
ok("scripts and API clients are named as such", d(UA.curl) === "A script or API client" && d(UA.node) === "A script or API client");
ok("no user agent is an unknown device", d(null) === "Unknown device" && d("") === "Unknown device" && d("   ") === "Unknown device");
ok("something odd still reads as words", d("SomethingElse/1.0") === "Unknown device");

const now = new Date("2026-12-18T12:00:00Z");
const rows = [
  { id: "a", userAgent: UA.safariIphone, ipAddress: "203.0.113.4", createdAt: new Date("2026-12-10T09:00:00Z"), expiresAt: new Date("2026-12-25T00:00:00Z") },
  { id: "b", userAgent: UA.chromeMac, ipAddress: "", createdAt: "2026-12-17T09:00:00Z", expiresAt: "2026-12-30T00:00:00Z" },
  { id: "c", userAgent: UA.edgeWin, ipAddress: "198.51.100.7", createdAt: "2026-12-18T08:00:00Z", expiresAt: "2026-12-31T00:00:00Z" },
  { id: "old", userAgent: UA.firefoxLinux, ipAddress: null, createdAt: "2026-11-01T00:00:00Z", expiresAt: "2026-12-01T00:00:00Z" },
];
const list = toDevices(rows, "b", now);
ok("this device comes first, then the most recent sign-in", list.map((x) => x.id).join() === "b,c,a", list.map((x) => x.id));
ok("exactly one is marked as this device", list.filter((x) => x.current).length === 1 && list[0].current);
ok("expired sessions are left out", !list.some((x) => x.id === "old"));
ok("an empty address shows as none; dates are ISO", list[0].ip === null && list[1].ip === "198.51.100.7" && list[2].signedInAt === "2026-12-10T09:00:00.000Z");
ok("no session token or user agent string reaches the page", list.every((x) => !("token" in x) && !("userAgent" in x)));
ok("with no current session (the development sign-in) none is marked", toDevices(rows, null, now).every((x) => !x.current));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
