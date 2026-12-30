// Packs the command line into one npm tarball that the web app serves as /parsec.tgz, so
// `npx -y <site>/parsec.tgz try` needs no clone, no build and no registry account.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import esbuild from "esbuild";

const ROOT = path.resolve(import.meta.dirname, "..");
const OUT = path.join(ROOT, "apps/web/dist/parsec.tgz");
const STAGE = fs.mkdtempSync(path.join(os.tmpdir(), "parsec-cli-"));
const { version } = JSON.parse(fs.readFileSync(path.join(ROOT, "packages/cli/package.json"), "utf8"));

await esbuild.build({
  entryPoints: [path.join(ROOT, "packages/cli/src/index.ts")],
  outfile: path.join(STAGE, "dist/parsec.js"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  minify: true,
  legalComments: "none",
  // Dependencies that still call require() need one inside an ES module.
  banner: { js: 'import { createRequire as __cr } from "node:module"; const require = __cr(import.meta.url);' },
});
fs.mkdirSync(path.join(STAGE, "deployments"));
for (const [from, to] of [
  ["deployments/testnet.json", "deployments/testnet.json"],
  ["LICENSE", "LICENSE"],
  ["packages/cli/README.md", "README.md"],
]) {
  fs.copyFileSync(path.join(ROOT, from), path.join(STAGE, to));
}
const manifest = {
  name: "parsec-stellar",
  version,
  description: "The spending limit and the stop button for AI agents on Stellar. `parsec try` opens a wallet on Testnet and robs it.",
  type: "module",
  license: "MIT",
  homepage: "https://parsec-treasury.onrender.com",
  repository: { type: "git", url: "git+https://github.com/bck-stack/parsec.git" },
  engines: { node: ">=20" },
  bin: { parsec: "dist/parsec.js" },
};
fs.writeFileSync(path.join(STAGE, "package.json"), JSON.stringify(manifest, null, 2));
// One command line for a shell, because npm is a .cmd file on Windows.
const packed = execFileSync("npm pack --silent", { cwd: STAGE, encoding: "utf8", shell: true }).trim();
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.copyFileSync(path.join(STAGE, packed), OUT);
console.log(`parsec.tgz: ${(fs.statSync(OUT).size / 1024).toFixed(0)} kB`);
