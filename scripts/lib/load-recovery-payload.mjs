import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import esbuild from "esbuild";

const ROOT = path.resolve(import.meta.dirname, "..", "..");
const nodeRequire = createRequire(import.meta.url);

/**
 * Bundles the exact offline-recovery payload module (`recovery/src/payload.ts`, the same
 * source embedded in `recovery/parsec-recovery.html`) for Node.js and loads it, so scripts
 * and tests can exercise the offline signer's byte-level logic directly.
 */
export async function loadRecoveryPayloadModule() {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "parsec-recovery-"));
  const outFile = path.join(outDir, "payload.cjs");
  try {
    await esbuild.build({
      entryPoints: [path.join(ROOT, "recovery/src/payload.ts")],
      bundle: true,
      format: "cjs",
      platform: "node",
      target: "node22",
      outfile: outFile,
      logLevel: "silent",
      nodePaths: [
        path.join(ROOT, "packages/sdk/node_modules"),
        path.join(ROOT, "apps/web/node_modules"),
      ],
    });
    return nodeRequire(outFile);
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
}
