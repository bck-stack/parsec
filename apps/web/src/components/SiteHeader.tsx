import type { UiMode } from "../copy.js";
import { type AppView, homeHref } from "../view.js";

function ModeToggle({ mode, onChange }: { mode: UiMode; onChange: (m: UiMode) => void }) {
  return (
    <div role="radiogroup" aria-label="Display mode" className="flex shrink-0 rounded-md border border-slate-700 bg-[#090C12] p-0.5">
      {(["plain", "technical"] as const).map((m) => (
        <button
          key={m}
          type="button"
          role="radio"
          aria-checked={mode === m}
          data-testid={`mode-${m}`}
          onClick={() => onChange(m)}
          className={`whitespace-nowrap rounded px-2.5 py-1 text-xs font-medium ${
            mode === m ? "bg-[#F59E0B] text-[#090C12]" : "text-slate-300 hover:text-[#F4F1EA]"
          }`}
        >
          {m === "plain" ? "Plain" : "Technical"}
        </button>
      ))}
    </div>
  );
}

/** Name, words of the page (plain or technical), and the two larger views. */
export function SiteHeader({ mode, onMode, view, onOpen, inTelegram }: { mode: UiMode; onMode: (m: UiMode) => void; view: AppView["view"]; onOpen: (view: AppView["view"]) => void; inTelegram: boolean }) {
  return (
  <header className="parsec-header border-b border-slate-800/80 bg-[#0D111A]" data-testid="app-header">
    <div
      className={`mx-auto flex max-w-7xl flex-wrap items-center justify-between px-4 sm:px-6 ${
        inTelegram ? "gap-2 py-2.5" : "gap-3 py-3.5"
      }`}
    >
      <a href={homeHref()} aria-label="Parsec, first page" className="flex min-w-0 items-center gap-3" data-testid="header-home">
        <img src="/favicon.svg" alt="" width={32} height={32} className="shrink-0" />
        <div className="min-w-0">
          <div className="flex items-center gap-2.5">
            <span className="text-lg font-semibold tracking-[0.12em] sm:tracking-[0.2em]">PARSEC</span>
            <span className="whitespace-nowrap rounded-full border border-slate-700 px-2 py-0.5 text-xs text-slate-300">Testnet</span>
          </div>
        </div>
      </a>
      <nav
        aria-label="Header"
        data-testid="header-nav"
        className="flex shrink-0 items-center gap-2 text-xs"
      >
        <ModeToggle mode={mode} onChange={onMode} />
        <button
          type="button"
          data-testid="open-live-stats"
          aria-pressed={view === "stats"}
          onClick={() => onOpen(view === "stats" ? "main" : "stats")}
          className={`whitespace-nowrap rounded-md border px-2.5 py-1.5 font-medium max-sm:hidden ${
            view === "stats"
              ? "border-slate-500 bg-slate-800 text-[#F4F1EA]"
              : "border-slate-700 text-slate-300 hover:text-[#F4F1EA]"
          }`}
        >
          Live Stats
        </button>
        <button
          type="button"
          aria-pressed={view === "tools"}
          onClick={() => onOpen(view === "tools" ? "main" : "tools")}
          className={`whitespace-nowrap rounded-md border px-2.5 py-1.5 font-medium max-sm:hidden ${
            view === "tools"
              ? "border-slate-500 bg-slate-800 text-[#F4F1EA]"
              : "border-slate-700 text-slate-300 hover:text-[#F4F1EA]"
          }`}
        >
          All tools
        </button>
      </nav>
    </div>
  </header>
  );
}
