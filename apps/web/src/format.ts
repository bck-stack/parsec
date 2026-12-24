export const EXPLORER = "https://stellar.expert/explorer/testnet";

export const txUrl = (hash: string) => `${EXPLORER}/tx/${hash}`;

export function formatXlm(stroops: string | number | bigint | undefined | null, digits = 4): string {
  if (stroops === undefined || stroops === null || stroops === "") return (0).toFixed(digits);
  const val = Number(stroops) / 1e7;
  return val.toFixed(digits);
}

export function formatInt(n: number | string | bigint | undefined | null): string {
  if (n === undefined || n === null || n === "") return "0";
  return Number(n).toLocaleString("en-US");
}

export function shortHash(val: string | undefined | null, head = 8, tail = 6): string {
  if (!val) return "-";
  if (val.length <= head + tail + 3) return val;
  return `${val.slice(0, head)}...${val.slice(-tail)}`;
}

export function contractUrl(id: string): string {
  return `${EXPLORER}/contract/${id}`;
}

export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}
