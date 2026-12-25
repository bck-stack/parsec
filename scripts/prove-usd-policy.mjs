// Proof #24: dollar limits for an agent on a smart account that is not Parsec's.
//
//   1. An account from OpenZeppelin's own example attaches `parsec-usd-policy` to its agent's rule:
//      $0.05 per payment, $0.50 per day, one payee, swaps on Soroswap at no less than 99% of the price
//      that two of three oracles agree on.
//   2. The agent pays, and is refused above the limit.
//   3. The agent swaps XLM for USDC in the real Soroswap pool, and is refused when it would accept
//      less than the XLM is worth.
//
// Writes `proofs.usdPolicy` to deployments/testnet.json.
//
// Usage: node scripts/prove-usd-policy.mjs
import { StellarSdk, usdTermsScVal } from "../packages/sdk/dist/index.js";
import { address, i128, openKit, run, saveProof } from "./lib/proof-kit.mjs";

const { nativeToScVal, scValToNative, xdr } = StellarSdk;
/** Soroswap on Testnet. */
const ROUTER = "CCJUD55AG6W5HAI5LRVNKAE5WDP5XGZBUDS5WNTIVDU7O264UZZE7BRD";
const PER_PAYMENT_CAP = 8;
const BAD_SWAP_PRICE = 11;
const SMALL = 100_000n;
/** 0.2 XLM, about two cents. */
const SWAP = 2_000_000n;
const XLM_ASSET = xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Other"), xdr.ScVal.scvSymbol("XLM")]);

run(async () => {
  const kit = await openKit();
  const { usdPolicyId, priceGuardId, usdcSacId, xlmSacId } = kit.deploy.contracts;
  const view = async (contract, fn, args) => scValToNative((await kit.server.simulateTransaction(await kit.build(kit.call(contract, fn, args)))).result.retval);
  const terms = {
    priceGuard: priceGuardId,
    tokens: [
      { tokenId: xlmSacId, symbol: "XLM" },
      { tokenId: usdcSacId, symbol: "USDC" },
    ],
    limits: { recipients: [kit.merchant], perPaymentUsdE7: 500_000n, perDayUsdE7: 5_000_000n },
    swapRouter: ROUTER,
    maxSwapLossBps: 100,
  };
  const account = await kit.openZeppelinAccount([[usdPolicyId, usdTermsScVal(terms)]], { anyCall: true });
  console.log(`OpenZeppelin account ${account.contractId}: ${account.txHash}`);

  const paid = await account.pay(account.payment(SMALL));
  const overLimit = await account.refused(usdPolicyId, PER_PAYMENT_CAP, "UsdPolicyError::PerPaymentCapExceeded", account.payment(20_000_000n));
  console.log(`Paid ${paid}, over the limit ${overLimit.txHash}`);

  const pathOf = nativeToScVal([address(xlmSacId), address(usdcSacId)]);
  const [, offered] = await view(ROUTER, "router_get_amounts_out", [i128(SWAP), pathOf]);
  const pair = String(await view(ROUTER, "router_pair_for", [address(xlmSacId), address(usdcSacId)]));
  const swap = (atLeast) =>
    account.byAgent(
      ROUTER,
      "swap_exact_tokens_for_tokens",
      [i128(SWAP), i128(atLeast), pathOf, address(account.contractId), nativeToScVal(BigInt(Math.floor(Date.now() / 1000) + 300), { type: "u64" })],
      [[xlmSacId, "transfer", [address(account.contractId), address(pair), i128(SWAP)]]]
    );
  const { price_e7 } = await view(priceGuardId, "get_guarded_price_e7", [XLM_ASSET]);
  const worth = (SWAP * price_e7) / 10_000_000n;
  const swapped = await account.pay(swap(worth));
  const badSwap = await account.refused(usdPolicyId, BAD_SWAP_PRICE, "UsdPolicyError::BadSwapPrice", swap(worth / 2n));
  console.log(`Worth ${worth} e7 dollars, the pool offers ${offered}: swapped ${swapped}, a bad price refused ${badSwap.txHash}`);

  saveProof("usdPolicy", {
    label: "Proof #24: an OpenZeppelin account pays and swaps on Soroswap within dollar limits",
    txHash: swapped,
    account: account.contractId,
    accountTxHash: account.txHash,
    source: account.source,
    router: ROUTER,
    pair,
    paid,
    overLimit,
    swappedStroops: String(SWAP),
    badSwap,
  });
});
