import type { MissionTab } from "./copy.js";
import { isTelegramMiniApp } from "./telegramWebApp.js";

const PAGES = ["check", "card", "address", "alarm", "protect"] as const;
export type AppView = { view: "main" | "stats" | "tools" | (typeof PAGES)[number]; snapshot: string | null };

/** Public `?tab=` deep-link names (used by the Telegram bot's Mini App buttons) and the tab each opens. */
const DEEP_LINK_TABS: Record<string, MissionTab | "proofs"> = {
  mpp: "stream",
  stream: "stream",
  redteam: "redteam",
  qday: "qday",
  lockdown: "qday",
  firewall: "redteam",
  x402: "redteam",
  deploy: "deploy",
  vault: "stream",
  muxed: "stream",
  recovery: "stream",
  proofs: "proofs",
};
export const TAB_DEEP_LINK: Record<MissionTab, string> = { redteam: "redteam", qday: "qday", deploy: "deploy", stream: "mpp" };

/** Initial `?tab=` deep link: a lifecycle tab, or `proofs` to scroll to the Proof Ledger. */
export function readDeepLinkTab(): MissionTab | "proofs" | null {
  const tab = (new URLSearchParams(window.location.search).get("tab") ?? "").toLowerCase();
  return DEEP_LINK_TABS[tab] ?? null;
}

export function readView(): AppView {
  const params = new URLSearchParams(window.location.search);
  const stats = params.get("view") === "stats" || window.location.pathname.replace(/\/+$/, "") === "/stats";
  const snap = params.get("snapshot");
  const tools = params.get("view") === "tools" || readDeepLinkTab() !== null;
  const page = params.get("view");
  return { view: stats ? "stats" : PAGES.find((p) => p === page) ?? (tools ? "tools" : "main"), snapshot: stats && snap && /^[0-9a-f]{64}$/i.test(snap) ? snap.toLowerCase() : null };
}

/** The first page, and inside Telegram the one that knows it is there. */
export const homeHref = (): string => (isTelegramMiniApp() ? "/?tg=1" : "/");

export function writeUrl(params: Record<string, string | null>, push: boolean) {
  const url = new URL(window.location.href);
  if (url.pathname.replace(/\/+$/, "") === "/stats") url.pathname = "/";
  for (const [k, v] of Object.entries(params)) {
    if (v === null) url.searchParams.delete(k);
    else url.searchParams.set(k, v);
  }
  const next = `${url.pathname}${url.search}${url.hash}`;
  if (push) window.history.pushState(null, "", next);
  else window.history.replaceState(null, "", next);
}
