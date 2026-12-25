import type { ReactNode } from "react";
import { shortHash } from "../format.js";

export function Panel({ title, children, aside }: { title: string; children: ReactNode; aside?: ReactNode }) {
  return (
    <div className="space-y-4 rounded-xl border border-slate-800 bg-[#111622] p-5">
      <div className="flex items-start justify-between gap-3">
        <h2 className="text-sm font-semibold tracking-wide text-[#F4F1EA]">{title}</h2>
        {aside}
      </div>
      {children}
    </div>
  );
}

export function ErrorNote({ message }: { message: string | null }) {
  if (!message) return null;
  return (
    <div className="rounded-lg border border-[#EF4444]/40 bg-[#EF4444]/10 p-3 text-xs text-[#EF4444]">
      {message}
    </div>
  );
}

export function TxLink({ label, hash, url }: { label: string; hash: string; url: string }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
      <span className="text-slate-400">{label}</span>
      <a href={url} target="_blank" rel="noreferrer" className="mono-tabular text-[#F59E0B] underline">
        {shortHash(hash, 12, 10)}
      </a>
    </div>
  );
}
