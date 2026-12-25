// Writes the proof the contracts' tests check: `node fixture.mjs`, after new keys were made.
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { StellarSdk, encodeProof, encodeSubAccountAddress, hiddenLimitsInputs, hiddenLimitsRoot } from "@parsec/sdk";
import * as snarkjs from "snarkjs";

const path = (p) => fileURLToPath(new URL(p, import.meta.url));
const contract = (n) => StellarSdk.StrKey.encodeContract(Buffer.alloc(32, n));
const SHOP = contract(7);
// Five recipients, $10 a payment and $25 a day. The proof is for the third one.
const limits = {
  recipients: [contract(1), contract(2), SHOP, encodeSubAccountAddress(SHOP, 9n), contract(3)],
  perPaymentUsdE7: 100_000_000n,
  perDayUsdE7: 250_000_000n,
  salt: 123456789n,
};
const shown = { perPaymentUsdE7: 60_000_000n, perDayUsdE7: 200_000_000n };
const { proof } = await snarkjs.groth16.fullProve(hiddenLimitsInputs(limits, SHOP, shown), path("../packages/sdk/zk/limits.wasm"), path("../packages/sdk/zk/limits.zkey"));
const { a, b, c } = encodeProof(proof);
const line = (name, hex) => `pub const ${name}: &str = "${hex}";\n`;
writeFileSync(
  path("../contracts/parsec-hidden-limits/tests/fixture.rs"),
  "//! Written by `circuits/fixture.mjs`: contract 0x07.. is allowed, up to $6 a payment and $20 a day.\n\n" +
    `pub const SHOP: &str = "${SHOP}";\n` + line("ROOT", hiddenLimitsRoot(limits)) + line("A", a) + line("B", b) + line("C", c),
);
process.exit(0);
