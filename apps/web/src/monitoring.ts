/**
 * Sends what goes wrong in the browser to the app's own API (`POST /api/client-errors`): uncaught
 * errors, unhandled rejections, console errors, files that fail to load and blocked content. Only
 * the message, the stack and the page path are sent, at most 10 per page load.
 */
const MAX_PER_PAGE = 10;

export function installErrorReporting(send: (body: string) => void = post): void {
  let sent = 0;
  const seen = new Set<string>();
  const report = (source: string, value: unknown) => {
    const error = value instanceof Error ? value : null;
    const message = error?.message || (typeof value === "string" ? value : "");
    // Errors thrown by the visitor's browser extensions are not this app's.
    if (!message || seen.has(message) || sent >= MAX_PER_PAGE || error?.stack?.includes("-extension://")) return;
    seen.add(message);
    sent++;
    send(JSON.stringify({ source, message, name: error?.name, stack: error?.stack, page: location.pathname }));
  };

  window.addEventListener(
    "error",
    (e) => {
      const el = e.target;
      if (el instanceof HTMLElement) {
        report("load", `Failed to load ${el.getAttribute("src") ?? el.getAttribute("href") ?? el.tagName}`);
      } else {
        report("error", e.error ?? e.message);
      }
    },
    true
  );
  window.addEventListener("unhandledrejection", (e) => report("rejection", e.reason instanceof Error ? e.reason : String(e.reason)));
  document.addEventListener("securitypolicyviolation", (e) => report("csp", `Blocked by ${e.effectiveDirective}: ${e.blockedURI}`));
  const print = console.error.bind(console);
  console.error = (...args: unknown[]) => {
    print(...args);
    report("console", args.find((a) => a instanceof Error) ?? args.map(String).join(" "));
  };
}

function post(body: string): void {
  void fetch("/api/client-errors", { method: "POST", headers: { "content-type": "application/json" }, body, keepalive: true }).catch(() => undefined);
}
