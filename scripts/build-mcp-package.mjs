// Packs the MCP server into one npm tarball that the web app serves as /parsec-mcp.tgz, so an agent
// connects with `npx -y <site>/parsec-mcp.tgz`: no clone, no build and no registry account.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import esbuild from "esbuild";

const ROOT = path.resolve(import.meta.dirname, "..");
const OUT = path.join(ROOT, "apps/web/dist");
const STAGE = path.join(ROOT, "packages/mcp/dist/package");
const read = (file) => JSON.parse(fs.readFileSync(path.join(ROOT, file), "utf8"));
const { version } = read("packages/mcp/package.json");
const { snarkjs } = read("packages/sdk/package.json").dependencies;

fs.rmSync(STAGE, { recursive: true, force: true });
await esbuild.build({
  entryPoints: [path.join(ROOT, "packages/mcp/src/index.ts")],
  outfile: path.join(STAGE, "dist/parsec-mcp.js"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  minify: true,
  legalComments: "none",
  // Makes the proofs about hidden limits. It has a license of its own, so npm installs it beside this package.
  external: ["snarkjs"],
  // Dependencies that still call require() need one inside an ES module.
  banner: { js: 'import { createRequire as __cr } from "node:module"; const require = __cr(import.meta.url);' },
});
fs.mkdirSync(path.join(STAGE, "deployments"), { recursive: true });
fs.copyFileSync(path.join(ROOT, "deployments/testnet.json"), path.join(STAGE, "deployments/testnet.json"));
fs.copyFileSync(path.join(ROOT, "LICENSE"), path.join(STAGE, "LICENSE"));
fs.cpSync(path.join(ROOT, "packages/sdk/zk"), path.join(STAGE, "zk"), { recursive: true });
fs.writeFileSync(
  path.join(STAGE, "package.json"),
  JSON.stringify({ name: "parsec-mcp", version, type: "module", license: "MIT", bin: { "parsec-mcp": "dist/parsec-mcp.js" }, dependencies: { snarkjs } }, null, 2)
);
// One command line for a shell, because npm is a .cmd file on Windows.
const packed = execFileSync("npm pack --silent", { cwd: STAGE, encoding: "utf8", shell: true }).trim();
fs.mkdirSync(OUT, { recursive: true });
fs.renameSync(path.join(STAGE, packed), path.join(OUT, "parsec-mcp.tgz"));
console.log(`parsec-mcp.tgz: ${(fs.statSync(path.join(OUT, "parsec-mcp.tgz")).size / 1024).toFixed(0)} kB`);
