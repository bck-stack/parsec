import { STELLAR_TESTNET } from "@parsec/sdk/browser";

const NETWORK = STELLAR_TESTNET.networkPassphrase;
/** Only an owner whose account is signed for by a wallet needs it. */
const extension = () => import("@stellar/freighter-api");

/** The extension reports refusals as `{ code, message }` next to an empty result. */
function check<T extends { error?: { message?: string } }>(r: T): T {
  if (r.error) throw new Error(r.error.message ?? "The wallet refused the request");
  return r;
}

/** Signs one Soroban authorization (a base64 `HashIdPreimage`) as `address`, in the wallet's own window. */
export async function signWithWallet(preimageXdr: string, address: string): Promise<Uint8Array> {
  const wallet = await extension();
  if (!(await wallet.isConnected()).isConnected) throw new Error("No Stellar wallet answers in this browser. Open this page where Varial (Freighter) is installed and unlocked.");
  const chosen = check(await wallet.requestAccess()).address;
  const short = (a: string) => `${a.slice(0, 6)}...${a.slice(-4)}`;
  if (chosen !== address) throw new Error(`The wallet is on account ${short(chosen)}. Select ${short(address)}, the owner of this account, and try again.`);
  if (check(await wallet.getNetworkDetails()).networkPassphrase !== NETWORK) throw new Error("The wallet is on another network. Switch it to Testnet and try again.");
  const { signedAuthEntry } = check(await wallet.signAuthEntry(preimageXdr, { address, networkPassphrase: NETWORK }));
  if (!signedAuthEntry) throw new Error("The wallet returned no signature");
  return Uint8Array.from(atob(signedAuthEntry), (c) => c.charCodeAt(0));
}
