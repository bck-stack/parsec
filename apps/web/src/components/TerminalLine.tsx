import { useState } from "react";
import { copyText } from "../format.js";

/** The one command that opens a wallet on Testnet and robs it, for whoever trusts a terminal more than a page. */
export function TerminalLine() {
  const [copied, setCopied] = useState(false);
  const command = `npx -y ${window.location.origin}/parsec.tgz try`;
  const copy = async () => {
    if (!(await copyText(command))) return;
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2 px-1 text-sm text-slate-300" data-testid="terminal-line">
      <span>Rather rob a wallet from your terminal? Half a minute, no account:</span>
      <code className="mono-tabular min-w-0 break-all rounded-md border border-slate-800 bg-[#0D111A] px-2.5 py-1.5 text-xs text-[#F4F1EA]">{command}</code>
      <button type="button" onClick={() => void copy()} className="font-medium text-[#F59E0B] underline">
        {copied ? "Copied" : "Copy"}
      </button>
    </div>
  );
}
