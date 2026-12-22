import { Buffer } from "buffer";
(globalThis as unknown as { Buffer: typeof Buffer }).Buffer = Buffer;

import { TESTNET_PASSPHRASE, signAction, type Alg, type BucketName } from "./payload";

function mount() {
  const form = document.getElementById("recovery-form") as HTMLFormElement | null;
  const outEl = document.getElementById("output") as HTMLPreElement | null;
  const errEl = document.getElementById("error") as HTMLDivElement | null;
  if (!form || !outEl || !errEl) return;

  form.addEventListener("submit", (e) => {
    e.preventDefault();
    errEl.textContent = "";
    try {
      const fd = new FormData(form);
      const res = signAction({
        seedHex: String(fd.get("seed") || ""),
        alg: String(fd.get("alg") || "ml-dsa-65") as Alg,
        action: String(fd.get("action") || "withdraw") as "withdraw" | "detach",
        vaultId: String(fd.get("vault") || "").trim(),
        nonce: String(fd.get("nonce") || "0").trim(),
        recipient: String(fd.get("recipient") || "").trim(),
        tokenId: String(fd.get("token") || "").trim(),
        bucket: String(fd.get("bucket") || "ColdPq") as BucketName,
        amountStroops: String(fd.get("amount") || "0").trim(),
        pinnedWasmHash: String(fd.get("wasmHash") || "").trim(),
        networkPassphrase: String(fd.get("passphrase") || TESTNET_PASSPHRASE),
      });
      outEl.textContent = JSON.stringify(
        {
          pkHashHex: res.pkHashHex,
          publicKeyBytes: res.pkBytes,
          signatureBytes: res.sigBytes,
          payloadHashHex: res.payloadHashHex,
          signatureHex: res.sigHex,
          stellarCliCommand: res.cliCommand,
        },
        null,
        2
      );
    } catch (err) {
      errEl.textContent = err instanceof Error ? err.message : String(err);
    }
  });
}

if (typeof document !== "undefined") {
  mount();
}
