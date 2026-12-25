/**
 * Zero-dependency Telegram Mini App bridge.
 *
 * Parsec does not load `telegram-web-app.js` from Telegram's CDN (the SPA's CSP only allows
 * same-origin scripts). This module speaks the documented Mini App event protocol directly:
 *
 * - `window.Telegram.WebApp`, when a client injected it, is used as-is;
 * - mobile and desktop clients expose `window.TelegramWebviewProxy.postEvent(type, json)`;
 * - web clients (web.telegram.org) frame the app and read `postMessage` events from it.
 *
 * Nothing here reads or sends Telegram `initData`; the Mini App is the same read-only/demo
 * Mission Control that runs in a browser.
 */

export const TELEGRAM_BG_COLOR = "#090C12";

type MiniAppEvent =
  | "web_app_ready"
  | "web_app_expand"
  | "web_app_set_header_color"
  | "web_app_set_background_color"
  | "web_app_request_safe_area"
  | "web_app_request_content_safe_area";

interface InjectedWebApp {
  ready?: () => void;
  expand?: () => void;
  setHeaderColor?: (color: string) => void;
  setBackgroundColor?: (color: string) => void;
}

interface TelegramWindow {
  Telegram?: { WebApp?: InjectedWebApp; WebView?: { receiveEvent?: (type: string, data: unknown) => void } };
  TelegramWebviewProxy?: { postEvent?: (eventType: string, eventData: string) => void };
}

const TRUSTED_PARENT_RE = /^https:\/\/(?:[a-z0-9-]+\.)*telegram\.org$/i;

const tgWindow = (): (Window & TelegramWindow) | null => (typeof window === "undefined" ? null : (window as Window & TelegramWindow));

/** Telegram passes launch parameters (`tgWebAppPlatform`, `tgWebAppVersion`, ...) in the URL hash. */
function hasLaunchParams(w: Window): boolean {
  return /(?:^#|[#&])tgWebApp[A-Za-z]+=/.test(w.location.hash || "");
}

function inIframe(w: Window): boolean {
  try {
    return w.parent !== null && w.parent !== w;
  } catch {
    return true;
  }
}

/** Origin of the framing Telegram web client, or null when the parent is not a telegram.org page. */
function trustedParentOrigin(w: Window): string | null {
  if (!inIframe(w)) return null;
  const candidates: string[] = [];
  const ancestors = (w.location as Location & { ancestorOrigins?: DOMStringList }).ancestorOrigins;
  if (ancestors && ancestors.length > 0) candidates.push(ancestors[0]!);
  try {
    if (w.document.referrer) candidates.push(new URL(w.document.referrer).origin);
  } catch {
    // Ignore an unparsable referrer.
  }
  return candidates.find((o) => TRUSTED_PARENT_RE.test(o)) ?? null;
}

/** True inside a Telegram Mini App: an injected bridge, Telegram launch params, or `?tg=1`. */
export function isTelegramMiniApp(): boolean {
  const w = tgWindow();
  if (!w) return false;
  if (w.Telegram?.WebApp || w.TelegramWebviewProxy?.postEvent) return true;
  // The address loses its launch parameters as the visitor moves around; the mark on the page stays.
  if (active || hasLaunchParams(w)) return true;
  try {
    return new URLSearchParams(w.location.search).get("tg") === "1";
  } catch {
    return false;
  }
}

/** Sends one Mini App event through whichever bridge the current client provides. Never throws. */
export function postTelegramEvent(eventType: MiniAppEvent, eventData: Record<string, unknown> = {}): boolean {
  const w = tgWindow();
  if (!w) return false;
  try {
    const proxy = w.TelegramWebviewProxy;
    if (proxy?.postEvent) {
      proxy.postEvent(eventType, JSON.stringify(eventData));
      return true;
    }
    const parentOrigin = trustedParentOrigin(w);
    if (parentOrigin) {
      w.parent.postMessage(JSON.stringify({ eventType, eventData }), parentOrigin);
      return true;
    }
  } catch {
    // A missing or closed bridge must never break the app.
  }
  return false;
}

/** Applies Telegram safe-area insets (`safe_area_changed`, `content_safe_area_changed`) as CSS variables. */
function applyInsets(prefix: "safe" | "content", data: unknown) {
  if (!data || typeof data !== "object") return;
  const root = document.documentElement;
  for (const side of ["top", "right", "bottom", "left"] as const) {
    const v = (data as Record<string, unknown>)[side];
    if (typeof v === "number" && Number.isFinite(v) && v >= 0 && v < 500) {
      root.style.setProperty(`--tg-${prefix}-area-inset-${side}`, `${v}px`);
    }
  }
}

function handleIncoming(eventType: string, eventData: unknown) {
  if (eventType === "safe_area_changed") applyInsets("safe", eventData);
  else if (eventType === "content_safe_area_changed") applyInsets("content", eventData);
}

let initialized = false;
let active = false;

/**
 * One-time Mini App setup: marks `<html data-tg="1">`, signals `ready`, expands the viewport,
 * paints Telegram's header and background in Parsec's `#090C12`, and listens for safe-area
 * insets. Idempotent; returns whether the app runs inside Telegram.
 */
export function initTelegramMiniApp(): boolean {
  if (initialized) return active;
  initialized = true;
  const w = tgWindow();
  if (!w || !isTelegramMiniApp()) return (active = false);
  active = true;

  const root = w.document.documentElement;
  root.dataset.tg = "1";
  root.style.backgroundColor = TELEGRAM_BG_COLOR;

  const injected = w.Telegram?.WebApp;
  if (injected) {
    try {
      injected.ready?.();
      injected.expand?.();
      injected.setHeaderColor?.(TELEGRAM_BG_COLOR);
      injected.setBackgroundColor?.(TELEGRAM_BG_COLOR);
    } catch {
      // Older injected bridges may not support every method.
    }
    return active;
  }

  // Native clients deliver events through Telegram.WebView.receiveEvent; keep any existing hook.
  const telegram = (w.Telegram ??= {});
  const webView = (telegram.WebView ??= {});
  const previous = webView.receiveEvent;
  webView.receiveEvent = (type: string, data: unknown) => {
    handleIncoming(type, data);
    previous?.(type, data);
  };
  // Web clients post JSON strings to the frame; accept them only from telegram.org.
  w.addEventListener("message", (ev: MessageEvent) => {
    if (!TRUSTED_PARENT_RE.test(ev.origin) || typeof ev.data !== "string") return;
    try {
      const msg = JSON.parse(ev.data) as { eventType?: unknown; eventData?: unknown };
      if (typeof msg.eventType === "string") handleIncoming(msg.eventType, msg.eventData);
    } catch {
      // Not a Telegram event.
    }
  });

  postTelegramEvent("web_app_ready");
  postTelegramEvent("web_app_expand");
  postTelegramEvent("web_app_set_header_color", { color: TELEGRAM_BG_COLOR });
  postTelegramEvent("web_app_set_background_color", { color: TELEGRAM_BG_COLOR });
  postTelegramEvent("web_app_request_safe_area");
  postTelegramEvent("web_app_request_content_safe_area");
  return active;
}
