import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { build } from "esbuild";
import { describe, expect, it } from "vitest";
import * as browser from "../src/browser.js";
import * as full from "../src/index.js";

const SRC = path.resolve(import.meta.dirname, "../src");

/** Relative modules imported statically (`import ... from "./x.js"` / `export * from "./x.js"`). */
function staticImports(file: string): string[] {
  const text = fs.readFileSync(path.join(SRC, file), "utf8");
  const out: string[] = [];
  for (const m of text.matchAll(/^(?:import|export)\s[^;]*?from\s+"([^"]+)";/gms)) {
    // Type-only imports and re-exports are erased at build time.
    if (/^(?:import|export)\s+type\s/.test(m[0])) continue;
    out.push(m[1]!);
  }
  return out;
}

/** Every module reachable from `entry` through static imports, plus their bare package imports. */
function staticGraph(entry: string) {
  const seen = new Set<string>();
  const packages = new Set<string>();
  const visit = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const spec of staticImports(file)) {
      if (spec.startsWith("./")) visit(spec.replace(/^\.\//, "").replace(/\.js$/, ".ts"));
      else packages.add(spec);
    }
  };
  visit(entry);
  return { modules: seen, packages };
}

describe("@parsec/sdk/browser entry", () => {
  it("never imports @noble/post-quantum statically, so web bundles load ML-DSA on demand", () => {
    const { modules, packages } = staticGraph("browser.ts");
    expect([...packages].filter((p) => p.startsWith("@noble/post-quantum"))).toEqual([]);
    expect(modules.has("pq.ts")).toBe(false);
    expect(modules.has("policy-export.ts")).toBe(false);
    // The full Node entry still ships the synchronous signers.
    expect(staticGraph("index.ts").packages.has("@noble/post-quantum/ml-dsa.js")).toBe(true);
  });

  it("exposes every signing-free export of the full entry and lazy loaders for the rest", async () => {
    const signing = ["generatePqKeypair", "signPqAction", "verifyPqAction", "buildPolicyExport"];
    for (const name of Object.keys(full)) {
      if (name === "StellarSdk" || signing.includes(name)) continue;
      expect(browser, name).toHaveProperty(name);
    }
    for (const name of signing) expect(browser).not.toHaveProperty(name);

    const pq = await browser.loadPqSigning();
    const kp = pq.generatePqKeypair("ml-dsa-65", new Uint8Array(32).fill(7));
    const msg = new TextEncoder().encode("parsec browser entry");
    const signed = pq.signPqAction(kp.secretKey, "ml-dsa-65", msg);
    expect(pq.verifyPqAction(signed.signature, kp.publicKey, "ml-dsa-65", msg)).toBe(true);
    expect(browser.pqKeyCommitment("ml-dsa-65", kp.publicKey).pkHashHex).toBe(kp.pkHashHex);

    const { buildPolicyExport } = await browser.loadPolicyExport();
    expect(buildPolicyExport).toBe(full.buildPolicyExport);
  });

  it("loads where Node globals such as Buffer and process do not exist", async () => {
    const out = await build({
      entryPoints: [path.resolve(import.meta.dirname, "../src/browser.ts")],
      bundle: true,
      write: false,
      platform: "browser",
      format: "iife",
      globalName: "sdk",
      define: { global: "globalThis", "process.env": "{}" },
    }, 30_000);
    const page = vm.createContext({ TextEncoder, TextDecoder, URL, URLSearchParams, crypto, atob, btoa, setTimeout, clearTimeout, fetch, Headers, Request, Response, AbortController, navigator: {}, location: { href: "https://x.example/" } });
    vm.runInContext("globalThis.window = globalThis.self = globalThis", page);
    vm.runInContext(out.outputFiles[0]!.text, page);
    expect(vm.runInContext("typeof Buffer + typeof sdk.canonicalJson", page)).toBe("undefinedfunction");
  }, 30_000);
});
