import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import esbuild from "esbuild";

const root = path.resolve(import.meta.dirname, "..");
const entry = path.join(root, "recovery/src/main.ts");
const outHtml = path.join(root, "recovery/parsec-recovery.html");

const result = await esbuild.build({
  entryPoints: [entry],
  bundle: true,
  write: false,
  format: "iife",
  platform: "browser",
  target: "es2022",
  minify: true,
  nodePaths: [
    path.join(root, "packages/sdk/node_modules"),
    path.join(root, "apps/web/node_modules"),
  ],
  define: {
    global: "globalThis",
  },
  inject: [],
});

const jsCode = result.outputFiles[0].text;

const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="Content-Security-Policy" content="CSP" />
  <title>PARSEC Offline Post-Quantum Recovery</title>
  <style>
    body { margin: 0; font-family: ui-sans-serif, system-ui, sans-serif; background: #090C12; color: #F4F1EA; padding: 24px; }
    .wrap { max-width: 860px; margin: 0 auto; background: #111622; border: 1px solid #263043; border-radius: 12px; padding: 24px; }
    h1 { margin: 0 0 8px; font-size: 20px; color: #F59E0B; }
    p { margin: 0 0 18px; color: #94A3B8; font-size: 13px; }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 12px; }
    label { display: block; font-size: 12px; color: #94A3B8; }
    input, select { width: 100%; box-sizing: border-box; margin-top: 4px; padding: 8px 10px; border-radius: 6px; border: 1px solid #334155; background: #090C12; color: #F4F1EA; font-family: ui-monospace, monospace; font-size: 12px; }
    button { margin-top: 16px; background: #F59E0B; color: #090C12; border: 0; border-radius: 8px; padding: 10px 18px; font-weight: 600; cursor: pointer; }
    button.secondary { background: transparent; color: #F4F1EA; border: 1px solid #334155; }
    button:disabled { opacity: 0.45; cursor: not-allowed; }
    .actions { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; }
    pre { background: #090C12; border: 1px solid #263043; border-radius: 8px; padding: 14px; overflow-y: auto; overflow-x: hidden; white-space: pre-wrap; overflow-wrap: anywhere; word-break: break-word; font-size: 11px; color: #10B981; margin-top: 16px; max-height: 360px; }
    #error { color: #EF4444; font-size: 12px; margin-top: 10px; }
  </style>
</head>
<body>
  <div class="wrap">
    <h1>PARSEC Zero-Server Offline Recovery</h1>
    <p>Self-contained FIPS 204 ML-DSA-44/65/87 signer. Works offline via file:// with zero external scripts.</p>
    <form id="recovery-form">
      <div class="grid">
        <label>32-Byte Hex Seed <input name="seed" required placeholder="64 hex characters" autocomplete="off" /></label>
        <label>Algorithm
          <select name="alg">
            <option value="ml-dsa-65" selected>ML-DSA-65 (NIST Cat 3)</option>
            <option value="ml-dsa-44">ML-DSA-44 (NIST Cat 2)</option>
            <option value="ml-dsa-87">ML-DSA-87 (NIST Cat 5)</option>
          </select>
        </label>
        <label>Action
          <select name="action">
            <option value="withdraw" selected>pq_withdraw</option>
            <option value="detach">pq_detach_from_fleet</option>
          </select>
        </label>
        <label>Vault Contract (C...) <input name="vault" required placeholder="C..." /></label>
        <label>Nonce <input name="nonce" required value="0" /></label>
        <label>Recipient (G.../C.../W...) <input name="recipient" placeholder="G... or W..." /></label>
        <label>Token SAC (C...) <input name="token" value="CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC" /></label>
        <label>Bucket
          <select name="bucket">
            <option value="ColdPq" selected>ColdPq</option>
            <option value="TaxReserve">TaxReserve</option>
            <option value="AgentHot">AgentHot</option>
          </select>
        </label>
        <label>Amount (stroops) <input name="amount" value="10000000" /></label>
        <label>Pinned WASM Hash (for detach) <input name="wasmHash" placeholder="64 hex chars" /></label>
        <label>Network Passphrase <input name="passphrase" value="Test SDF Network ; September 2015" /></label>
      </div>
      <div class="actions">
        <button type="submit">Sign Offline with ML-DSA</button>
        <button type="button" id="copy-cli" class="secondary" disabled>Copy</button>
      </div>
      <div id="error"></div>
    </form>
    <pre id="output">Signature output and stellar CLI command will appear here.</pre>
  </div>
  <script>${jsCode}</script>
</body>
</html>
`;

// The page loads nothing, also when it is opened from a disk.
const pinned = (tag) => `'sha256-${createHash("sha256").update(html.split(`<${tag}>`)[1].split(`</${tag}>`)[0]).digest("base64")}'`;
const page = html.replace('content="CSP"', `content="default-src 'none'; script-src ${pinned("script")}; style-src ${pinned("style")}; base-uri 'none'; form-action 'none'"`);

fs.writeFileSync(outHtml, page, "utf8");
console.log(`Built ${outHtml} (${Buffer.byteLength(page, "utf8")} bytes)`);
