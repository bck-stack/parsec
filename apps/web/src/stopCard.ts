import { hash } from "@stellar/stellar-sdk";
import { bytesToHex, hexToBytes } from "@parsec/sdk/browser";

/** SHA-256 of the secret: the only part of a card that anybody else sees before it is used. */
export const cardHash = (secretHex: string) => bytesToHex(new Uint8Array(hash(hexToBytes(secretHex) as Buffer)));

export const newCardSecret = () => bytesToHex(crypto.getRandomValues(new Uint8Array(32)));

/** What the QR code holds. The secret stands behind `#`, which browsers do not send to the server. */
export const stopUrl = (owner: string, secretHex: string) => `${window.location.origin}/?stop=${owner}#${secretHex}`;

/** The same stop without this site. */
export const stopCommand = (stopCardId: string, owner: string, secretHex: string) =>
  `stellar contract invoke --network testnet --source <any funded account> --id ${stopCardId} -- stop --owner ${owner} --secret ${secretHex}`;

/** The owner and the secret of a card that somebody opened; null on any other address. */
export function openedCard(url = window.location): { owner: string; secretHex: string } | null {
  const owner = new URLSearchParams(url.search).get("stop") ?? "";
  const secretHex = url.hash.slice(1);
  return owner ? { owner, secretHex } : null;
}

export interface CardState {
  stopCardId: string;
  card: { hashHex: string; stoppedAt: number | null } | null;
}

export async function readCard(owner: string): Promise<CardState> {
  const res = await fetch(`/api/stop-cards/${owner}`);
  const body = (await res.json()) as CardState & { error?: string };
  if (!res.ok) throw new Error(body.error ?? `The card could not be read (HTTP ${res.status})`);
  return body;
}

export async function stopWithCard(owner: string, secretHex: string): Promise<{ explorerUrl?: string; txHash?: string; already: boolean }> {
  const res = await fetch(`/api/stop-cards/${owner}/stop`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ secretHex }) });
  const body = (await res.json()) as { explorerUrl?: string; txHash?: string; already: boolean; error?: string };
  if (!res.ok) throw new Error(body.error ?? `The stop did not go through (HTTP ${res.status})`);
  return body;
}
