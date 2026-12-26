import { Buffer } from "buffer";
(globalThis as unknown as { Buffer: typeof Buffer }).Buffer = Buffer;

import { TESTNET_PASSPHRASE, signAction, validVaultParam, type Alg, type BucketName } from "./payload";

async function copyText(text: string): Promise<boolean> {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to legacy execCommand for file:// origins.
    }
  }
  const area = document.createElement("textarea");
  area.value = text;
  area.setAttribute("readonly", "");
  area.style.position = "fixed";
  area.style.opacity = "0";
  document.body.appendChild(area);
  area.select();
  const ok = document.execCommand?.("copy") ?? false;
  document.body.removeChild(area);
  return ok;
}

function mount() {
  const form = document.getElementById("recovery-form") as HTMLFormElement | null;
  const outEl = document.getElementById("output") as HTMLPreElement | null;
  const errEl = document.getElementById("error") as HTMLDivElement | null;
  const copyBtn = document.getElementById("copy-cli") as HTMLButtonElement | null;
  if (!form || !outEl || !errEl) return;

  const prefill = validVaultParam(window.location.search);
  const vaultInput = form.elements.namedItem("vault") as HTMLInputElement | null;
  if (prefill && vaultInput) {
    vaultInput.value = prefill;
  }

  let lastCliCommand = "";

  if (copyBtn) {
    copyBtn.addEventListener("click", () => {
      if (!lastCliCommand) return;
      void copyText(lastCliCommand).then((ok) => {
        copyBtn.textContent = ok ? "Copied" : "Copy failed";
        setTimeout(() => {
          copyBtn.textContent = "Copy";
        }, 1500);
      });
    });
  }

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
      lastCliCommand = res.cliCommand;
      if (copyBtn) {
        copyBtn.disabled = false;
        copyBtn.textContent = "Copy";
      }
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
      lastCliCommand = "";
      if (copyBtn) copyBtn.disabled = true;
      errEl.textContent = err instanceof Error ? err.message : String(err);
    }
  });
}

if (typeof document !== "undefined") {
  mount();
}
