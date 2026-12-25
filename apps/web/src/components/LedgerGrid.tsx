import { Fragment, useMemo, type CSSProperties } from "react";
import { txUrl } from "../format.js";

/** One answer of a vault: a payment, or a refusal. A refusal has a transaction only when it reached the ledger. */
export interface FleetMark {
  ledger: number;
  paid: boolean;
  txHash: string | null;
}

export interface FleetOrderMark {
  type: "freeze" | "unfreeze";
  ledger: number;
  txHash: string;
}

/** Fewer columns than this leave room for what has not happened yet. */
export const MIN_COLUMNS = 14;

/** First ledger and number of columns that hold every mark and every order. */
export function gridSpan(rows: ReadonlyArray<{ marks: readonly FleetMark[] }>, orders: readonly FleetOrderMark[]): { first: number; count: number } | null {
  const ledgers = rows.flatMap((r) => r.marks.map((m) => m.ledger));
  if (ledgers.length === 0) return null;
  ledgers.push(...orders.map((o) => o.ledger));
  const first = Math.min(...ledgers);
  return { first, count: Math.max(MIN_COLUMNS, Math.max(...ledgers) - first + 1) };
}

/**
 * Wallets are rows, ledgers are columns, a filled cell is a payment. The order is one line across every
 * row. It stands at the start of its ledger, or at the end when that ledger also holds payments that came
 * first. A payment right of that line would be a failed stop.
 */
export function LedgerGrid({
  rows,
  orders,
  upTo,
  label,
}: {
  rows: ReadonlyArray<{ name: string; marks: readonly FleetMark[]; result: string; refused: boolean }>;
  orders: readonly FleetOrderMark[];
  /** Last ledger to show, for a replay. */
  upTo?: number;
  label: string;
}) {
  const span = useMemo(() => gridSpan(rows, orders), [rows, orders]);
  const first = span?.first ?? 0;
  const count = span?.count ?? MIN_COLUMNS;
  /** The line sits on the right edge of this grid column; column 1 holds the names. */
  const columnOf = (o: FleetOrderMark) => o.ledger - first + (rows.some((r) => r.marks.some((m) => m.paid && m.ledger === o.ledger)) ? 2 : 1);
  const lines = span ? orders.filter((o) => upTo === undefined || o.ledger <= upTo) : [];
  const style = { gridTemplateColumns: `max-content repeat(${count}, minmax(0, 1fr)) max-content`, gridTemplateRows: `auto repeat(${rows.length}, auto) auto` };
  const place = (row: number, column: number): CSSProperties => ({ gridRow: row, gridColumn: column });

  return (
    <div className="relative grid" style={style} role="group" aria-label={label} data-testid="ledger-grid">
      <div className="h-7" style={place(1, 1)} />
      {rows.map((row, r) => {
        // A wallet can pay and be refused in the ledger of the order: the payment is what the cell shows.
        const byLedger = new Map([...row.marks].sort((a, b) => Number(a.paid) - Number(b.paid)).map((m) => [m.ledger, m]));
        return [
          <div key={`${row.name}-name`} className="flex items-center whitespace-nowrap pr-2 text-xs text-slate-400 sm:pr-4 sm:text-sm" style={place(r + 2, 1)}>
            {row.name.startsWith("Wallet ") ? (
              <>
                <span className="hidden sm:inline">Wallet&nbsp;</span>
                {row.name.slice(7)}
              </>
            ) : (
              row.name
            )}
          </div>,
          ...Array.from({ length: count }, (_, c) => {
            const ledger = first + c;
            const mark = span && (upTo === undefined || ledger <= upTo) ? byLedger.get(ledger) : undefined;
            const cell = `block h-full w-full rounded-[3px] ${mark ? (mark.paid ? "ledger-cell bg-[#10B981]" : "ledger-cell border border-[#EF4444]/70 bg-[#EF4444]/10") : "bg-slate-800/40"}`;
            const title = mark ? `${row.name}, ledger ${ledger.toLocaleString("en-US")}: ${mark.paid ? "paid" : "refused by the wallet"}` : undefined;
            return (
              <div key={`${row.name}-${c}`} className="h-6 min-w-0 p-px sm:h-8 sm:p-[2px]" style={place(r + 2, c + 2)}>
                {mark?.txHash ? (
                  <a className={`${cell} hover:brightness-125`} href={txUrl(mark.txHash)} target="_blank" rel="noreferrer" title={title} aria-label={title} tabIndex={-1} data-testid={mark.paid ? "mark-paid" : "mark-refused"} />
                ) : (
                  <span className={cell} title={title} data-testid={mark ? "mark-refused" : undefined} />
                )}
              </div>
            );
          }),
          <div
            key={`${row.name}-result`}
            className={`mono-tabular flex items-center whitespace-nowrap pl-2 text-xs sm:min-w-28 sm:pl-4 sm:text-sm ${row.refused ? "text-[#F87171]" : "text-slate-300"}`}
            style={place(r + 2, count + 2)}
            data-testid="fleet-agent"
          >
            {row.result}
          </div>,
        ];
      })}
      {lines.map((o, i) => {
        const column = columnOf(o);
        const freeze = o.type === "freeze";
        const color = freeze ? "#EF4444" : "#10B981";
        return (
          <Fragment key={o.txHash}>
            <div
              className="signature-line pointer-events-none z-10 w-[3px] justify-self-end rounded-full sm:w-1"
              style={{ gridRow: `1 / ${rows.length + 2}`, gridColumn: column, backgroundColor: color, boxShadow: `0 0 24px ${color}`, transform: "translateX(50%)" }}
              data-testid="signature-line"
            />
            <a
              className="signature-flag z-10 self-start justify-self-end whitespace-nowrap pr-2 text-xs font-semibold underline-offset-4 hover:underline sm:pr-3 sm:text-sm"
              style={{ gridRow: 1, gridColumn: `1 / ${column + 1}`, color: freeze ? "#F87171" : "#34D399" }}
              href={txUrl(o.txHash)}
              target="_blank"
              rel="noreferrer"
              data-testid="signature-flag"
            >
              {freeze ? "One signature" : "Released"}
            </a>
            {freeze && i === lines.length - 1 && column < count + 1 && (
              <span className="signature-flag self-start whitespace-nowrap pl-2 text-xs text-slate-400 sm:pl-3 sm:text-sm" style={{ gridRow: 1, gridColumn: `${column + 1} / -1` }}>
                every request refused
              </span>
            )}
          </Fragment>
        );
      })}
      <div className="mono-tabular flex justify-between pt-1.5 text-[11px] text-slate-500" style={{ gridRow: rows.length + 2, gridColumn: `2 / ${count + 2}` }}>
        <span>{span ? `ledger ${first.toLocaleString("en-US")}` : "Stellar ledgers"}</span>
        <span>one every 5 seconds</span>
      </div>
    </div>
  );
}
