import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { hash as sha256 } from "@stellar/stellar-sdk";
import {
  ALARM_SENTENCE,
  PARSEC_CLI_COMMANDS,
  ParsecRpcClient,
  STELLAR_PUBLIC,
  STELLAR_TESTNET,
  nobodysKeys,
  readAccount,
  readContract,
  type PqAlgorithm,
  buildPqActionMessage,
  bytesToHex,
  decodeSubAccountAddress,
  ed25519PublicKeyFromSeed,
  generateEphemeralEd25519Seed,
  encodeSubAccountAddress,
  generatePqKeypair,
  hexToBytes,
  lookalikeRecipientWarning,
  signPqAction,
  signVoucherBatch,
} from "@parsec/sdk";
import { orderKeptWallet, paint, runTry, stepText, summaryText, type TryNetwork } from "./try.js";

const VAULT_NAMES = ["Vault Alpha", "Vault Beta", "Vault Gamma"] as const;

/** Parses `--max-usd`: a finite number greater than 0 (default 0.50). */
export function parseMaxUsd(raw: string | boolean | undefined): number {
  if (raw === undefined) return 0.5;
  const value = typeof raw === "string" ? Number(raw) : Number.NaN;
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`--max-usd must be a number greater than 0, got "${String(raw)}"`);
  }
  return value;
}

/** Parses `--max-tokens`: an integer from 1 to 120, or undefined when absent. */
export function parseMaxTokens(raw: string | boolean | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const value = typeof raw === "string" && /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isInteger(value) || value < 1 || value > 120) {
    throw new Error(`--max-tokens must be an integer from 1 to 120, got "${String(raw)}"`);
  }
  return value;
}

/** Normalizes an API origin (`http(s)://host[:port]`) and rejects other schemes. */
export function normalizeOrigin(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`Invalid origin URL: ${raw}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`Origin must use http or https, got ${url.protocol}`);
  }
  return url.origin;
}

/** Help text generated from the shared command catalog. */
export function cliHelpText(): string {
  const width = Math.max(...PARSEC_CLI_COMMANDS.map((c) => c.usage.length));
  return [
    "Parsec CLI (Stellar Protocol 30)",
    "Commands:",
    ...PARSEC_CLI_COMMANDS.map((c) => `  ${c.usage.padEnd(width)}  ${c.description}`),
  ].join("\n");
}

export interface ParsedArgs {
  command: string;
  subcommand?: string;
  positional: string[];
  flags: Record<string, string | boolean>;
}

export function parseCliArgs(argv: string[]): ParsedArgs {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg) continue;
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        flags[key] = next;
        i += 1;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(arg);
    }
  }

  return {
    command: positional[0] ?? "help",
    subcommand: positional[1],
    positional: positional.slice(1),
    flags,
  };
}

export interface CliDeployments {
  merchantPublicKey?: string;
  networkPassphrase: string;
  rpcUrl: string;
  contracts: {
    priceGuardId?: string;
    fleetManagerId?: string;
    channelId?: string;
    treasuryVaults?: string[];
    stopCardId?: string;
    xlmSacId?: string;
    usdcSacId?: string;
    batchId?: string;
  };
  wasmHashes?: { treasury?: string };
}

function tryNetwork(d: CliDeployments): TryNetwork {
  const { priceGuardId, batchId, xlmSacId } = d.contracts;
  const treasuryWasmHash = d.wasmHashes?.treasury;
  if (!priceGuardId || !batchId || !xlmSacId || !treasuryWasmHash) throw new Error("deployments/testnet.json was not found next to this program");
  return { rpcUrl: d.rpcUrl, networkPassphrase: d.networkPassphrase, priceGuardId, batchId, xlmSacId, treasuryWasmHash, merchant: d.merchantPublicKey };
}

export function loadDeployments(): CliDeployments {
  const envRpc = process.env.STELLAR_RPC_URL || "https://soroban-testnet.stellar.org";
  const envPass =
    process.env.STELLAR_NETWORK_PASSPHRASE || "Test SDF Network ; September 2015";
  const candidates = [
    path.resolve(process.cwd(), "deployments/testnet.json"),
    path.resolve(process.cwd(), "../../deployments/testnet.json"),
    // `packages/cli/dist/cli.js` in a checkout, and `dist/parsec.js` in the package the web app serves (`/parsec.tgz`).
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../deployments/testnet.json"),
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../deployments/testnet.json"),
  ];
  for (const file of candidates) {
    if (fs.existsSync(file)) {
      const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<CliDeployments>;
      return {
        networkPassphrase: raw.networkPassphrase ?? envPass,
        rpcUrl: raw.rpcUrl ?? envRpc,
        merchantPublicKey: raw.merchantPublicKey,
        contracts: {
          priceGuardId: process.env.PARSEC_PRICE_GUARD_ID || raw.contracts?.priceGuardId,
          fleetManagerId:
            process.env.PARSEC_FLEET_MANAGER_ID || raw.contracts?.fleetManagerId,
          channelId: process.env.PARSEC_CHANNEL_ID || raw.contracts?.channelId,
          treasuryVaults: raw.contracts?.treasuryVaults ?? [],
          stopCardId: raw.contracts?.stopCardId,
          xlmSacId: raw.contracts?.xlmSacId,
          usdcSacId: raw.contracts?.usdcSacId,
          batchId: raw.contracts?.batchId,
        },
        wasmHashes: raw.wasmHashes,
      };
    }
  }
  return {
    networkPassphrase: envPass,
    rpcUrl: envRpc,
    contracts: {
      priceGuardId: process.env.PARSEC_PRICE_GUARD_ID,
      fleetManagerId: process.env.PARSEC_FLEET_MANAGER_ID,
      channelId: process.env.PARSEC_CHANNEL_ID,
      treasuryVaults: [],
    },
  };
}

export interface MppChallenge {
  estimatedUsd?: number | null;
  channelId?: string | number;
  rateStroopsPerToken?: string | number;
  streamPath?: string;
  sessionPath?: string;
  settlePath?: string;
  voucherSigner?: "client" | "server";
}

/** `GET /api/mpp/session`: the cursor and key a client-signed voucher batch must match. */
export interface MppSession {
  networkPassphrase: string;
  channelContract: string;
  channelId: string;
  startSeq: number;
  startStroops: string;
  rateStroopsPerToken: string;
  xlmPriceUsd: number | null;
  maxTokens: number;
  /** On-chain channel commitment key, or null when the server could not read it. */
  commitmentPkHex: string | null;
  streamPath?: string;
  /** Set when this session was registered with `POST /api/mpp/session` (ephemeral key). */
  sessionId?: string;
}

export interface MppStreamResult {
  tokens: string[];
  text: string;
  seq: number;
  cumulativeStroops: string;
  voucherSigHex: string;
  usdCost: string | null;
  xlmPriceUsd: number | null;
  /** `client`: this CLI signed every voucher and the server verified each one before the token. */
  voucherSigner: "client" | "server";
  /** `session`: a fresh ephemeral Ed25519 key registered for this run; `channel`: the channel key. */
  voucherKey?: "session" | "channel";
  /** Why the legacy server-signed stream was used, when it was. */
  signerNote?: string;
}

export interface MppPayOptions {
  /** Open the SSE stream after the challenge is accepted (default: true). */
  stream?: boolean;
  /** POST the final voucher to `/api/mpp/settle` (default: false). */
  settle?: boolean;
  prompt?: string;
  maxTokens?: number;
  /**
   * Optional 32-byte Ed25519 channel signer seed (hex), else `PARSEC_MPP_SIGNER_SEED_HEX`. When it
   * matches the channel's on-chain commitment, vouchers are signed with it. Otherwise this run
   * generates a fresh ephemeral session key and registers its public key (`POST /api/mpp/session`).
   */
  signerSeedHex?: string;
}

export interface MppPayResult {
  status: number;
  challenge?: unknown;
  paid?: unknown;
  stream?: MppStreamResult;
  streamError?: string;
  settlement?: { txHash: string; explorerUrl: string; [key: string]: unknown };
}

/** Parses a complete `text/event-stream` body into `{ event, data }` records. */
export function parseSseEvents(body: string): Array<{ event: string; data: string }> {
  const out: Array<{ event: string; data: string }> = [];
  for (const block of body.split(/\r?\n\r?\n/)) {
    if (!block.trim()) continue;
    let event = "message";
    const dataLines: string[] = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
    }
    if (dataLines.length > 0) out.push({ event, data: dataLines.join("\n") });
  }
  return out;
}

async function fetchMppSession(fetchImpl: typeof fetch, sessionUrl: string): Promise<MppSession | null> {
  try {
    const res = await fetchImpl(sessionUrl, { method: "GET", headers: { accept: "application/json" } });
    if (res.status !== 200) return null;
    const body = (await res.json()) as Partial<MppSession>;
    if (
      typeof body.channelContract !== "string" ||
      (typeof body.commitmentPkHex !== "string" && body.commitmentPkHex !== null) ||
      typeof body.startSeq !== "number" ||
      typeof body.startStroops !== "string" ||
      typeof body.rateStroopsPerToken !== "string"
    ) {
      return null;
    }
    return {
      networkPassphrase: body.networkPassphrase ?? "Test SDF Network ; September 2015",
      channelContract: body.channelContract,
      channelId: String(body.channelId ?? "1"),
      startSeq: body.startSeq,
      startStroops: body.startStroops,
      rateStroopsPerToken: body.rateStroopsPerToken,
      xlmPriceUsd: typeof body.xlmPriceUsd === "number" ? body.xlmPriceUsd : null,
      maxTokens: typeof body.maxTokens === "number" ? body.maxTokens : 120,
      commitmentPkHex: body.commitmentPkHex ?? null,
      streamPath: body.streamPath,
      ...(typeof body.sessionId === "string" ? { sessionId: body.sessionId } : {}),
    };
  } catch {
    return null;
  }
}

/** Registers an ephemeral session public key; returns the session (with `sessionId`) or null. */
async function registerMppSession(
  fetchImpl: typeof fetch,
  sessionUrl: string,
  sessionPkHex: string
): Promise<MppSession | null> {
  const wrapped = (async (u: string) => {
    const res = await fetchImpl(u, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ sessionPkHex }),
    });
    return { status: res.status === 201 ? 200 : res.status, json: () => res.json() } as Response;
  }) as unknown as typeof fetch;
  const session = await fetchMppSession(wrapped, sessionUrl);
  return session?.sessionId ? session : null;
}

export async function runMppPay(
  url: string,
  maxUsd: number,
  fetchImpl: typeof fetch = fetch,
  options: MppPayOptions = {}
): Promise<MppPayResult> {
  const prompt = options.prompt ?? "Explain Parsec on Stellar Protocol 30";
  const res1 = await fetchImpl(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ maxUsd, prompt }),
  });

  if (res1.status !== 402) {
    const body = await res1.json().catch(() => ({}));
    return { status: res1.status, paid: body };
  }

  const challenge = (await res1.json()) as MppChallenge;
  if (typeof challenge.estimatedUsd !== "number" || !Number.isFinite(challenge.estimatedUsd)) {
    throw new Error("MPP challenge has no live USD estimate; refusing to pay without a price");
  }
  const estimatedUsd = challenge.estimatedUsd;
  if (estimatedUsd > maxUsd) {
    throw new Error(
      `MPP challenge cost $${estimatedUsd.toFixed(4)} exceeds --max-usd $${maxUsd.toFixed(4)}`
    );
  }

  if (options.stream === false) {
    return { status: 402, challenge };
  }

  const origin = new URL(url).origin;
  const maxTokens = options.maxTokens ?? 12;
  const streamUrl = new URL(challenge.streamPath ?? "/api/mpp/stream", origin);

  let streamRes: Response;
  let voucherSigner: "client" | "server" = "server";
  let signerNote: string | undefined;
  const sessionUrl = challenge.sessionPath ? new URL(challenge.sessionPath, origin).toString() : null;
  const channelSession = sessionUrl ? await fetchMppSession(fetchImpl, sessionUrl) : null;
  const seedHex = options.signerSeedHex ?? process.env.PARSEC_MPP_SIGNER_SEED_HEX;
  let signerSeed: Uint8Array | null = null;
  let voucherKey: "session" | "channel" | undefined;
  let session: MppSession | null = null;
  if (seedHex) {
    signerSeed = hexToBytes(seedHex);
    if (signerSeed.length !== 32) {
      throw new Error("MPP signer seed must be 32 bytes (64 hex characters)");
    }
    const signerPkHex = bytesToHex(ed25519PublicKeyFromSeed(signerSeed));
    if (channelSession && channelSession.commitmentPkHex?.toLowerCase() === signerPkHex) {
      session = channelSession;
      voucherKey = "channel";
    } else {
      signerNote = `Channel commitment key ${channelSession?.commitmentPkHex ?? "unknown"} does not match this signer (${signerPkHex}); using an ephemeral session key instead.`;
      signerSeed = null;
    }
  }
  if (!session && sessionUrl) {
    // No channel key: a fresh ephemeral Ed25519 session key for this run, public key registered.
    const ephemeral = generateEphemeralEd25519Seed();
    session = await registerMppSession(fetchImpl, sessionUrl, bytesToHex(ed25519PublicKeyFromSeed(ephemeral)));
    if (session) {
      signerSeed = ephemeral;
      voucherKey = "session";
    }
  }

  if (session && signerSeed) {
    // Client-signed path: every voucher is signed here, the server only verifies.
    const tokens = Math.min(maxTokens, session.maxTokens);
    const commitUsd =
      session.xlmPriceUsd === null
        ? null
        : (Number(BigInt(session.rateStroopsPerToken) * BigInt(tokens)) / 1e7) * session.xlmPriceUsd;
    if (commitUsd !== null && commitUsd > maxUsd) {
      throw new Error(
        `Signing ${tokens} vouchers commits $${commitUsd.toFixed(6)}, above --max-usd $${maxUsd.toFixed(4)}`
      );
    }
    const vouchers = signVoucherBatch({
      networkPassphrase: session.networkPassphrase,
      contractId: session.channelContract,
      channelId: session.channelId,
      rateStroopsPerToken: session.rateStroopsPerToken,
      startSeq: session.startSeq,
      startStroops: session.startStroops,
      count: tokens,
      ed25519Seed32: signerSeed,
    });
    streamRes = (await fetchImpl(streamUrl.toString(), {
      method: "POST",
      headers: { "content-type": "application/json", accept: "text/event-stream" },
      body: JSON.stringify({
        prompt,
        channelId: session.channelId,
        startSeq: session.startSeq,
        startStroops: session.startStroops,
        ...(session.sessionId ? { sessionId: session.sessionId } : {}),
        vouchers,
      }),
    })) as Response;
    voucherSigner = "client";
  } else {
    signerNote = "Server offered no client-signed session; used the legacy server-signed stream.";
    streamUrl.searchParams.set("prompt", prompt);
    streamUrl.searchParams.set("maxTokens", String(maxTokens));
    streamRes = (await fetchImpl(streamUrl.toString(), {
      method: "GET",
      headers: { accept: "text/event-stream" },
    })) as Response;
  }
  if (streamRes.status !== 200 || typeof (streamRes as Response).text !== "function") {
    return {
      status: 402,
      challenge,
      streamError: `Stream endpoint returned HTTP ${streamRes.status}`,
    };
  }

  const events = parseSseEvents(await streamRes.text());
  const tokens: string[] = [];
  interface DoneEvent {
    finalSeq?: number;
    cumulativeStroops?: string;
    voucherSigHex?: string;
    usdCost?: string | null;
    xlmPriceUsd?: number | null;
  }
  let done = null as DoneEvent | null;
  let rejected = null as { seq?: number; reason?: string } | null;
  for (const ev of events) {
    const payload = JSON.parse(ev.data) as Record<string, unknown>;
    if (ev.event === "done") {
      done = payload as DoneEvent;
    } else if (ev.event === "rejected") {
      rejected = payload as { seq?: number; reason?: string };
    } else if (ev.event === "message" && typeof payload.token === "string") {
      tokens.push(payload.token);
    }
  }
  if (!done || !done.finalSeq || !done.cumulativeStroops || !done.voucherSigHex) {
    return {
      status: 402,
      challenge,
      streamError: rejected
        ? `Server rejected voucher seq ${rejected.seq} (${rejected.reason})`
        : "Stream ended without a final voucher",
    };
  }

  const stream: MppStreamResult = {
    tokens,
    text: tokens.join("").trim(),
    seq: done.finalSeq,
    cumulativeStroops: done.cumulativeStroops,
    voucherSigHex: done.voucherSigHex,
    usdCost: done.usdCost ?? null,
    xlmPriceUsd: done.xlmPriceUsd ?? null,
    voucherSigner,
    ...(voucherKey ? { voucherKey } : {}),
    ...(signerNote ? { signerNote } : {}),
  };

  if (stream.usdCost !== null && Number(stream.usdCost) > maxUsd) {
    throw new Error(
      `Metered stream cost $${stream.usdCost} exceeds --max-usd $${maxUsd.toFixed(4)}; voucher not settled`
    );
  }

  if (!options.settle) {
    return { status: 402, challenge, stream };
  }

  const settleUrl = new URL(challenge.settlePath ?? "/api/mpp/settle", origin);
  const settleRes = await fetchImpl(settleUrl.toString(), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      channelId: String(challenge.channelId ?? "1"),
      cumulativeStroops: stream.cumulativeStroops,
      seq: stream.seq,
      signatureHex: stream.voucherSigHex,
      ...(session?.sessionId ? { sessionId: session.sessionId } : {}),
    }),
  });
  const settleBody = (await settleRes.json().catch(() => ({}))) as {
    txHash?: string;
    explorerUrl?: string;
    error?: string;
  };
  if (settleRes.status !== 200 || !settleBody.txHash) {
    throw new Error(`Settlement failed: ${settleBody.error ?? `HTTP ${settleRes.status}`}`);
  }

  return {
    status: 200,
    challenge,
    stream,
    settlement: settleBody as MppPayResult["settlement"],
  };
}

export async function runCliCommand(
  argv: string[],
  io: {
    log: (line: string) => void;
    fetchImpl?: typeof fetch;
  } = { log: console.log }
): Promise<number> {
  const parsed = parseCliArgs(argv);
  const deployments = loadDeployments();

  switch (parsed.command) {
    case "keygen": {
      const alg = (parsed.flags.alg as PqAlgorithm) || "ml-dsa-65";
      if (!["ml-dsa-44", "ml-dsa-65", "ml-dsa-87"].includes(alg)) {
        throw new Error(`Unsupported algorithm: ${alg}`);
      }
      const seedHex =
        typeof parsed.flags.seed === "string" ? hexToBytes(parsed.flags.seed) : undefined;
      const kp = generatePqKeypair(alg, seedHex);
      io.log(
        JSON.stringify(
          {
            alg: kp.alg,
            publicKeyBytes: kp.publicKey.length,
            pkHashHex: kp.pkHashHex,
            publicKeyHex: bytesToHex(kp.publicKey).slice(0, 64) + "...",
          },
          null,
          2
        )
      );
      return 0;
    }

    case "muxed": {
      const contractId = parsed.positional[0];
      const muxedId = parsed.positional[1];
      if (!contractId || muxedId === undefined) {
        throw new Error("Usage: parsec muxed <C...> <id>");
      }
      const wAddr = encodeSubAccountAddress(contractId, muxedId);
      io.log(JSON.stringify({ contractId, muxedId, wAddress: wAddr }, null, 2));
      return 0;
    }

    case "decode": {
      const wAddress = parsed.positional[0];
      if (!wAddress) {
        throw new Error("Usage: parsec decode <W...>");
      }
      const knownVaults = (deployments.contracts.treasuryVaults ?? []).map((id, i) => ({
        name: VAULT_NAMES[i] ?? `Vault ${i + 1}`,
        contractId: id,
      }));
      io.log(JSON.stringify(decodeSubAccountAddress(wAddress, knownVaults), null, 2));
      return 0;
    }

    case "discover": {
      const raw = parsed.positional[0];
      if (!raw) {
        throw new Error("Usage: parsec discover <origin>");
      }
      const origin = normalizeOrigin(raw);
      const res = await (io.fetchImpl ?? fetch)(`${origin}/.well-known/parsec.json`, {
        headers: { accept: "application/json" },
      });
      if (res.status !== 200) {
        throw new Error(`Discovery failed: ${origin}/.well-known/parsec.json returned HTTP ${res.status}`);
      }
      const doc = (await res.json()) as {
        name?: string;
        network?: string;
        protocolVersion?: number;
        contracts?: Record<string, unknown>;
        mcp?: { tools?: Array<{ name: string }> };
        endpoints?: Array<{ method: string; path: string }>;
      };
      if (doc.protocolVersion !== 30) {
        throw new Error(`Unexpected discovery document: protocolVersion ${String(doc.protocolVersion)}`);
      }
      io.log(
        JSON.stringify(
          {
            origin,
            name: doc.name ?? null,
            network: doc.network ?? null,
            protocolVersion: doc.protocolVersion,
            contracts: doc.contracts ?? {},
            mcpTools: (doc.mcp?.tools ?? []).map((t) => t.name),
            endpoints: (doc.endpoints ?? []).map((e) => `${e.method} ${e.path}`),
          },
          null,
          2
        )
      );
      return 0;
    }

    case "price": {
      const asset = ((typeof parsed.flags.asset === "string" && parsed.flags.asset) || "XLM").toUpperCase();
      if (!/^[A-Z0-9]{1,12}$/.test(asset)) {
        throw new Error(`--asset must be 1 to 12 letters or digits (e.g. XLM, USDC), got "${asset}"`);
      }
      if (!deployments.contracts.priceGuardId) {
        throw new Error("PARSEC_PRICE_GUARD_ID is not configured");
      }
      const client = new ParsecRpcClient({
        rpcUrl: deployments.rpcUrl,
        networkPassphrase: deployments.networkPassphrase,
        priceGuardId: deployments.contracts.priceGuardId,
      });
      const guarded = await client.getGuardedPriceE7(asset);
      io.log(
        JSON.stringify(
          {
            asset,
            priceUsd: Number(guarded.price_e7) / 1e7,
            priceE7: guarded.price_e7.toString(),
            sourcesUsed: guarded.sources_used,
            spreadBps: guarded.spread_bps,
          },
          null,
          2
        )
      );
      return 0;
    }

    case "pay": {
      const url = parsed.positional[0];
      if (!url) {
        throw new Error("Usage: parsec pay <url> --max-usd <amount>");
      }
      const maxUsd = parseMaxUsd(parsed.flags["max-usd"]);
      const res = await runMppPay(url, maxUsd, io.fetchImpl ?? fetch, {
        stream: parsed.flags["no-stream"] !== true,
        settle: parsed.flags.settle === true,
        prompt: typeof parsed.flags.prompt === "string" ? parsed.flags.prompt : undefined,
        maxTokens: parseMaxTokens(parsed.flags["max-tokens"]),
        signerSeedHex: typeof parsed.flags["signer-seed"] === "string" ? parsed.flags["signer-seed"] : undefined,
      });
      io.log(JSON.stringify(res, null, 2));
      return 0;
    }

    case "fleet": {
      const sub = parsed.subcommand;
      if (!deployments.contracts.fleetManagerId) {
        throw new Error("PARSEC_FLEET_MANAGER_ID is not configured");
      }
      const client = new ParsecRpcClient({
        rpcUrl: deployments.rpcUrl,
        networkPassphrase: deployments.networkPassphrase,
        fleetManagerId: deployments.contracts.fleetManagerId,
      });
      if (sub === "status") {
        const status = await client.getFleetStatus();
        const vaults = await client.listFleetVaults();
        io.log(JSON.stringify({ status, vaults }, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2));
        return 0;
      }
      if (sub === "lockdown") {
        const seedHex = parsed.flags.seed;
        if (typeof seedHex !== "string") {
          throw new Error("Usage: parsec fleet lockdown --seed <64-hex-chars>");
        }
        const kp = generatePqKeypair("ml-dsa-65", hexToBytes(seedHex));
        const status = await client.getFleetStatus();
        const nonce = BigInt((status as { pq_nonce?: bigint | number }).pq_nonce ?? 0);
        const payloadHash = new Uint8Array(
          sha256(Buffer.from("FLEET_LOCKDOWN", "utf8"))
        );
        const msg = buildPqActionMessage({
          networkPassphrase: deployments.networkPassphrase,
          contractId: deployments.contracts.fleetManagerId,
          actionTag: "fleet_lock",
          nonce,
          payloadHash,
        });
        const signed = signPqAction(kp.secretKey, "ml-dsa-65", msg);
        io.log(
          JSON.stringify(
            {
              action: "activate_fleet_lockdown",
              fleetManagerId: deployments.contracts.fleetManagerId,
              nonce: nonce.toString(),
              signatureBytes: signed.signature.length,
              signingDurationMs: signed.durationMs,
              signatureHexPrefix: signed.signatureHex.slice(0, 48) + "...",
            },
            null,
            2
          )
        );
        return 0;
      }
      throw new Error("Usage: parsec fleet <status|lockdown>");
    }

    case "address": {
      const address = parsed.positional[0] ?? "";
      const { agent } = parsed.flags;
      if (!/^[GC][A-Z2-7]{55}$/.test(address) || (agent !== undefined && !/^G[A-Z2-7]{55}$/.test(String(agent)))) {
        throw new Error("Usage: parsec address <G...|C...> [--agent <G...>] [--public]");
      }
      if (address.startsWith("G")) {
        const horizon = parsed.flags.public === true ? STELLAR_PUBLIC.horizonUrl : STELLAR_TESTNET.horizonUrl;
        io.log(JSON.stringify(await readAccount(address, horizon, io.fetchImpl), null, 2));
        return 0;
      }
      const { fleetManagerId, xlmSacId, usdcSacId } = deployments.contracts;
      const treasury = deployments.wasmHashes?.treasury;
      if (!treasury || !fleetManagerId || !xlmSacId || !usdcSacId) throw new Error("Run it where deployments/testnet.json is, so a Parsec wallet can be told from other contracts");
      const view = await readContract(
        address,
        {
          rpcUrl: deployments.rpcUrl,
          networkPassphrase: deployments.networkPassphrase,
          treasuryWasmHash: treasury,
          fleetManagerId,
          tokens: [{ code: "XLM", contractId: xlmSacId }, { code: "USDC", contractId: usdcSacId }],
        },
        typeof agent === "string" ? agent : undefined
      );
      io.log(JSON.stringify(view, null, 2));
      return 0;
    }

    case "alarm": {
      const { stopCardId } = deployments.contracts;
      if (!stopCardId) throw new Error("No stop card contract in deployments/testnet.json");
      const client = new ParsecRpcClient({ rpcUrl: deployments.rpcUrl, networkPassphrase: deployments.networkPassphrase });
      const [terms, raisedAt] = await Promise.all([
        client.readContractView<{ ed25519: Uint8Array; p256: Uint8Array }>(stopCardId, "get_alarm_terms"),
        client.readContractView<number | null>(stopCardId, "alarm_raised_at"),
      ]);
      const made = nobodysKeys();
      const onLedger = { ed25519: bytesToHex(new Uint8Array(terms.ed25519)), p256: bytesToHex(new Uint8Array(terms.p256)) };
      const same = onLedger.ed25519 === made.ed25519.hex && onLedger.p256 === made.p256.hex;
      io.log(JSON.stringify({ contractId: stopCardId, sentence: ALARM_SENTENCE, onLedger, madeHere: { ed25519: made.ed25519.hex, p256: made.p256.hex }, same, raisedAt: raisedAt ?? null }, null, 2));
      return same ? 0 : 1;
    }

    case "check": {
      const amountRaw = parsed.positional[0];
      const amountXlm = Number(amountRaw);
      if (!amountRaw || !Number.isFinite(amountXlm) || amountXlm <= 0 || amountXlm > 1_000_000) {
        throw new Error("Usage: parsec check <amount-xlm> [--to <G...|C...>] [--api <origin>]");
      }
      const to = typeof parsed.flags.to === "string" ? parsed.flags.to.trim() : undefined;
      if (to !== undefined && !/^[GC][A-Z2-7]{55}$/.test(to)) {
        throw new Error(`--to must be a G... or C... Stellar address, got "${to}"`);
      }
      const apiOrigin = normalizeOrigin(
        typeof parsed.flags.api === "string" ? parsed.flags.api : process.env.PARSEC_API_URL || "http://127.0.0.1:8787"
      );
      const fetchImpl = io.fetchImpl ?? fetch;
      const res = await fetchImpl(`${apiOrigin}/api/demo/simulate-spend`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(to ? { amountXlm, recipient: to } : { amountXlm }),
      });
      const body = (await res.json()) as Record<string, unknown>;
      if (!res.ok) throw new Error(String(body.error ?? `HTTP ${res.status}`));
      const allowlist =
        typeof parsed.flags.supplier === "string" ? [parsed.flags.supplier.trim()] : [];
      if (body.allowed === false && String(body.errorName ?? "").endsWith("RecipientNotAllowlisted") && !body.warning && allowlist.length > 0) {
        const warn = lookalikeRecipientWarning(String(body.recipient ?? to ?? ""), allowlist);
        if (warn) body.warning = warn;
      }
      io.log(JSON.stringify(body, null, 2));
      return 0;
    }

    case "demo": {
      if (
        !deployments.contracts.priceGuardId ||
        !deployments.contracts.fleetManagerId
      ) {
        throw new Error("Deployments not found. Run `pnpm deploy:testnet` first.");
      }
      const client = new ParsecRpcClient({
        rpcUrl: deployments.rpcUrl,
        networkPassphrase: deployments.networkPassphrase,
        priceGuardId: deployments.contracts.priceGuardId,
        fleetManagerId: deployments.contracts.fleetManagerId,
      });
      const [price, fleet, vaults] = await Promise.all([
        client.getGuardedPriceE7("XLM"),
        client.getFleetStatus(),
        client.listFleetVaults(),
      ]);
      io.log(
        JSON.stringify(
          {
            network: "Stellar Testnet (Protocol 30)",
            xlmUsd: Number(price.price_e7) / 1e7,
            fleetLockdownActive: (fleet as { lockdown_active?: boolean }).lockdown_active,
            vaultCount: Number((fleet as { fleet_size?: bigint | number }).fleet_size ?? vaults.length),
            explorerLinks: {
              priceGuard: `https://stellar.expert/explorer/testnet/contract/${deployments.contracts.priceGuardId}`,
              fleetManager: `https://stellar.expert/explorer/testnet/contract/${deployments.contracts.fleetManagerId}`,
            },
          },
          null,
          2
        )
      );
      return 0;
    }

    case "try": {
      const json = parsed.flags.json === true;
      const colours = paint(!json && process.stdout.isTTY === true && !process.env.NO_COLOR);
      if (!json) io.log(`\n${colours.bold("Parsec: open a wallet for an AI agent, then rob it.")}\nStellar Testnet, test money, new keys. Takes about half a minute.\n`);
      const keep = parsed.flags.keep;
      const result = await runTry(tryNetwork(deployments), {
        keepIn: keep === true ? "." : typeof keep === "string" ? keep : undefined,
        onStep: json ? undefined : (step, i) => io.log(stepText(step, i, colours)),
      });
      io.log(json ? JSON.stringify(result, null, 2) : summaryText(result, colours));
      return 0;
    }

    case "stop":
    case "resume": {
      if (!parsed.subcommand) throw new Error(`Usage: parsec ${parsed.command} <parsec-owner.json>`);
      const url = await orderKeptWallet(tryNetwork(deployments), parsed.subcommand, parsed.command === "stop" ? "freeze" : "unfreeze");
      io.log(`${parsed.command === "stop" ? "Stopped. Every payment of this wallet is refused now." : "The wallet pays again, within its limits."}\n${url}`);
      return 0;
    }

    default: {
      io.log(cliHelpText());
      return 0;
    }
  }
}
