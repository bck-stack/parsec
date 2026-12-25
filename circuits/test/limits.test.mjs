import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { StellarSdk, encodeSubAccountAddress, hiddenLimitsInputs, hiddenLimitsRoot, limitsToShow, newLimitsSalt } from "@parsec/sdk";
import * as snarkjs from "snarkjs";

const path = (p) => fileURLToPath(new URL(p, import.meta.url));
const wasm = path("../../packages/sdk/zk/limits.wasm");
const zkey = path("../../packages/sdk/zk/limits.zkey");
const key = JSON.parse(readFileSync(path("../verification-key.json"), "utf8"));
const contract = (n) => StellarSdk.StrKey.encodeContract(Buffer.alloc(32, n));
const usd = (n) => BigInt(n) * 10_000_000n;
const [SHOP, OTHER, STRANGER] = [7, 8, 9].map(contract);
const limits = { recipients: [OTHER, encodeSubAccountAddress(SHOP, 9n), SHOP], perPaymentUsdE7: usd(10), perDayUsdE7: usd(25), salt: newLimitsSalt() };
const shown = { perPaymentUsdE7: usd(6), perDayUsdE7: usd(20) };
const refused = (input) => assert.rejects(snarkjs.wtns.calculate(input, wasm, { type: "mem" }), /Assert Failed/);
after(() => globalThis.curve_bn128?.terminate());

test("a proof is good for its own root, recipient and amounts only", async () => {
  for (const to of limits.recipients) {
    const { proof, publicSignals } = await snarkjs.groth16.fullProve(hiddenLimitsInputs(limits, to, shown), wasm, zkey);
    assert.equal(publicSignals.length, 4);
    assert.equal(BigInt(publicSignals[0]).toString(16).padStart(64, "0"), hiddenLimitsRoot(limits));
    assert.equal(await snarkjs.groth16.verify(key, publicSignals, proof), true);
    for (let i = 0; i < 4; i++) {
      const other = publicSignals.with(i, String(BigInt(publicSignals[i]) + 1n));
      assert.equal(await snarkjs.groth16.verify(key, other, proof), false, `public input ${i}`);
    }
  }
});

test("exactly the limits can be shown, and nothing above them", async () => {
  const all = hiddenLimitsInputs(limits, SHOP, { perPaymentUsdE7: usd(10), perDayUsdE7: usd(25) });
  await snarkjs.wtns.calculate(all, wasm, { type: "mem" });
  await refused({ ...all, perPayment: String(usd(10) + 1n) });
  await refused({ ...all, perDay: String(usd(25) + 1n) });
  assert.throws(() => hiddenLimitsInputs(limits, SHOP, { perPaymentUsdE7: usd(11), perDayUsdE7: usd(25) }), /above the hidden limits/);
});

test("other limits, another list or another salt do not fit the root", async () => {
  const good = hiddenLimitsInputs(limits, SHOP, shown);
  await refused({ ...good, perPaymentMax: String(usd(1000)) });
  await refused({ ...good, salt: String(BigInt(good.salt) + 1n) });
  await refused({ ...good, siblings: good.siblings.with(0, "1") });
  await refused({ ...good, right: good.right.with(0, "2") });
  // The same sum out of another pair: one unit of 2^64 moved from the daily limit to the payment.
  await refused({ ...good, perPaymentMax: String(usd(10) + (1n << 64n)), perDayMax: String(usd(25) - 1n) });
});

test("a recipient that is not on the list, and an empty place on it, cannot be shown", async () => {
  assert.throws(() => hiddenLimitsInputs(limits, STRANGER, shown), /not on the hidden list/);
  const good = hiddenLimitsInputs(limits, SHOP, shown);
  const stranger = hiddenLimitsInputs({ ...limits, recipients: [STRANGER] }, STRANGER, shown);
  await refused({ ...good, recipient: stranger.recipient });
});

test("what is shown for a payment says little about the limits", () => {
  assert.deepEqual(limitsToShow(limits, 12_345_678n, 0n), { perPaymentUsdE7: 14_000_000n, perDayUsdE7: 62_000_000n });
  assert.deepEqual(limitsToShow(limits, usd(10), usd(15)), { perPaymentUsdE7: usd(10), perDayUsdE7: usd(25) });
  assert.throws(() => limitsToShow(limits, usd(10) + 1n, 0n), /per payment/);
  assert.throws(() => limitsToShow(limits, usd(10), usd(16)), /per day/);
});
