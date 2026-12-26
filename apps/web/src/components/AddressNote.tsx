import { useEffect, useState } from "react";

/** What agents of other owners met at an address, for whoever is about to approve it. It never blocks anything. */
export function AddressNote({ address }: { address: string | undefined }) {
  const [note, setNote] = useState<string | null>(null);
  useEffect(() => {
    setNote(null);
    if (!address || !/^[GC][A-Z2-7]{55}$/.test(address)) return;
    let alive = true;
    void fetch(`/api/warnings/${address}`)
      .then((r) => (r.ok ? (r.json() as Promise<{ message: string | null }>) : null))
      .then((d) => alive && setNote(d?.message ?? null))
      .catch(() => undefined); // Without an answer the page says nothing about the address.
    return () => {
      alive = false;
    };
  }, [address]);
  if (!note) return null;
  return (
    <p className="mt-2 w-full rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-1.5 text-xs text-amber-200" data-testid="address-note">
      {note}
    </p>
  );
}
